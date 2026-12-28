import { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { invoke, isTauriRuntime } from "@/lib/transport";
import { downloadBlob, fileNameOf } from "@/lib/platform/webFiles";
import { feedback } from "@/lib/feedback";
import { useFileSave } from "./useFileSave";
import { useSettings } from "@/lib/settings";

// Number of CSV lines to accumulate before flushing to disk during recording
const FLUSH_THRESHOLD = 100;
const MAX_WEB_RECORDING_LINES = 50_000;

export interface AppStats {
    cpu_usage: number | null;
    ram_used: number | null;
    fps: number | null;
}

export interface DeviceStats {
    cpu_usage: number;
    ram_used: number;
    ram_total: number;
    battery_level: number;
    temperature: number;
    battery_status?: string;
    battery_power_source?: string;
    app_stats?: AppStats;
    foreground_activity?: string;
    telemetry_source?: string;
}



interface PerformanceCacheEntry {
    stats: DeviceStats | null;
    history: (DeviceStats & { timestamp: number })[];
    selectedPackage: string;
    isRecording: boolean;
    recordingStartTime: number | null;
    forceEnable: boolean;
}

const performanceCacheMap = new Map<string, PerformanceCacheEntry>();

export function usePerformanceRecorder(
    selectedDevice: string,
    isActive: boolean,
    isTestRunning: boolean = false,
    initialAutoRefresh: boolean = true,
    allowActionsDuringTest: boolean = false
) {
    const { t } = useTranslation();
    const { settings, updateSetting } = useSettings();
    const cached = selectedDevice ? performanceCacheMap.get(selectedDevice) : undefined;

    const [stats, setStats] = useState<DeviceStats | null>(() => cached?.stats ?? null);
    const [history, setHistory] = useState<(DeviceStats & { timestamp: number })[]>(() => cached?.history ?? []);
    const [error, setError] = useState<string | null>(null);
    const [autoRefresh, setAutoRefresh] = useState(initialAutoRefresh);
    const [selectedPackage, setSelectedPackage] = useState<string>(() => cached?.selectedPackage ?? (settings?.logcatSelectedPackage || ""));
    const [isLoading, setIsLoading] = useState(false);
    const [forceEnable, setForceEnable] = useState(() => cached?.forceEnable ?? false);

    // Recording State
    const [isRecording, setIsRecording] = useState(() => cached?.isRecording ?? false);
    const [recordingStartTime, setRecordingStartTime] = useState<number | null>(() => cached?.recordingStartTime ?? null);

    // Sync cache
    useEffect(() => {
        if (selectedDevice) {
            performanceCacheMap.set(selectedDevice, {
                stats,
                history,
                selectedPackage,
                isRecording,
                recordingStartTime,
                forceEnable
            });
        }
    }, [selectedDevice, stats, history, selectedPackage, isRecording, recordingStartTime, forceEnable]);


    const { saveFile, lastSavedPath: lastSaved, clearFeedback } = useFileSave({
        fileType: 'CSV',
        extensions: ['csv'],
        defaultNamePrefix: 'performance',
        settingPathKey: 'logcat' // As requested: save to logcat directory
    });

    const fetchStatsRef = useRef<(() => Promise<void>) | null>(null);

    // Legacy fetch logic (kept as fallback or manual trigger if needed, though replaced mostly by stream)
    const fetchStats = async () => {
        if (isLoading) return;
        setIsLoading(true);
        try {
            const data = await invoke<DeviceStats>('get_device_stats', {
                device: selectedDevice,
                package: selectedPackage || null
            });
            setStats(data);
            setHistory(prev => {
                const newHistory = [...prev, { ...data, timestamp: Date.now() }];
                if (newHistory.length > 60) return newHistory.slice(newHistory.length - 60);
                return newHistory;
            });
            setError(null);
        } catch (e) {
            if (!isTestRunning) {
                feedback.toast.error("performance.fetch_error", e);
            }
            setError(t('performance.error'));
        } finally {
            setIsLoading(false);
        }
    };

    useEffect(() => {
        fetchStatsRef.current = fetchStats;
    }, [fetchStats]);

    // Streaming Logic
    useEffect(() => {
        let unlisten: (() => void) | undefined;
        let isSubscribed = true;

        const canUpdateDuringTest = allowActionsDuringTest || forceEnable;
        const shouldUpdate = selectedDevice &&
            ((autoRefresh && isActive) || isRecording) &&
            (!isTestRunning || canUpdateDuringTest);

        const pollInterval = (isTestRunning && forceEnable) ? 5000 : 3000;

        if (shouldUpdate) {
            // First fetch immediately for responsive UI
            if (fetchStatsRef.current) fetchStatsRef.current();

            // Start the background stream in Rust
            invoke('start_performance_stream', {
                device: selectedDevice,
                package: selectedPackage || null,
                intervalMs: pollInterval
            }).catch(e => {
                console.error("Failed to start performance stream", e);
            });

            // Listen to stream
            import('@/lib/transport').then(({ listen }) => {
                listen<{ device: string, stats: DeviceStats }>('device-performance', (event) => {
                    if (event.payload.device === selectedDevice && isSubscribed) {
                        const data = event.payload.stats;
                        setStats(data);
                        setHistory(prev => {
                            const newHistory = [...prev, { ...data, timestamp: Date.now() }];
                            if (newHistory.length > 60) return newHistory.slice(newHistory.length - 60);
                            return newHistory;
                        });
                        setError(null);
                    }
                }).then(un => {
                    if (isSubscribed) unlisten = un;
                    else un();
                });
            });

        } else if (isTestRunning && !canUpdateDuringTest && stats) {
            setStats(null);
            setError(null);
        }

        return () => {
            isSubscribed = false;
            if (unlisten) unlisten();
            if (selectedDevice) {
                invoke('stop_performance_stream', { device: selectedDevice }).catch(console.error);
            }
        };
    }, [selectedDevice, autoRefresh, selectedPackage, isActive, isRecording, recordingStartTime, isTestRunning, allowActionsDuringTest, forceEnable]);



    const recordedLinesRef = useRef<string[]>([]);
    // Stores the path of the file being recorded to so periodic flushes can append to it
    const recordingFilePathRef = useRef<string | null>(null);
    // Tracks whether app-stat columns were included in the header (set at recording start)
    const recordingHasAppColumnsRef = useRef<boolean>(false);

    // Recording Logic - Accumulate Data and flush periodically to keep memory bounded
    useEffect(() => {
        if (isRecording && stats && recordingFilePathRef.current) {
            let elapsedStr = "00:00:00";
            if (recordingStartTime) {
                const diff = Date.now() - recordingStartTime;
                const hrs = Math.floor(diff / 3600000);
                const mins = Math.floor((diff % 3600000) / 60000);
                const secs = Math.floor((diff % 60000) / 1000);
                elapsedStr = `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
            }

            const pad = (n: number) => n.toString().padStart(2, '0');
            const d = new Date();
            const localTimestamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

            let line = `${localTimestamp},${elapsedStr},${stats.cpu_usage.toFixed(2)},${stats.ram_used},${stats.battery_level},${stats.temperature.toFixed(1)}`;

            // Add App stats if present, or empty placeholders to maintain column alignment
            if (stats.app_stats) {
                const appCpu = stats.app_stats.cpu_usage != null ? stats.app_stats.cpu_usage.toFixed(2) : "";
                const appRam = stats.app_stats.ram_used != null ? String(stats.app_stats.ram_used) : "";
                const appFps = stats.app_stats.fps != null ? String(stats.app_stats.fps) : "";
                line += `,${appCpu},${appRam},${appFps}`;
            } else if (recordingHasAppColumnsRef.current) {
                line += ",,,"; // Maintain column count when app stats are temporarily unavailable
            }

            // Add Foreground Activity
            line += `,${stats.foreground_activity || "N/A"}`;

            line += "\n";

            if (!isTauriRuntime()) {
                // Keep all rows in memory in Web mode so stopping downloads a single complete CSV
                if (recordedLinesRef.current.length < MAX_WEB_RECORDING_LINES) {
                    recordedLinesRef.current.push(line);
                }
                return;
            }

            recordedLinesRef.current.push(line);

            // Flush to disk when threshold is reached to keep memory bounded
            if (recordedLinesRef.current.length >= FLUSH_THRESHOLD) {
                const pathToFlush = recordingFilePathRef.current;
                const linesToFlush = recordedLinesRef.current;
                recordedLinesRef.current = [];
                invoke('save_file', { path: pathToFlush, content: linesToFlush.join(""), append: true }).catch((e: unknown) => {
                    // Restore lines to the front of the buffer so they are not lost on flush failure
                    recordedLinesRef.current = [...linesToFlush, ...recordedLinesRef.current];
                    console.error("Failed to flush recording data to disk:", e);
                });
            }
        }
    }, [stats, isRecording]);

    const toggleRecording = async () => {
        if (isRecording) {
            // Stop Recording: Flush any remaining buffered lines then report success
            setIsRecording(false);

            const filePath = recordingFilePathRef.current;
            const remainingLines = recordedLinesRef.current;
            recordedLinesRef.current = [];
            recordingFilePathRef.current = null;
            recordingHasAppColumnsRef.current = false;
            setRecordingStartTime(null);

            if (filePath && remainingLines.length > 0) {
                if (!isTauriRuntime()) {
                    downloadBlob(new Blob([remainingLines.join("")], { type: "text/csv;charset=utf-8" }), fileNameOf(filePath));
                } else {
                    try {
                        await invoke('save_file', { path: filePath, content: remainingLines.join(""), append: true });
                    } catch (e) {
                        feedback.toast.error("performance.save_error", e);
                    }
                }
            }

            if (filePath) {
                feedback.toast.success('feedback.saved');
            }
        } else {
            // Start Recording: Prompt for file path, write header, then begin accumulating
            const hasAppColumns = !!selectedPackage;
            const header = "Timestamp,Elapsed_Time,System_CPU_%,System_RAM_KB,Battery_%,Battery_Temp_C" +
                (hasAppColumns ? ",App_CPU_%,App_RAM_KB,FPS" : "") + ",Foreground_Activity\n";

            recordedLinesRef.current = [];

            if (!isTauriRuntime()) {
                const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
                recordingFilePathRef.current = `performance_${timestamp}.csv`;
                recordingHasAppColumnsRef.current = hasAppColumns;
                recordedLinesRef.current = [header];
                setIsRecording(true);
                setRecordingStartTime(Date.now());
                feedback.toast.success('performance.recording_started');
                return;
            }

            try {
                const savedPath = await saveFile(async (filePath) => {
                    await invoke('save_file', { path: filePath, content: header, append: false });
                }, 'performance.recording_started');

                if (savedPath) {
                    recordingFilePathRef.current = savedPath;
                    recordingHasAppColumnsRef.current = hasAppColumns;
                    setIsRecording(true);
                    setRecordingStartTime(Date.now());
                }
                // If savedPath is null the user cancelled the dialog — do not start recording
            } catch (e) {
                feedback.toast.error("performance.save_error", e);
            }
        }
    };

    return {
        stats,
        history,
        error,
        autoRefresh,
        setAutoRefresh,
        selectedPackage,
        setSelectedPackage: (pkg: string) => {
            setSelectedPackage(pkg);
            updateSetting('logcatSelectedPackage', pkg);
        },
        isRecording,
        recordingStartTime,
        toggleRecording,
        lastSaved,
        setLastSaved: clearFeedback,
        fetchStats,
        isLoading,
        forceEnable,
        setForceEnable
    };
}
