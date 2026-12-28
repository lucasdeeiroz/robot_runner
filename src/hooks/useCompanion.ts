import { useState, useEffect, useCallback, useRef } from 'react';
import { invoke, isTauriRuntime } from '@/lib/transport';
import { version } from '@tauri-apps/plugin-os';
import { readFile } from '@/lib/platform/fs';
import packageJson from '../../package.json';
import { useSettings } from '../lib/settings';
import { useAuth } from '../lib/authStore';

export type CompanionStatus = 'disconnected' | 'connecting' | 'connected' | 'not_installed' | 'needs_update';

export interface CompanionEventItem {
    type: string;
    packageName: string;
    message: string;
    timestamp: number;
}

export interface HostMetadata {
    hostname: string;
    os_name: string;
}

export interface IncomingSnippetData {
    deviceUdid: string;
    content: string;
    timestamp: number;
}

let globalIncomingSnippet: IncomingSnippetData | null = null;
const globalSnippetListeners = new Set<(snippet: IncomingSnippetData | null) => void>();

export function setGlobalIncomingSnippet(snippet: IncomingSnippetData | null) {
    globalIncomingSnippet = snippet;
    globalSnippetListeners.forEach(listener => listener(snippet));
}

export interface CompanionDeviceInfo {
    status?: string;
    manufacturer: string;
    model: string;
    brand: string;
    androidVersion: string;
    sdkInt: number;
    serial: string;
    isAccessibilityEnabled?: boolean;
    battery?: {
        level: number;
        temperature: number;
        voltage: number;
        isCharging: boolean;
        health?: string;
        plugType?: string;
        currentNowmA?: number;
        currentAvgmA?: number;
    };
    storage?: {
        freeBytes: number;
        totalBytes: number;
    };
    nfc?: {
        isSupported: boolean;
        isEnabled: boolean;
    };
    printer?: {
        isSupported: boolean;
        hasPaper: boolean;
        coverOpen: boolean;
        isReady: boolean;
        vendor: string;
    };
}

interface CompanionDeviceCache {
    status: CompanionStatus;
    isInstalled: boolean | null;
    deviceInfo: CompanionDeviceInfo | null;
    recentEvents: CompanionEventItem[];
    lastConnectedAt?: number;
}

const companionCacheMap = new Map<string, CompanionDeviceCache>();
const companionListeners = new Set<(device: string, cache: CompanionDeviceCache) => void>();
const connectingDevicesSet = new Set<string>();
const companionPollIntervals = new Map<string, NodeJS.Timeout>();
const companionActiveHooksCount = new Map<string, number>();

function safeParseCompanionJson<T = any>(raw: string): T {
    const trimmed = (raw || '').trim();
    if (!trimmed) return {} as T;
    try {
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            return JSON.parse(trimmed);
        }
        const firstBrace = trimmed.indexOf('{');
        const firstBracket = trimmed.indexOf('[');
        const startIndex = (firstBrace !== -1 && firstBracket !== -1)
            ? Math.min(firstBrace, firstBracket)
            : (firstBrace !== -1 ? firstBrace : firstBracket);
        if (startIndex !== -1) {
            return JSON.parse(trimmed.slice(startIndex));
        }
        return JSON.parse(trimmed);
    } catch (_) {
        return { status: 'error', message: 'Malformed JSON payload' } as unknown as T;
    }
}

function updateCompanionCache(device: string, updates: Partial<CompanionDeviceCache>) {
    const current = companionCacheMap.get(device) || {
        status: 'disconnected',
        isInstalled: null,
        deviceInfo: null,
        recentEvents: []
    };
    const updated = { ...current, ...updates };
    companionCacheMap.set(device, updated);
    companionListeners.forEach(listener => listener(device, updated));
}

const companionConsecutiveFailures = new Map<string, number>();

const companionPollInFlight = new Set<string>();
// Devices whose Companion permissions were already granted during this app session.
const companionPermissionsGranted = new Set<string>();

