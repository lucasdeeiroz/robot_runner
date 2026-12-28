
import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Smartphone, RefreshCw, History, Activity, Zap, Wifi, Usb, Globe, Link2, ExternalLink } from 'lucide-react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { motion, AnimatePresence } from 'framer-motion';
import { useDevices } from '@/lib/deviceStore';
import { DeviceCard } from '@/components/molecules/DeviceCard';
import { HistoryCharts } from '@/components/organisms/HistoryCharts';
import { invoke, isTauriRuntime, webUsbAdb } from '@/lib/transport';
import { TestLog, getCachedHistory, setCachedHistory } from '@/lib/historyCache';
import { useSettings } from '@/lib/settings';
import { useAuth } from '@/lib/authStore';
import { fetchGlobalHistory } from '@/lib/testHistorySync';
import { feedback } from '@/lib/feedback';
import { logEvent } from '@/lib/analytics';
import { Button } from '@/components/atoms/Button';
import { ExpressiveLoading } from '@/components/atoms/ExpressiveLoading';
import { useTestSessions } from '@/lib/testSessionStore';
import { Device } from '@/lib/types';
import { useFileSave } from '@/hooks/useFileSave';
import { Shield, Power, Gauge, AlertTriangle, ArrowUpCircle } from 'lucide-react';
import { useRemoteConfig } from '@/lib/RemoteConfigProvider';
import semver from 'semver';
import pkg from '../../../../package.json';
import { Alert } from '@/components/atoms/Alert';
import { Modal } from '@/components/organisms/Modal';
import { ConnectSubTab } from '@/components/tabs/home/ConnectSubTab';
import { LocalBridgeModal, ROBOT_RUNNER_WEB_URL, type DesktopBridgeStatus } from '@/components/organisms/LocalBridgeModal';
import { openEmbeddedMirror } from '@/components/organisms/WebMirrorModal';

interface HomeSubTabProps {
    onNavigate: (page: string) => void;
}

