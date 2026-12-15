import { useState, useEffect, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";

export interface ScannerLap {
    lapNumber?: number;
    startMode?: string;
    cameraInitMs: number;
    searchMs: number;
    decodeMs: number;
    totalLatencyMs: number;
    barcodeValue: string;
    format: number;
    formatName?: string;
    estimatedDistanceCm?: number | null;
}

export interface ScannerLapsResponse {
    status: string;
    totalLapsCount?: number;
    laps?: ScannerLap[];
    pendingLap?: ScannerLap | null;
    isScanning?: boolean;
    isStandaloneBatch?: boolean;
}

export function useScannerStopwatch(selectedDevice: string, pollMs: number = 1000) {
    const [scannerLaps, setScannerLaps] = useState<ScannerLap[]>([]);
    const [pendingLap, setPendingLap] = useState<ScannerLap | null>(null);
    const [isScanning, setIsScanning] = useState(false);
    const [isCompanionActive, setIsCompanionActive] = useState(false);
    const [isStandaloneBatch, setIsStandaloneBatch] = useState(false);
    const lapsCountRef = useRef(0);

    const fetchScannerLaps = useCallback(async (): Promise<ScannerLapsResponse | null> => {
        if (!selectedDevice) return null;
        try {
            const since = lapsCountRef.current;
            const rawJson = await invoke<string>("trigger_companion_action", {
                device: selectedDevice,
                endpoint: `/stopwatch/scanner/laps?since=${since}`,
                method: "GET"
            });
            const data: ScannerLapsResponse = JSON.parse(rawJson);
            if (data.status === "ok") {
                setIsCompanionActive(true);
                const incoming = data.laps || [];
                const total = data.totalLapsCount ?? incoming.length;

                if (total === 0) {
                    lapsCountRef.current = 0;
                    setScannerLaps([]);
                } else if (since === 0 || total < since) {
                    lapsCountRef.current = incoming.length;
                    setScannerLaps(incoming);
                } else if (incoming.length > 0) {
                    setScannerLaps((prev) => {
                        const merged = [...prev, ...incoming];
                        lapsCountRef.current = merged.length;
                        return merged;
                    });
                }

                setPendingLap(data.pendingLap || null);
                setIsScanning(data.isScanning || false);
                setIsStandaloneBatch(Boolean(data.isStandaloneBatch));
                return data;
            } else {
                setIsCompanionActive(false);
                setIsStandaloneBatch(false);
                return null;
            }
        } catch {
            setIsCompanionActive(false);
            setIsStandaloneBatch(false);
            return null;
        }
    }, [selectedDevice]);

    useEffect(() => {
        if (!selectedDevice) return;
        lapsCountRef.current = 0;
        fetchScannerLaps();
        const interval = setInterval(fetchScannerLaps, pollMs);
        return () => clearInterval(interval);
    }, [selectedDevice, pollMs, fetchScannerLaps]);

    const triggerScannerAction = useCallback(
        async (action: string, extra?: Record<string, unknown>): Promise<boolean> => {
            if (!selectedDevice) return false;
            try {
                await invoke("trigger_companion_action", {
                    device: selectedDevice,
                    endpoint: "/stopwatch/scanner/action",
                    method: "POST",
                    payload: JSON.stringify({ action, ...(extra || {}) })
                });
                return true;
            } catch (e) {
                console.error(`Failed scanner action ${action}`, e);
                return false;
            }
        },
        [selectedDevice]
    );

    const clearScannerLaps = useCallback(async () => {
        const ok = await triggerScannerAction("clearLaps");
        if (ok) {
            lapsCountRef.current = 0;
            setScannerLaps([]);
        }
    }, [triggerScannerAction]);

    return {
        scannerLaps,
        pendingLap,
        isScanning,
        isCompanionActive,
        isStandaloneBatch,
        clearScannerLaps,
        triggerScannerAction,
        fetchScannerLaps
    };
}