async function pollCompanionOnce(device: string, port: number) {
    try {
        // 1. Stats
        const rawInfo = await invoke<string>('fetch_companion_info', { port, device });
        const data = safeParseCompanionJson<CompanionDeviceInfo>(rawInfo);
        if (data && data.status !== 'error' && data.model) {
            companionConsecutiveFailures.set(device, 0);
            updateCompanionCache(device, { deviceInfo: data, status: 'connected', lastConnectedAt: Date.now() });
        } else {
            handlePollingFailure(device);
            return;
        }
        // 2. Events
        const rawEvents = await invoke<string>('fetch_companion_events', { port, device });
        const parsedEvents = safeParseCompanionJson(rawEvents);
        if (parsedEvents?.status === 'ok' && Array.isArray(parsedEvents.events)) {
            updateCompanionCache(device, { recentEvents: parsedEvents.events });
        }
        // 3. Snippet
        const snippet = await invoke<string | null>('fetch_companion_pending_snippet', { port, device });
        if (snippet) {
            setGlobalIncomingSnippet({
                deviceUdid: device,
                content: snippet,
                timestamp: Date.now()
            });
        }
    } catch (_) {
        handlePollingFailure(device);
    }
}

function startCompanionPolling(device: string, port: number) {
    if (companionPollIntervals.has(device)) {
        clearInterval(companionPollIntervals.get(device)!);
    }
    companionConsecutiveFailures.set(device, 0);

    // Non-overlapping: skip a tick while the previous poll for this device is still running.
    const interval = setInterval(() => {
        if (companionPollInFlight.has(device)) return;
        companionPollInFlight.add(device);
        pollCompanionOnce(device, port).finally(() => {
            companionPollInFlight.delete(device);
        });
    }, 3000);
    companionPollIntervals.set(device, interval);
}

function handlePollingFailure(device: string) {
    const failures = (companionConsecutiveFailures.get(device) || 0) + 1;
    companionConsecutiveFailures.set(device, failures);
    if (failures >= 2) {
        console.warn(`[useCompanion] Polling failed ${failures} times for ${device}. Marking companion as offline.`);
        updateCompanionCache(device, { status: 'disconnected', deviceInfo: null });
        stopCompanionPolling(device);
    }
}

function stopCompanionPolling(device: string) {
    const timer = companionPollIntervals.get(device);
    if (timer) {
        clearInterval(timer);
        companionPollIntervals.delete(device);
    }
    companionConsecutiveFailures.delete(device);
}