export function HomeSubTab({ onNavigate }: HomeSubTabProps) {
    const { t } = useTranslation();
    const { settings, profiles, activeProfileId } = useSettings();
    const { user } = useAuth();
    const activeProfileName = profiles.find(p => p.id === activeProfileId)?.name || 'Default';
    const { devices, loading: loadingDevices, loadDevices, webUsbSupported, bridgeConnected, connectWebUsbDevice } = useDevices();
    const [isBridgeModalOpen, setIsBridgeModalOpen] = useState(false);
    const [desktopBridgeRunning, setDesktopBridgeRunning] = useState(false);
    const [history, setHistory] = useState<TestLog[]>(getCachedHistory());
    const [loadingHistory, setLoadingHistory] = useState(false);
    const { addToolboxSession, setActiveSessionId } = useTestSessions();
    const [adbRunning, setAdbRunning] = useState(false);
    const [appiumRunning, setAppiumRunning] = useState(false);
    const [restartingAdb, setRestartingAdb] = useState(false);
    const [restartingAppium, setRestartingAppium] = useState(false);
    const [isConnectModalOpen, setIsConnectModalOpen] = useState(false);

    const screenshotSaver = useFileSave({
        fileType: 'Image',
        extensions: ['png'],
        defaultNamePrefix: 'screenshot',
        settingPathKey: 'screenshots'
    });

    // Monitor Server Status (Desktop Tauri OR Web + Local Bridge)
    useEffect(() => {
        if (!isTauriRuntime() && !bridgeConnected) {
            setAdbRunning(webUsbAdb.isSupported() && webUsbAdb.hasDevices());
            setAppiumRunning(false);
            return webUsbAdb.subscribe(() => {
                setAdbRunning(webUsbAdb.isSupported() && webUsbAdb.hasDevices());
            });
        }
        const checkStatus = async () => {
            try {
                const [adbResult, appiumResult] = await Promise.allSettled([
                    invoke<boolean>('is_adb_server_running'),
                    invoke<{ running: boolean }>('get_appium_status', {
                        host: settings.appiumHost,
                        port: settings.appiumPort,
                        basePath: settings.appiumBasePath
                    })
                ]);

                if (adbResult.status === 'fulfilled') {
                    setAdbRunning(adbResult.value);
                }
                if (appiumResult.status === 'fulfilled') {
                    setAppiumRunning(appiumResult.value.running);
                }
                if (isTauriRuntime()) {
                    const bStatus = await invoke<DesktopBridgeStatus>('get_local_bridge_status').catch(() => null);
                    if (bStatus) setDesktopBridgeRunning(bStatus.running);
                }
            } catch (e) {
                console.error('Failed to check server status', e);
            }
        };

        checkStatus();
        const interval = setInterval(checkStatus, 3000);
        return () => clearInterval(interval);
    }, [settings.appiumHost, settings.appiumPort, settings.appiumBasePath, bridgeConnected]);

    // Auto-refresh devices every 5 seconds when this screen is active
    useEffect(() => {
        loadDevices();
        const interval = setInterval(() => {
            loadDevices();
        }, 5000);
        return () => clearInterval(interval);
    }, []);

    // Load history once (Local Desktop/Bridge logs, or Cloud Firestore history in Web Mode)
    useEffect(() => {
        let cancelled = false;
        const fetchHistory = async () => {
            setLoadingHistory(true);
            try {
                let logs: TestLog[] = [];
                if (isTauriRuntime() || bridgeConnected) {
                    logs = await invoke<TestLog[]>('get_test_history', {
                        customPath: settings.paths.logs || null,
                        refresh: false
                    });
                } else if (user?.uid && activeProfileName) {
                    logs = await fetchGlobalHistory(user.uid, activeProfileName);
                }
                if (!cancelled) {
                    setHistory(logs);
                    setCachedHistory(logs);
                }
            } catch (e) {
                console.error("Failed to load history for Home dashboard:", e);
            } finally {
                if (!cancelled) setLoadingHistory(false);
            }
        };
        void fetchHistory();
        return () => { cancelled = true; };
    }, [settings.paths.logs, bridgeConnected, user?.uid, activeProfileName]);

    const handleMirror = async (device: Device) => {
        try {
            await invoke('open_scrcpy', {
                device: device.udid,
                args: settings.tools.scrcpyArgs || null
            });
            feedback.toast.success('feedback.mirror_launched');
            logEvent('scrcpy_launched', { success: true });
        } catch (e: any) {
            // Fallback to built-in embedded mirror if native scrcpy is missing or fails
            openEmbeddedMirror(device.udid);
            feedback.toast.info('home.web_mirror.fallback_notice');
            logEvent('scrcpy_launch_error', { error_message: e?.message || String(e), fallback: 'embedded_mirror' });
        }
    };

    const handleToolbox = (device: Device) => {
        addToolboxSession(device.udid, device.model, device.model, device.android_version || undefined);
        setActiveSessionId(device.udid);
        onNavigate('tests');
    };

    const handleDeviceAction = async (device: Device, action: string) => {
        logEvent('device_action', { action_type: action });
        switch (action) {
            case 'screenshot':
                try {
                    await screenshotSaver.saveFile(async (path) => {
                        await invoke('save_screenshot', { device: device.udid, path });
                    }, 'feedback.screenshot_saved');
                } catch (e) {
                    console.error("Screenshot failed:", e);
                }
                break;
            case 'reboot':
                try {
                    await invoke('run_adb_command', { device: device.udid, args: ['reboot'] });
                    feedback.toast.success('home.device_menu.reboot_success');
                } catch (e) {
                    feedback.toast.error('home.device_menu.reboot_error', e);
                }
                break;
            case 'toggle_bounds':
                try {
                    const current = await invoke<string>('run_adb_command', {
                        device: device.udid,
                        args: ['shell', 'getprop', 'debug.layout']
                    });
                    const newValue = current.trim() === '1' || current.trim() === 'true' ? '0' : '1';
                    await invoke('run_adb_command', {
                        device: device.udid,
                        args: ['shell', 'setprop', 'debug.layout', newValue]
                    });
                    // For layout bounds, we need to trigger a redraw
                    await invoke('run_adb_command', {
                        device: device.udid,
                        args: ['shell', 'service', 'call', 'activity', '1599295570'] // Force refresh
                    });
                    feedback.toast.success('home.device_menu.bounds_toggled');
                } catch (e) {
                    feedback.toast.error('home.device_menu.action_error', e);
                }
                break;
            case 'toggle_touches':
                try {
                    const current = await invoke<string>('run_adb_command', {
                        device: device.udid,
                        args: ['shell', 'settings', 'get', 'system', 'show_touches']
                    });
                    const newValue = current.trim() === '1' ? '0' : '1';
                    await invoke('run_adb_command', {
                        device: device.udid,
                        args: ['shell', 'settings', 'put', 'system', 'show_touches', newValue]
                    });
                    feedback.toast.success('home.device_menu.touches_toggled');
                } catch (e) {
                    feedback.toast.error('home.device_menu.action_error', e);
                }
                break;
            case 'toggle_pointer':
                try {
                    const current = await invoke<string>('run_adb_command', {
                        device: device.udid,
                        args: ['shell', 'settings', 'get', 'system', 'pointer_location']
                    });
                    const newValue = current.trim() === '1' ? '0' : '1';
                    await invoke('run_adb_command', {
                        device: device.udid,
                        args: ['shell', 'settings', 'put', 'system', 'pointer_location', newValue]
                    });
                    feedback.toast.success('home.device_menu.pointer_toggled');
                } catch (e) {
                    feedback.toast.error('home.device_menu.action_error', e);
                }
                break;
            case 'refresh':
                loadDevices();
                break;
            case 'launch_companion':
            case 'connect_companion':
                try {
                    const toastId = feedback.toast.raw.loading(t('companion.launching', 'Launching Companion App...'));
                    await invoke('launch_companion_app', { device: device.udid });
                    feedback.toast.dismiss(toastId);
                    feedback.toast.raw.success(t('companion.launched', 'Companion App launched'));
                    setTimeout(() => {
                        loadDevices();
                    }, 1500);
                } catch (e) {
                    feedback.toast.raw.error(t('companion.launch_error', 'Failed to launch Companion App'));
                }
                break;
        }
    };

    const handleRestartADB = async () => {
        try {
            setRestartingAdb(true);
            await invoke('restart_adb_server');
            feedback.toast.success('settings.adb.restart_success');
            const adb = await invoke<boolean>('is_adb_server_running');
            setAdbRunning(adb);
            loadDevices();
        } catch (e) {
            feedback.toast.error('settings.adb.restart_error', e);
        } finally {
            setRestartingAdb(false);
        }
    };

    const handleStartAppium = async () => {
        try {
            setRestartingAppium(true);
            if (appiumRunning) {
                await invoke('stop_appium_server', {
                    host: settings.appiumHost,
                    port: settings.appiumPort
                });
            } else {
                await invoke('start_appium_server', {
                    host: settings.appiumHost,
                    port: settings.appiumPort,
                    basePath: settings.appiumBasePath,
                    args: settings.tools.appiumArgs
                });
            }
        } catch (e) {
            feedback.toast.error('home.actions.action_error', e);
        } finally {
            setRestartingAppium(false);
        }
    };

    const handleKillAllTests = async () => {
        try {
            await invoke('stop_test', { runId: 'all' });
            feedback.toast.success('home.actions.all_tests_stopped');
        } catch (e) {
            feedback.toast.error('home.actions.stop_error', e);
        }
    };

    const { isFeatureEnabled, getString } = useRemoteConfig();
    const isMaintenance = isFeatureEnabled('maintenance_mode');
    const showHomeStats = isFeatureEnabled('show_home_stats');

    const minVersionValue = getString('min_app_version');
    const isUpdateCheckEnabled = isFeatureEnabled('min_app_version') || semver.valid(minVersionValue) !== null;
    const isUpdateRequired = isTauriRuntime() && !!(isUpdateCheckEnabled && pkg.version && minVersionValue && semver.valid(minVersionValue) && semver.lt(pkg.version, minVersionValue));

    return (
        <div className="flex flex-col gap-6 sm:gap-10 pb-8 sm:pb-12 pt-2 sm:pt-4">
            <AnimatePresence>
                {isMaintenance && (
                    <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        className="overflow-hidden"
                    >
                        <Alert
                            variant="warning"
                            title={t('home.maintenance.title')}
                            icon={<AlertTriangle size={16} />}
                            className="rounded-[2rem] border-warning/20 bg-warning/5"
                        >
                            {t('home.maintenance.description', { version: minVersionValue })}
                        </Alert>
                    </motion.div>
                )}

                {isUpdateRequired && !isMaintenance && (
                    <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        className="overflow-hidden"
                    >
                        <Alert
                            variant="info"
                            onClick={() => onNavigate('about')}
                            title={t('home.update.title')}
                            icon={<ArrowUpCircle size={16} />}
                            className="rounded-[2rem] border-primary/20 bg-primary/5"
                        >
                            {t('home.update.description', { version: minVersionValue })}
                        </Alert>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* Quick Server Actions Bar */}
            <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 bg-surface-variant/10 border border-outline-variant/20 rounded-2xl sm:rounded-3xl p-2.5 sm:p-2 sm:px-4 shadow-sm">
                <div className="flex items-center gap-2 px-1 sm:px-2 sm:border-r border-outline-variant/30 sm:mr-2">
                    {isTauriRuntime() ? (
                        <Shield size={16} className="text-primary/60" />
                    ) : (
                        <Globe size={16} className="text-primary/80" />
                    )}
                    <span className="text-[10px] font-bold uppercase tracking-widest text-on-surface-variant/40">
                        {isTauriRuntime()
                            ? t('home.server_hub.title')
                            : bridgeConnected
                                ? t('home.bridge.hub_title', 'Web Mode • Local Bridge')
                                : t('home.webusb.hub_title', 'Web Mode • WebUSB ADB')}
                    </span>
                </div>

                {isTauriRuntime() || bridgeConnected ? (
                    <>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={handleRestartADB}
                                disabled={restartingAdb}
                                className={`h-9 px-3 rounded-xl gap-2 transition-all ${adbRunning ? 'text-primary' : 'text-on-surface-variant/40'
                                    } ${restartingAdb ? 'opacity-50' : 'hover:bg-primary/10'}`}
                                leftIcon={<RefreshCw size={14} className={restartingAdb ? 'animate-spin' : ''} />}
                            >
                                <span className="text-xs font-semibold">{t('home.server_hub.restart_adb')}</span>
                                {adbRunning && <div className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />}
                            </Button>
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={handleStartAppium}
                                disabled={restartingAppium || settings.noAppiumForRobot}
                                className={`h-9 px-3 rounded-xl gap-2 transition-all ${appiumRunning ? 'text-success' : 'text-on-surface-variant/40'
                                    } ${restartingAppium ? 'opacity-50' : 'hover:bg-success/10'}`}
                                leftIcon={<Gauge size={14} className={restartingAppium ? 'animate-spin' : ''} />}
                            >
                                <span className="text-xs font-semibold">{t('home.server_hub.restart_appium')}</span>
                                {appiumRunning && <div className="w-1.5 h-1.5 rounded-full bg-success animate-pulse" />}
                            </Button>
                        </div>

                        <div className="w-full sm:w-auto sm:ml-auto flex flex-wrap items-center gap-2">
                            {isTauriRuntime() && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => void openUrl(ROBOT_RUNNER_WEB_URL)}
                                    title={t('home.bridge.open_web_tooltip', 'Open Robot Runner Web in your browser')}
                                    className="h-9 px-3 rounded-xl gap-2 text-primary/90 hover:bg-primary/10 transition-all"
                                    leftIcon={<Globe size={14} />}
                                    rightIcon={<ExternalLink size={12} className="opacity-70" />}
                                >
                                    <span className="text-xs font-semibold">
                                        {t('home.bridge.web_edition_btn', 'Web Edition')}
                                    </span>
                                </Button>
                            )}
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setIsBridgeModalOpen(true)}
                                className={`h-9 px-3 rounded-xl gap-2 transition-all ${
                                    (isTauriRuntime() ? desktopBridgeRunning : bridgeConnected)
                                        ? 'text-success bg-success/10'
                                        : 'text-on-surface-variant/70 hover:bg-primary/10 hover:text-primary'
                                }`}
                                leftIcon={<Link2 size={14} />}
                            >
                                <span className="text-xs font-semibold">
                                    {isTauriRuntime()
                                        ? t('home.bridge.web_bridge_btn', 'Web Bridge')
                                        : t('home.bridge.connected_badge', 'Bridge Connected')}
                                </span>
                                {(isTauriRuntime() ? desktopBridgeRunning : bridgeConnected) && (
                                    <div className="w-1.5 h-1.5 rounded-full bg-success animate-pulse" />
                                )}
                            </Button>
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={handleKillAllTests}
                                className="h-9 px-3 rounded-xl gap-2 hover:bg-error/10 text-error/80"
                                leftIcon={<Power size={14} />}
                            >
                                <span className="text-xs font-semibold">{t('home.server_hub.kill_all')}</span>
                            </Button>
                        </div>
                    </>
                ) : (
                    <div className="flex flex-wrap items-center gap-2 flex-1">
                        <span className={`inline-flex items-center gap-2 text-xs font-medium px-3 py-1 rounded-xl ${webUsbSupported ? 'bg-primary/10 text-primary' : 'bg-warning-container/40 text-on-surface-variant'}`}>
                            <span className={`w-2 h-2 rounded-full ${adbRunning ? 'bg-success animate-pulse' : webUsbSupported ? 'bg-primary' : 'bg-warning'}`} />
                            {adbRunning
                                ? t('home.webusb.status_connected', 'WebUSB ADB Connected')
                                : webUsbSupported
                                    ? t('home.webusb.status_ready', 'WebUSB Ready (Chrome / Edge)')
                                    : t('home.webusb.status_unsupported', 'WebUSB requires Chrome or Edge over HTTPS')}
                        </span>
                        <div className="w-full sm:w-auto sm:ml-auto flex flex-wrap items-center gap-2">
                            <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => setIsBridgeModalOpen(true)}
                                className="h-9 px-3 rounded-xl gap-2 flex-1 sm:flex-none justify-center"
                                leftIcon={<Link2 size={14} />}
                            >
                                <span className="text-xs font-semibold">{t('home.bridge.connect', 'Connect Bridge')}</span>
                            </Button>
                            {webUsbSupported && (
                                <Button
                                    variant="primary"
                                    size="sm"
                                    onClick={() => void connectWebUsbDevice()}
                                    className="h-9 px-3 rounded-xl gap-2 flex-1 sm:flex-none justify-center"
                                    leftIcon={<Usb size={14} />}
                                >
                                    <span className="text-xs font-semibold">{t('home.webusb.connect_button', 'Connect USB Device')}</span>
                                </Button>
                            )}
                        </div>
                    </div>
                )}
            </div>
            {/* Devices Section */}
            <section className="flex flex-col gap-4 sm:gap-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex flex-col">
                        <h3 className="text-base font-semibold text-on-surface/70">{t('home.sections.devices')}</h3>
                        <p className="text-[11px] text-on-surface-variant/40">{t('home.sections.devices_desc')}</p>
                    </div>
                    <div className="flex items-center gap-2 w-full sm:w-auto">
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => loadDevices()}
                            className="rounded-2xl h-10 px-4 gap-2 hover:bg-surface-variant/30 text-on-surface-variant/80 flex-1 sm:flex-none justify-center"
                        >
                            {loadingDevices ? (
                                <RefreshCw size={16} className="animate-spin text-primary" />
                            ) : (
                                <RefreshCw size={16} />
                            )}
                            <span className="font-semibold text-xs uppercase tracking-widest">{t('common.refresh')}</span>
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => setIsConnectModalOpen(true)}
                            className="rounded-2xl h-10 px-4 gap-2 sm:mr-2 flex-1 sm:flex-none justify-center"
                        >
                            <Wifi size={16} />
                            <span className="font-semibold text-xs uppercase tracking-widest">{t('run_tab.connect', 'Connect')}</span>
                        </Button>
                    </div>
                </div>

                {devices.length === 0 ? (
                    <motion.div
                        initial={{ opacity: 0, scale: 0.98 }}
                        animate={{ opacity: 1, scale: 1 }}
                        className="bg-surface/30 border-2 border-dashed border-outline-variant/30 rounded-3xl sm:rounded-[2.5rem] p-6 sm:p-12 flex flex-col items-center justify-center text-center gap-4"
                    >
                        <div className="w-20 h-20 rounded-full bg-on-surface/5 flex items-center justify-center text-on-surface-variant/20">
                            <Smartphone size={40} />
                        </div>
                        <div className="max-w-md">
                            <h3 className="text-lg font-bold text-on-surface/70">{t('home.no_devices')}</h3>
                            <p className="text-sm text-on-surface-variant/50 mt-1">
                                {isTauriRuntime()
                                    ? t('home.no_devices_desc')
                                    : t('home.webusb.empty_desc', 'Connect an Android device via USB directly in your browser using WebUSB. If local ADB is running, run "adb kill-server" first.')}
                            </p>
                        </div>
                        <div className="flex flex-wrap items-center justify-center gap-3 mt-2">
                            {!isTauriRuntime() && webUsbSupported && !bridgeConnected && (
                                <Button
                                    variant="primary"
                                    onClick={() => void connectWebUsbDevice()}
                                    className="rounded-2xl px-6"
                                    leftIcon={<Usb size={16} />}
                                >
                                    {t('home.webusb.connect_button', 'Connect USB Device')}
                                </Button>
                            )}
                            {!isTauriRuntime() && !bridgeConnected && (
                                <Button
                                    variant="secondary"
                                    onClick={() => setIsBridgeModalOpen(true)}
                                    className="rounded-2xl px-6"
                                    leftIcon={<Link2 size={16} />}
                                >
                                    {t('home.bridge.connect', 'Connect Bridge')}
                                </Button>
                            )}
                            <Button
                                variant="secondary"
                                onClick={() => loadDevices()}
                                className="rounded-2xl px-6"
                            >
                                {t('common.try_again')}
                            </Button>
                        </div>
                    </motion.div>
                ) : (
                    <div className="grid grid-cols-1 md:grid-cols-1 xl:grid-cols-2 gap-6">
                        <AnimatePresence mode="popLayout">
                            {devices.map((device) => (
                                <DeviceCard
                                    key={device.udid}
                                    device={device}
                                    onMirror={handleMirror}
                                    onToolbox={handleToolbox}
                                    onAction={handleDeviceAction}
                                />
                            ))}
                        </AnimatePresence>
                    </div>
                )}
            </section>

            {/* Stats/History Section */}
            <AnimatePresence>
                {showHomeStats && settings.usageMode !== 'explorer' && (
                    <motion.section
                        initial={{ opacity: 0, y: 20 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 20 }}
                        className="flex flex-col gap-6"
                    >
                        <div className="flex flex-col">
                            <h3 className="text-base font-semibold text-on-surface/70">{t('home.sections.activity')}</h3>
                            <p className="text-[11px] text-on-surface-variant/40">{t('home.sections.activity_desc')}</p>
                        </div>

                        <div className="bg-surface/30 border border-outline-variant/20 rounded-3xl sm:rounded-[2.5rem] p-4 sm:p-8 shadow-sm">
                            {loadingHistory ? (
                                <div className="h-64 flex flex-col items-center justify-center gap-4">
                                    <ExpressiveLoading variant="circular" size="md" />
                                    <p className="text-sm font-medium text-on-surface-variant/60 animate-pulse">{t('home.loading_stats')}</p>
                                </div>
                            ) : history.length > 0 ? (
                                <div className="flex flex-col gap-8">
                                    <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                                        {/* Stats Summary */}
                                        <div className="bg-primary/5 rounded-3xl p-6 border border-primary/10 flex flex-col justify-between overflow-hidden relative group">
                                            <Zap size={80} className="absolute -right-4 -bottom-4 text-primary/5 group-hover:scale-110 transition-transform" />
                                            <span className="text-xs font-semibold text-primary/70 uppercase tracking-widest">{t('home.stats.total_runs')}</span>
                                            <div className="mt-4 flex items-baseline gap-2">
                                                <span className="text-4xl font-bold text-on-surface/80">{history.length}</span>
                                                <span className="text-[10px] font-semibold text-on-surface-variant/40 uppercase">{t('home.stats.executions')}</span>
                                            </div>
                                        </div>
                                        <div className="bg-success/5 rounded-3xl p-6 border border-success/10 flex flex-col justify-between overflow-hidden relative group">
                                            <div className="absolute -right-4 -bottom-4 text-success/5 group-hover:scale-110 transition-transform">
                                                <Activity size={80} />
                                            </div>
                                            <span className="text-xs font-semibold text-success/70 uppercase tracking-widest">{t('home.stats.success_rate')}</span>
                                            <div className="mt-4 flex items-baseline gap-2">
                                                <span className="text-4xl font-bold text-on-surface/80">
                                                    {Math.round((history.filter(h => h.status === 'PASS').length / history.length) * 100)}%
                                                </span>
                                                <span className="text-[10px] font-semibold text-on-surface-variant/40 uppercase">AVG</span>
                                            </div>
                                        </div>
                                        <div className="bg-secondary/5 rounded-3xl p-6 border border-secondary/10 flex flex-col justify-between overflow-hidden relative group">
                                            <History size={80} className="absolute -right-4 -bottom-4 text-secondary/5 group-hover:scale-110 transition-transform" />
                                            <span className="text-xs font-semibold text-secondary/70 uppercase tracking-widest">{t('home.stats.last_run')}</span>
                                            <div className="mt-4 flex flex-col">
                                                <span className="text-lg font-bold text-on-surface/80 truncate" title={history[0].suite_name}>
                                                    {history[0].suite_name}
                                                </span>
                                                <span className="text-[10px] font-medium text-on-surface-variant/40 mt-1">
                                                    {new Date(history[0].timestamp).toLocaleDateString()}
                                                </span>
                                            </div>
                                        </div>
                                    </div>

                                    <div className="border-t border-outline-variant/20 pt-8">
                                        <HistoryCharts logs={history} groupBy="status" countMethod="suites" />
                                    </div>
                                </div>
                            ) : (
                                <div className="h-64 flex flex-col items-center justify-center text-center gap-4 opacity-40">
                                    <History size={48} />
                                    <p className="text-sm font-medium">{t('home.no_history')}</p>
                                </div>
                            )}
                        </div>
                    </motion.section>
                )}
            </AnimatePresence>

            <LocalBridgeModal
                isOpen={isBridgeModalOpen}
                onClose={() => setIsBridgeModalOpen(false)}
                onConnectionChanged={() => {
                    void loadDevices();
                    if (isTauriRuntime()) {
                        void invoke<DesktopBridgeStatus>('get_local_bridge_status')
                            .then((s) => setDesktopBridgeRunning(s.running))
                            .catch(() => undefined);
                    }
                }}
            />

            <Modal
                isOpen={isConnectModalOpen}
                onClose={() => setIsConnectModalOpen(false)}
                title={t('run_tab.connect', 'Connect')}
                className="max-w-4xl h-[88dvh] sm:h-[80vh]"
            >
                <ConnectSubTab
                    onDeviceConnected={() => {
                        loadDevices();
                        setIsConnectModalOpen(false);
                    }}
                    selectedDevice={devices[0]?.udid || undefined}
                />
            </Modal>
        </div>
    );
}