export function useCompanion(selectedDevice: string | null) {
    const initialCache = selectedDevice ? companionCacheMap.get(selectedDevice) : null;
    const [status, setStatusState] = useState<CompanionStatus>(initialCache?.status ?? 'disconnected');
    const [isInstalled, setIsInstalledState] = useState<boolean | null>(initialCache?.isInstalled ?? null);
    const [deviceInfo, setDeviceInfoState] = useState<CompanionDeviceInfo | null>(initialCache?.deviceInfo ?? null);
    const [recentEvents, setRecentEventsState] = useState<CompanionEventItem[]>(initialCache?.recentEvents ?? []);
    const { settings } = useSettings();
    const { user } = useAuth();
    const [incomingSnippet, setIncomingSnippet] = useState<IncomingSnippetData | null>(globalIncomingSnippet);

    useEffect(() => {
        const listener = (snippet: IncomingSnippetData | null) => {
            setIncomingSnippet(snippet);
        };
        globalSnippetListeners.add(listener);
        return () => {
            globalSnippetListeners.delete(listener);
        };
    }, []);

    const clearIncomingSnippet = useCallback(() => {
        setGlobalIncomingSnippet(null);
    }, []);

    const setStatus = useCallback((s: CompanionStatus) => {
        setStatusState(s);
        if (selectedDevice) updateCompanionCache(selectedDevice, { status: s });
    }, [selectedDevice]);

    const setIsInstalled = useCallback((inst: boolean | null) => {
        setIsInstalledState(inst);
        if (selectedDevice) updateCompanionCache(selectedDevice, { isInstalled: inst });
    }, [selectedDevice]);

    const setDeviceInfo = useCallback((info: CompanionDeviceInfo | null) => {
        setDeviceInfoState(info);
        if (selectedDevice) updateCompanionCache(selectedDevice, { deviceInfo: info, ...(info ? { lastConnectedAt: Date.now() } : {}) });
    }, [selectedDevice]);

    const setRecentEvents = useCallback((events: CompanionEventItem[]) => {
        setRecentEventsState(events);
        if (selectedDevice) updateCompanionCache(selectedDevice, { recentEvents: events });
    }, [selectedDevice]);

    // Sync state when other instances of useCompanion update cache for this device
    useEffect(() => {
        if (!selectedDevice) return;
        const listener = (device: string, cache: CompanionDeviceCache) => {
            if (device === selectedDevice) {
                setStatusState(cache.status);
                setIsInstalledState(cache.isInstalled);
                setDeviceInfoState(cache.deviceInfo);
                setRecentEventsState(cache.recentEvents);
            }
        };
        companionListeners.add(listener);
        return () => {
            companionListeners.delete(listener);
        };
    }, [selectedDevice]);

    const checkInstallation = useCallback(async () => {
        if (!selectedDevice) {
            setIsInstalled(null);
            setStatus('disconnected');
            return false;
        }
        try {
            const installed = await invoke<boolean>('check_companion_installed', { device: selectedDevice });
            setIsInstalled(installed);
            if (!installed) {
                setStatus('not_installed');
            } else {
                const installedVersion = await getCompanionVersion();
                if (installedVersion !== packageJson.version && installedVersion !== null) {
                    setStatus('needs_update');
                }
            }
            return installed;
        } catch (e) {
            console.error("[useCompanion] Failed to check installation:", e);
            setIsInstalled(false);
            setStatus('not_installed');
            return false;
        }
    }, [selectedDevice]);

    const getCompanionVersion = useCallback(async () => {
        if (!selectedDevice) return null;
        try {
            const version = await invoke<string>('get_app_version', {
                device: selectedDevice,
                package: 'com.lucasdeeiroz.robotrunner'
            });
            // console.log("Versão do app:", version);
            return version;
        } catch (e) {
            console.error("[useCompanion] Failed to get companion version:", e);
            return null;
        }
    }, [selectedDevice]);

    const fetchDeviceStats = useCallback(async (port: number) => {
        try {
            const rawJson = await invoke<string>('fetch_companion_info', { port, device: selectedDevice });
            const data: CompanionDeviceInfo = safeParseCompanionJson<CompanionDeviceInfo>(rawJson);
            if (!data || (data as any).status === 'error' || !data.model) {
                setDeviceInfo(null);
                setStatus('disconnected');
                return false;
            }
            setDeviceInfo(data);
            setStatus('connected');
            return true;
        } catch (err) {
            console.warn("[useCompanion] Failed to fetch device info via companion bridge:", err);
            setDeviceInfo(null);
            setStatus('disconnected');
            return false;
        }
    }, [selectedDevice, setDeviceInfo, setStatus]);

    const fetchRecentEvents = useCallback(async (port = 9876) => {
        try {
            const rawJson = await invoke<string>('fetch_companion_events', { port, device: selectedDevice });
            if (!rawJson) return [];
            const parsed = safeParseCompanionJson(rawJson);
            if (parsed?.status === 'ok' && Array.isArray(parsed.events)) {
                setRecentEvents(parsed.events);
                return parsed.events as CompanionEventItem[];
            }
        } catch (_) {
            // Silently swallow transient polling errors
        }
        return [];
    }, [selectedDevice]);

    const fetchInstantUiTree = useCallback(async (port = 9876) => {
        try {
            const rawJson = await invoke<string>('fetch_companion_ui_tree', { port, device: selectedDevice });
            return safeParseCompanionJson(rawJson);
        } catch (e) {
            console.error("[useCompanion] Failed to fetch instant UI tree:", e);
            throw e;
        }
    }, [selectedDevice]);

    const fetchPendingSnippet = useCallback(async (port = 9876) => {
        try {
            const snippet = await invoke<string | null>('fetch_companion_pending_snippet', { port, device: selectedDevice });
            if (snippet && selectedDevice) {
                setGlobalIncomingSnippet({
                    deviceUdid: selectedDevice,
                    content: snippet,
                    timestamp: Date.now()
                });
            }
        } catch (e) {
            // silent
        }
    }, [selectedDevice]);

    const enableAccessibility = useCallback(async () => {
        if (!selectedDevice) return;
        try {
            await invoke('enable_companion_accessibility', { device: selectedDevice });
            console.log("[useCompanion] Enabled accessibility service on device:", selectedDevice);
            setTimeout(() => {
                fetchDeviceStats(9876);
            }, 1000);
        } catch (e) {
            console.error("[useCompanion] Failed to enable accessibility service:", e);
            throw e;
        }
    }, [selectedDevice, fetchDeviceStats]);

    const generatePdfReport = useCallback(async (port = 9876) => {
        try {
            const rawJson = await invoke<string>('generate_companion_pdf_report', { port, device: selectedDevice });
            return safeParseCompanionJson(rawJson);
        } catch (e) {
            console.error("[useCompanion] Failed to generate PDF report:", e);
            throw e;
        }
    }, [selectedDevice]);

    const runStandaloneCheckup = useCallback(async (port = 9876) => {
        try {
            const rawJson = await invoke<string>('run_companion_standalone_checkup', { port, device: selectedDevice });
            return safeParseCompanionJson(rawJson);
        } catch (e) {
            console.error("[useCompanion] Failed to run standalone checkup:", e);
            throw e;
        }
    }, [selectedDevice]);

    const performNodeAction = useCallback(async (opts: { resourceId?: string; text?: string; contentDescription?: string; action?: string; value?: string }, port = 9876) => {
        try {
            const rawJson = await invoke<string>('perform_companion_node_action', {
                port,
                resourceId: opts.resourceId,
                text: opts.text,
                contentDescription: opts.contentDescription,
                action: opts.action || 'click',
                value: opts.value,
                device: selectedDevice
            });
            return safeParseCompanionJson(rawJson);
        } catch (e) {
            console.error("[useCompanion] Failed to perform node action:", e);
            throw e;
        }
    }, [selectedDevice]);

    const syncTheme = useCallback(async (
        theme: string, 
        primaryColor: string, 
        userName?: string, 
        userEmail?: string,
        userPhotoBase64?: string,
        logoBase64?: string,
        port = 9876
    ) => {
        try {
            const payload = {
                theme,
                primaryColor,
                userName,
                userEmail,
                userPhotoBase64,
                logoBase64
            };
            const rawJson = await invoke<string>('trigger_companion_action', { 
                port, 
                endpoint: '/sync/theme',
                payload: JSON.stringify(payload),
                device: selectedDevice
            });
            return safeParseCompanionJson(rawJson);
        } catch (e) {
            console.error("[useCompanion] Failed to sync theme:", e);
            return null;
        }
    }, [selectedDevice]);

    const syncHostInfo = useCallback(async (port = 9876) => {
        try {
            const hostData = await invoke<HostMetadata>('get_host_metadata');
            const payload = {
                hostname: hostData.hostname,
                os_name: hostData.os_name,
                os_version: isTauriRuntime() ? version() : navigator.userAgent,
                appVersion: packageJson.version,
                user_name: user?.displayName || user?.email || 'Unknown User'
            };
            const result = await invoke<string>('trigger_companion_action', {
                port,
                endpoint: '/sync/host',
                payload: JSON.stringify(payload),
                device: selectedDevice
            });
            return safeParseCompanionJson(result);
        } catch (e) {
            console.warn("[useCompanion] Failed to sync host info:", e);
            return null;
        }
    }, [user, selectedDevice]);

    /**
     * Connects to the Companion server. Never opens the Companion UI unless `allowLaunch`
     * is true (explicit user action from a connect/launch button).
     */
    const connectCompanion = useCallback(async (force = false, allowLaunch = false) => {
        if (!selectedDevice) return;
        const currentCache = companionCacheMap.get(selectedDevice);
        if (!force && currentCache?.status === 'connected' && companionPollIntervals.has(selectedDevice)) {
            return;
        }
        if (connectingDevicesSet.has(selectedDevice)) return;
        connectingDevicesSet.add(selectedDevice);

        const isAlreadyConnected = currentCache?.status === 'connected';
        if (!isAlreadyConnected) {
            setStatus('connecting');
        }
        console.log("[useCompanion] Connecting to Companion on device:", selectedDevice);

        // Prepare Logo Base64
        let logoBase64: string | undefined = undefined;
        const logoPath = settings.theme === 'light' ? settings.customLogoLight : settings.customLogoDark;
        if (logoPath) {
            try {
                if (logoPath.startsWith('data:')) {
                    logoBase64 = logoPath.split(',')[1];
                } else {
                    let data: Uint8Array | null = null;
                    try {
                        data = await readFile(logoPath);
                    } catch (e) {
                        if (logoPath.includes('/')) {
                            data = await readFile(logoPath.replace(/\//g, '\\'));
                        }
                    }
                    if (data) {
                        const uint8Array = new Uint8Array(data);
                        let binaryString = '';
                        const chunkSize = 8192;
                        for (let i = 0; i < uint8Array.length; i += chunkSize) {
                            const chunk = uint8Array.subarray(i, i + chunkSize);
                            binaryString += String.fromCharCode.apply(null, Array.from(chunk));
                        }
                        logoBase64 = btoa(binaryString);
                    }
                }
            } catch (e) {
                console.warn("[useCompanion] Failed to load logo base64:", e);
            }
        }

        try {
            const installed = await checkInstallation();
            if (!installed) {
                console.warn("[useCompanion] Companion app not installed");
                setStatus('not_installed');
                return;
            }

            // The backend gateway allocates a per-device forward and delivers the auth token.
            const port = 9876;

            // Start (or refresh the token of) the Companion HTTP server via broadcast — does not open the UI
            try {
                await invoke('start_companion_server', { device: selectedDevice, timeoutSeconds: 300 });
            } catch (e) {
                console.warn("[useCompanion] Auto start companion server failed silently:", e);
            }

            // Ensure Accessibility Service is enabled via ADB (appends, never overwrites other services)
            try {
                await invoke('enable_companion_accessibility', { device: selectedDevice });
            } catch (e) {
                console.warn("[useCompanion] Auto enable accessibility failed silently:", e);
            }

            // Grant necessary permissions via ADB once per device per app session
            if (!companionPermissionsGranted.has(selectedDevice)) {
                try {
                    await invoke('grant_companion_permissions', { device: selectedDevice });
                    companionPermissionsGranted.add(selectedDevice);
                } catch (e) {
                    console.warn("[useCompanion] Auto grant permissions failed silently:", e);
                }
            }

            // Initial fetch (give small window for cold start)
            let success = await fetchDeviceStats(port);
            if (!success) {
                await new Promise(res => setTimeout(res, 400));
                success = await fetchDeviceStats(port);
            }

            if (success) {
                console.log("[useCompanion] Companion connected successfully!");
                syncTheme(
                    settings.theme, 
                    settings.primaryColor || '#6366F1', 
                    (user?.displayName || user?.email) ?? undefined, 
                    user?.email ?? undefined, 
                    user?.photoURL ?? undefined, 
                    logoBase64, 
                    port
                );
                syncHostInfo(port);
                startCompanionPolling(selectedDevice, port);
            } else if (allowLaunch) {
                console.warn("[useCompanion] Initial HTTP fetch failed. Launching Companion app (user action)...");
                try {
                    await invoke('launch_companion_app', { device: selectedDevice });
                    await new Promise(res => setTimeout(res, 1500));
                    const retrySuccess = await fetchDeviceStats(port);
                    if (retrySuccess) {
                        syncTheme(
                            settings.theme,
                            settings.primaryColor || '#6366F1',
                            (user?.displayName || user?.email) ?? undefined,
                            user?.email ?? undefined,
                            user?.photoURL ?? undefined,
                            logoBase64,
                            port
                        );
                        syncHostInfo(port);
                        startCompanionPolling(selectedDevice, port);
                    } else {
                        setStatus('disconnected');
                    }
                } catch {
                    setStatus('disconnected');
                }
            } else {
                setStatus('disconnected');
            }
        } catch (err) {
            console.error("[useCompanion] Connection error:", err);
            setStatus('disconnected');
        } finally {
            connectingDevicesSet.delete(selectedDevice);
        }
    }, [selectedDevice, checkInstallation, fetchDeviceStats, syncTheme, syncHostInfo, settings.theme, settings.primaryColor, settings.customLogoLight, settings.customLogoDark, user]);

    const launchCompanion = useCallback(async () => {
        if (!selectedDevice) return;
        try {
            console.log("[useCompanion] Launching Companion App...");
            setStatus('connecting');
            await invoke('launch_companion_app', { device: selectedDevice });
            setTimeout(() => {
                connectCompanion(true, false);
            }, 1000);
        } catch (e) {
            console.error("[useCompanion] Failed to launch companion app:", e);
            setStatus('disconnected');
        }
    }, [selectedDevice, connectCompanion, setStatus]);

    const lastSyncedThemeKeyRef = useRef<string | null>(null);
    useEffect(() => {
        if (status === 'connected' && selectedDevice) {
            const themeKey = `${selectedDevice}_${settings.theme}_${settings.primaryColor}_${settings.customLogoLight}_${settings.customLogoDark}_${user?.displayName || user?.email}`;
            if (lastSyncedThemeKeyRef.current === themeKey) {
                return;
            }
            lastSyncedThemeKeyRef.current = themeKey;

            const logoPath = settings.theme === 'light' ? settings.customLogoLight : settings.customLogoDark;
            const syncThemeWithLogo = async () => {
                let logoBase64: string | undefined = undefined;
                if (logoPath) {
                    try {
                        if (logoPath.startsWith('data:')) {
                            logoBase64 = logoPath.split(',')[1];
                        } else {
                            let data: Uint8Array | null = null;
                            try {
                                data = await readFile(logoPath);
                            } catch (e) {
                                if (logoPath.includes('/')) {
                                    data = await readFile(logoPath.replace(/\//g, '\\'));
                                }
                            }
                            if (data) {
                                const uint8Array = new Uint8Array(data);
                                let binaryString = '';
                                const chunkSize = 8192;
                                for (let i = 0; i < uint8Array.length; i += chunkSize) {
                                    const chunk = uint8Array.subarray(i, i + chunkSize);
                                    binaryString += String.fromCharCode.apply(null, Array.from(chunk));
                                }
                                logoBase64 = btoa(binaryString);
                            }
                        }
                    } catch (e) {
                        console.warn("[useCompanion] Failed to load logo base64 in useEffect:", e);
                    }
                }
                
                syncTheme(
                    settings.theme, 
                    settings.primaryColor || '#6366F1', 
                    (user?.displayName || user?.email) ?? undefined, 
                    user?.email ?? undefined, 
                    user?.photoURL ?? undefined, 
                    logoBase64
                );
            };
            syncThemeWithLogo();
        }
    }, [settings.theme, settings.primaryColor, settings.customLogoLight, settings.customLogoDark, user, status, selectedDevice, syncTheme]);

    const triggerAction = useCallback(async (endpoint: string, payload?: any) => {
        try {
            const result = await invoke<string>('trigger_companion_action', {
                port: 9876,
                endpoint,
                payload: payload ? JSON.stringify(payload) : null,
                device: selectedDevice
            });
            return safeParseCompanionJson(result);
        } catch (e) {
            console.error(`[useCompanion] Failed to trigger action ${endpoint}:`, e);
            throw e;
        }
    }, [selectedDevice]);

    const performTap = useCallback(async (x: number, y: number) => {
        return triggerAction('/action/tap', { x, y });
    }, [triggerAction]);

    useEffect(() => {
        if (selectedDevice) {
            const count = (companionActiveHooksCount.get(selectedDevice) || 0) + 1;
            companionActiveHooksCount.set(selectedDevice, count);

            const cached = companionCacheMap.get(selectedDevice);
            if (cached) {
                setStatusState(cached.status);
                setDeviceInfoState(cached.deviceInfo);
                setRecentEventsState(cached.recentEvents);
                setIsInstalledState(cached.isInstalled);
            }

            if (cached?.status !== 'connected' || !companionPollIntervals.has(selectedDevice)) {
                checkInstallation().then(installed => {
                    if (installed) {
                        connectCompanion(false);
                    }
                });
            }
        } else {
            setStatusState('disconnected');
            setDeviceInfoState(null);
            setRecentEventsState([]);
        }

        return () => {
            if (selectedDevice) {
                const count = (companionActiveHooksCount.get(selectedDevice) || 1) - 1;
                if (count <= 0) {
                    companionActiveHooksCount.delete(selectedDevice);
                    stopCompanionPolling(selectedDevice);
                } else {
                    companionActiveHooksCount.set(selectedDevice, count);
                }
            }
        };
    }, [selectedDevice, checkInstallation, connectCompanion]);

    const fetchArtifacts = useCallback(async (port = 9876) => {
        try {
            const rawJson = await invoke<string>('fetch_companion_artifacts', { port, device: selectedDevice });
            return safeParseCompanionJson(rawJson);
        } catch (e) {
            console.error("[useCompanion] Failed to fetch companion artifacts:", e);
            throw e;
        }
    }, [selectedDevice]);

    const fetchFleetPeers = useCallback(async (port = 9876) => {
        try {
            const rawJson = await invoke<string>('fetch_companion_fleet_peers', { port, device: selectedDevice });
            return safeParseCompanionJson(rawJson);
        } catch (e) {
            console.error("[useCompanion] Failed to fetch companion fleet peers:", e);
            throw e;
        }
    }, [selectedDevice]);

    const pushPayload = useCallback(async (payload: { artifactType: string; fileName: string; contentJson: string }, port = 9876) => {
        try {
            const rawJson = await invoke<string>('push_companion_payload', { port, payload: JSON.stringify(payload), device: selectedDevice });
            return safeParseCompanionJson(rawJson);
        } catch (e) {
            console.error("[useCompanion] Failed to push companion payload:", e);
            throw e;
        }
    }, [selectedDevice]);

    const pushActivityEvent = useCallback(async (status: string, testName: string, port = 9876) => {
        try {
            const payload = {
                type: "bdd_test",
                status,
                message: testName,
                timestamp: Date.now()
            };
            const result = await invoke<string>('trigger_companion_action', {
                port,
                endpoint: '/sync/activity',
                payload: JSON.stringify(payload),
                device: selectedDevice
            });
            return safeParseCompanionJson(result);
        } catch (e) {
            console.warn("[useCompanion] Failed to push activity event:", e);
            return null;
        }
    }, [selectedDevice]);

    return {
        status,
        isInstalled,
        deviceInfo,
        recentEvents,
        checkInstallation,
        connectCompanion,
        launchCompanion,
        triggerAction,
        fetchInstantUiTree,
        fetchRecentEvents,
        enableAccessibility,
        generatePdfReport,
        runStandaloneCheckup,
        performTap,
        performNodeAction,
        fetchArtifacts,
        fetchFleetPeers,
        pushPayload,
        syncTheme,
        syncHostInfo,
        pushActivityEvent,
        incomingSnippet,
        clearIncomingSnippet,
        fetchPendingSnippet
    };
}
