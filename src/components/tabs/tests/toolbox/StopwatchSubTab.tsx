import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import Barcode from 'react-barcode';
import { QRCodeSVG } from 'qrcode.react';
import { Play, Square, Zap, Trash2, Timer, PackageIcon, Save, Download, Columns2, X, ScanLine, ZoomIn, CheckCircle2, XCircle } from "lucide-react";
import clsx from "clsx";
import { feedback } from "@/lib/feedback";
import { useLogcatStopwatch } from "@/hooks/useLogcatStopwatch";
import { useScannerStopwatch } from "@/hooks/useScannerStopwatch";
import { Button } from "@/components/atoms/Button";
import { SplitButton } from "@/components/atoms/SplitButton";
import { Select } from "@/components/atoms/Select";
import { TagInput } from "@/components/atoms/TagInput";
import { Section } from "@/components/organisms/Section";
import { useSettings } from "@/lib/settings";
import { Input } from "@/components/atoms/Input";
import { exportScannerExcel, exportScannerWord } from "@/lib/scannerReportExport";

class BarcodeErrorBoundary extends React.Component<{ children: React.ReactNode }, { hasError: boolean }> {
    constructor(props: any) {
        super(props);
        this.state = { hasError: false };
    }
    static getDerivedStateFromError() {
        return { hasError: true };
    }
    componentDidUpdate(prevProps: any) {
        if (this.state.hasError && this.props.children !== prevProps.children) {
            this.setState({ hasError: false });
        }
    }
    render() {
        if (this.state.hasError) {
            return <div className="text-error font-semibold text-center p-4">Invalid payload for selected symbology</div>;
        }
        return this.props.children;
    }
}

function formatDelta(deltaMs: number, unit: 'ms' | 's' | 'min' | 'h'): string {
    switch (unit) {
        case 's': return `+${(deltaMs / 1000).toFixed(3)}s`;
        case 'min': return `+${(deltaMs / 60000).toFixed(2)}m`;
        case 'h': return `+${(deltaMs / 3600000).toFixed(2)}h`;
        case 'ms':
        default:
            return `+${deltaMs.toFixed(0)}ms`;
    }
}

type ScannerBatchPreset = "hot100_cold100" | "hot500" | "hot600_sizes";

interface ScannerBatchStep {
    mode: "HOT" | "COLD";
    symbology: "EAN13" | "EAN8" | "ITF14" | "CODE128" | "QR";
    payload: string;
    scale: number;
    distanceLabel?: string;
}

function generateScannerPayload(sym: ScannerBatchStep["symbology"], idx: number): string {
    switch (sym) {
        case "EAN13": {
            const base = `7891000${String(idx).padStart(5, "0")}`;
            const total = base.split("").reduce((sum, d, i) => sum + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
            return base + String((10 - (total % 10)) % 10);
        }
        case "EAN8": {
            const base = `1234${String(idx).padStart(3, "0")}`;
            const total = base.split("").reduce((sum, d, i) => sum + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
            return base + String((10 - (total % 10)) % 10);
        }
        case "ITF14": {
            const base = `17891000${String(idx).padStart(5, "0")}`;
            const total = base.split("").reduce((sum, d, i) => sum + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
            return base + String((10 - (total % 10)) % 10);
        }
        case "CODE128":
            return `RRC128${String(idx).padStart(3, "0")}`;
        case "QR":
            return `RRQR${String(idx).padStart(3, "0")}`;
    }
}

function buildScannerBatchSchedule(preset: ScannerBatchPreset): ScannerBatchStep[] {
    const symbologies: ScannerBatchStep["symbology"][] = ["EAN13", "EAN8", "ITF14", "CODE128", "QR"];
    const steps: ScannerBatchStep[] = [];

    if (preset === "hot100_cold100") {
        for (const mode of ["HOT", "COLD"] as const) {
            const startIdx = mode === "HOT" ? 1 : 101;
            for (const sym of symbologies) {
                for (let i = 0; i < 20; i++) {
                    steps.push({ mode, symbology: sym, payload: generateScannerPayload(sym, startIdx + i), scale: 1.5 });
                }
            }
        }
    } else if (preset === "hot500") {
        for (const sym of symbologies) {
            for (let i = 1; i <= 100; i++) {
                steps.push({ mode: "HOT", symbology: sym, payload: generateScannerPayload(sym, i), scale: 1.5 });
            }
        }
    } else {
        const sizes = [
            { distanceLabel: "40cm", scale: 1.25 },
            { distanceLabel: "25cm", scale: 2.0 },
            { distanceLabel: "10cm", scale: 3.0 },
        ];
        for (const sym of symbologies) {
            let idx = 1;
            for (const sz of sizes) {
                for (let i = 0; i < 40; i++) {
                    steps.push({
                        mode: "HOT",
                        symbology: sym,
                        payload: generateScannerPayload(sym, idx++),
                        scale: sz.scale,
                        distanceLabel: sz.distanceLabel,
                    });
                }
            }
        }
    }
    return steps;
}

interface StopwatchSubTabProps {
    selectedDevice: string;
    isTestRunning?: boolean;
    allowActionsDuringTest?: boolean;
    onPairWithConsole?: () => void;
}

export function StopwatchSubTab({ selectedDevice, isTestRunning = false, allowActionsDuringTest = false, onPairWithConsole }: StopwatchSubTabProps) {
    const { t } = useTranslation();
    const { settings, updateSetting } = useSettings();
    const [logLevel, setLogLevel] = useState<string>(settings.logcatLevel || "V");
    const [extraTags, setExtraTags] = useState<string>(settings.logcatExtraTags || "");
    const [selectedPackage, setSelectedPackage] = useState(() => settings.stopwatchSelectedPackage || "");

    const [mode, setMode] = useState<'standard' | 'scanner'>('standard');
    const [symbology, setSymbology] = useState<string>('EAN13');
    const [payload, setPayload] = useState<string>('7891000315507');
    const [compareBarcode, setCompareBarcode] = useState<boolean>(true);

    const [barcodeScale, setBarcodeScale] = useState<number>(1.0);
    const [leftPaneWidth, setLeftPaneWidth] = useState<number>(50);
    const [isDragging, setIsDragging] = useState<boolean>(false);
    const [isBatchRunning, setIsBatchRunning] = useState<boolean>(false);
    const [batchProgress, setBatchProgress] = useState<{ current: number; total: number; label: string } | null>(null);
    const batchCancelledRef = useRef<boolean>(false);
    
    const containerRef = useRef<HTMLDivElement>(null);

    const handlePointerDown = useCallback((e: React.PointerEvent) => {
        setIsDragging(true);
        e.preventDefault(); // prevent text selection while dragging
    }, []);

    useEffect(() => {
        if (!isDragging) return;

        const handlePointerMove = (e: PointerEvent) => {
            if (!containerRef.current) return;
            const containerRect = containerRef.current.getBoundingClientRect();
            let newWidth = ((e.clientX - containerRect.left) / containerRect.width) * 100;
            // Clamping the width between 25% and 75%
            newWidth = Math.max(25, Math.min(newWidth, 75));
            setLeftPaneWidth(newWidth);
        };

        const handlePointerUp = () => {
            setIsDragging(false);
        };

        window.addEventListener('pointermove', handlePointerMove);
        window.addEventListener('pointerup', handlePointerUp);

        return () => {
            window.removeEventListener('pointermove', handlePointerMove);
            window.removeEventListener('pointerup', handlePointerUp);
        };
    }, [isDragging]);


    const {
        laps,
        deltaUnit,
        setDeltaUnit,
        isStopwatchRunning,
        handleRemoveLap,
        handleClearLaps,
        handleSaveRound,
        handleClearAllRounds,
        handleToggleStopwatch,
        keywords,
        hardwareFrameDelta,
        savedRounds,
        handleRemoveSavedRound,
    } = useLogcatStopwatch(selectedDevice, selectedPackage);

    const {
        scannerLaps,
        pendingLap,
        isCompanionActive: isScannerCompanionActive,
        isStandaloneBatch,
        clearScannerLaps,
        triggerScannerAction,
        fetchScannerLaps
    } = useScannerStopwatch(selectedDevice, isBatchRunning ? 250 : 1000);

    const showMatchColumn = compareBarcode && !isStandaloneBatch;

    const handleStopBatch = useCallback(async () => {
        batchCancelledRef.current = true;
        setIsBatchRunning(false);
        setBatchProgress(null);
        await triggerScannerAction("stopSession");
    }, [triggerScannerAction]);

    const handleStartBatch = useCallback(
        async (preset: ScannerBatchPreset) => {
            if (!isScannerCompanionActive || isBatchRunning) return;
            const schedule = buildScannerBatchSchedule(preset);
            batchCancelledRef.current = false;
            setIsBatchRunning(true);
            setCompareBarcode(true);
            await clearScannerLaps();
            await triggerScannerAction("openScanner");
            await new Promise((r) => setTimeout(r, 250));

            for (let i = 0; i < schedule.length; i++) {
                if (batchCancelledRef.current) break;
                const step = schedule[i];
                setSymbology(step.symbology);
                setPayload(step.payload);
                setBarcodeScale(step.scale);
                setBatchProgress({
                    current: i + 1,
                    total: schedule.length,
                    label: `${step.mode} · ${step.symbology}${step.distanceLabel ? ` · ${step.distanceLabel}` : ""}`,
                });

                // Allow React to render the updated barcode before triggering Companion
                await new Promise((r) => setTimeout(r, 140));
                if (batchCancelledRef.current) break;

                const beforeResp = await fetchScannerLaps();
                const prevCount = beforeResp?.totalLapsCount ?? 0;

                await triggerScannerAction("startRound", { mode: step.mode, autoSave: true });

                const deadline = Date.now() + 8000;
                while (!batchCancelledRef.current && Date.now() < deadline) {
                    await new Promise((r) => setTimeout(r, 140));
                    const resp = await fetchScannerLaps();
                    if ((resp?.totalLapsCount ?? 0) > prevCount) {
                        break;
                    }
                }

                await new Promise((r) => setTimeout(r, step.mode === "COLD" ? 850 : 160));
            }

            setIsBatchRunning(false);
            setBatchProgress(null);
            if (!batchCancelledRef.current) {
                feedback.toast.success(t("performance.stopwatch.batch_complete", "Automated scanner batch completed!"));
            }
        },
        [isScannerCompanionActive, isBatchRunning, clearScannerLaps, fetchScannerLaps, triggerScannerAction, t]
    );

    useEffect(() => {
        return () => {
            batchCancelledRef.current = true;
        };
    }, []);

    const isActionDisabled = isTestRunning && !allowActionsDuringTest;

    const totalTimeMs = laps.reduce((sum, lap) => sum + lap.deltaMs, 0);
    const visibleScannerLaps = useMemo(() => scannerLaps.slice(-100), [scannerLaps]);
    const scannerLapStartIndex = Math.max(0, scannerLaps.length - visibleScannerLaps.length);

    const handleExportCsv = () => {
        if (savedRounds.length === 0) return;

        let csvContent = "#,";
        savedRounds.forEach((_, i) => {
            csvContent += `Round ${i + 1}${i < savedRounds.length - 1 ? ',' : ''}`;
        });
        csvContent += "\n";

        const maxLaps = Math.max(0, ...savedRounds.map(r => r.laps.length));
        for (let i = 0; i < maxLaps; i++) {
            csvContent += `${i + 1},`;
            savedRounds.forEach((r, roundIndex) => {
                const lap = r.laps[i];
                if (lap) {
                    csvContent += `${lap.deltaMs}ms${roundIndex < savedRounds.length - 1 ? ',' : ''}`;
                } else {
                    csvContent += `-${roundIndex < savedRounds.length - 1 ? ',' : ''}`;
                }
            });
            csvContent += "\n";
        }

        csvContent += "Total,";
        savedRounds.forEach((r, i) => {
            csvContent += `+${r.totalTimeMs}ms${i < savedRounds.length - 1 ? ',' : ''}`;
        });
        csvContent += "\n";

        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.setAttribute("href", url);
        link.setAttribute("download", `stopwatch_benchmark_${Date.now()}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);

        feedback.toast.success(t('common.export_success', 'Exported successfully!'));
    };

    const handleExportScannerCsv = () => {
        if (scannerLaps.length === 0) return;

        let csvContent = "#,Content,Init(ms),Search(ms),Decode(ms),Total(ms),Match\n";
        scannerLaps.forEach((lap, i) => {
            const isValid = showMatchColumn ? (lap.barcodeValue === payload ? "Yes" : "No") : "N/A";
            csvContent += `${i + 1},"${lap.barcodeValue}",${lap.cameraInitMs},${lap.searchMs},${lap.decodeMs},${lap.totalLatencyMs},${isValid}\n`;
        });

        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.setAttribute("href", url);
        link.setAttribute("download", `scanner_benchmark_${Date.now()}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);

        feedback.toast.success(t('common.export_success', 'Exported successfully!'));
    };

    return (
        <div className="h-full flex-1 min-h-0 flex flex-col p-2 relative">
            <Section
                title={t('performance.stopwatch.title', 'Logcat Stopwatch')}
                icon={Timer}
                variant="transparent"
                className="flex-1 min-h-0 flex flex-col"
                contentClassName="flex-1 min-h-0 flex flex-col"
                warning={isActionDisabled ? t('common.actions_disabled_during_test') : undefined}
                actions={
                    <div className="flex flex-wrap gap-2 items-center justify-end">
                        {hardwareFrameDelta && (
                            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-primary/10 text-primary border border-primary/20 mr-2" title={t('performance.stopwatch.tti_tooltip', 'Millisecond-accurate UI redraw latency from Companion Hardware')}>
                                <Zap size={13} className="text-primary" />
                                <span>
                                    {hardwareFrameDelta.tti_ms > 0
                                        ? t('performance.stopwatch.tti_badge', '🎯 Hardware TTI: +{{tti}}ms', { tti: hardwareFrameDelta.tti_ms })
                                        : t('performance.stopwatch.tti_ready', '🎯 Hardware TTI: Active')
                                    }
                                </span>
                            </div>
                        )}
                        <div className="flex items-center bg-surface-variant/20 rounded-lg p-1 mr-4 border border-outline-variant/30">
                            <Button
                                onClick={() => setMode('standard')}
                                variant={mode === 'standard' ? "secondary" : "ghost"}
                                size="sm"
                                className={`h-7 px-3 text-xs ${mode === 'standard' ? 'shadow-sm' : 'opacity-70'}`}
                            >
                                <Timer size={14} className="mr-2" />
                                {t('performance.stopwatch.standard_mode', 'Standard')}
                            </Button>
                            <Button
                                onClick={() => setMode('scanner')}
                                variant={mode === 'scanner' ? "secondary" : "ghost"}
                                size="sm"
                                className={`h-7 px-3 text-xs ${mode === 'scanner' ? 'shadow-sm' : 'opacity-70'}`}
                            >
                                <ScanLine size={14} className="mr-2" />
                                {t('performance.stopwatch.scanner_mode', 'Scanner Validation')}
                            </Button>
                        </div>
                        {mode === 'scanner' ? (
                            <SplitButton
                                label={
                                    isBatchRunning
                                        ? t('performance.stopwatch.stop_batch', 'Stop Batch')
                                        : isStopwatchRunning
                                        ? t('performance.stopwatch.stop', 'Stop Recording')
                                        : t('performance.stopwatch.start', 'Start Stopwatch')
                                }
                                onClick={isBatchRunning ? handleStopBatch : handleToggleStopwatch}
                                variant={isBatchRunning || isStopwatchRunning ? "danger" : "primary"}
                                size="sm"
                                disabled={isActionDisabled}
                                dropdownDisabled={!isScannerCompanionActive || isBatchRunning}
                                dropdownTooltip={!isScannerCompanionActive ? t('performance.stopwatch.companion_required', 'Companion must be active to run automated tests') : undefined}
                                leftIcon={isBatchRunning || isStopwatchRunning ? <Square size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
                                options={[
                                    {
                                        label: t('performance.stopwatch.batch_200', '200 Tests (100 Hot + 100 Cold)'),
                                        description: t('performance.stopwatch.batch_200_desc', '20 per symbology in Hot Start and Cold Start'),
                                        onClick: () => handleStartBatch('hot100_cold100'),
                                    },
                                    {
                                        label: t('performance.stopwatch.batch_500', '500 Tests (100 × 5 Symbologies)'),
                                        description: t('performance.stopwatch.batch_500_desc', '100 Hot Start reads per symbology'),
                                        onClick: () => handleStartBatch('hot500'),
                                    },
                                    {
                                        label: t('performance.stopwatch.batch_600', '600 Tests (40 × 5 × 3 Distances)'),
                                        description: t('performance.stopwatch.batch_600_desc', '40 Hot Start reads at 40cm, 25cm, and 10cm'),
                                        onClick: () => handleStartBatch('hot600_sizes'),
                                    },
                                ]}
                            />
                        ) : (
                            <Button
                                onClick={handleToggleStopwatch}
                                variant={isStopwatchRunning ? "danger" : "primary"}
                                size="sm"
                                disabled={isActionDisabled}
                                leftIcon={isStopwatchRunning ? <Square size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
                            >
                                {isStopwatchRunning
                                    ? t('performance.stopwatch.stop', 'Stop Recording')
                                    : t('performance.stopwatch.start', 'Start Stopwatch')
                                }
                            </Button>
                        )}
                        {onPairWithConsole && (
                            <Button
                                onClick={onPairWithConsole}
                                variant="secondary"
                                size="sm"
                                disabled={isActionDisabled}
                                className="h-8 text-on-surface-variant/80 hover:text-primary"
                                data-tooltip={t('common.pair_grid', 'Split with Console')}
                                data-position="left"
                            >
                                <Columns2 size={14} />
                            </Button>
                        )}
                    </div>
                }
            >
                <div className="flex-1 min-h-0 bg-surface text-on-surface/80 font-mono text-xs relative border border-outline-variant/30 rounded-2xl">
                    <div 
                        ref={containerRef}
                        className={clsx(
                            "flex flex-col xl:flex-row w-full h-full min-h-0 overflow-hidden",
                            isDragging && "select-none cursor-col-resize"
                        )}
                        style={{ '--left-width': `${leftPaneWidth}%` } as React.CSSProperties}
                    >
                        {/* Left Pane */}
                        <div className="p-4 flex flex-col min-h-0 w-full xl:w-[var(--left-width)] shrink-0 overflow-y-auto custom-scrollbar">
                            {mode === 'standard' ? (
                                <div className="space-y-4">
                                    <TagInput
                                        label={t('performance.stopwatch.keywords', 'Keywords')}
                                        tags={keywords}
                                        onChange={(newTags) => updateSetting('logcatKeywords', newTags)}
                                        placeholder={t('performance.stopwatch.placeholder', 'Add logcat keyword (e.g. ActivityResume)')}
                                        disabled={isActionDisabled}
                                    />
                                    <div className="text-xs text-on-surface-variant/60 bg-surface-variant/10 p-3 rounded-lg border border-outline-variant/20 mt-4">
                                        <p className="mb-2"><strong>{t('common.tip', 'Tip')}:</strong> {t('performance.stopwatch.tip_keywords', 'Use keywords to mark important events in Logcat.')}</p>
                                        <p>{t('performance.stopwatch.tip_delta', 'The stopwatch will automatically calculate the time (Delta) between clicking the "Start" button and the appearance of each registered keyword in the log list.')}</p>
                                    </div>
                                </div>
                            ) : (
                                <div className="space-y-4 flex flex-col h-full min-h-0">
                                    <div className="flex gap-2 shrink-0">
                                        <Select 
                                            options={[
                                                { label: 'EAN-13', value: 'EAN13' },
                                                { label: 'EAN-8', value: 'EAN8' },
                                                { label: 'ITF-14', value: 'ITF14' },
                                                { label: 'CODE128', value: 'CODE128' },
                                                { label: 'QR Code', value: 'QR' }
                                            ]}
                                            value={symbology}
                                            onChange={(e) => setSymbology(e.target.value)}
                                            containerClassName="w-32"
                                        />
                                        <Input 
                                            value={payload}
                                            onChange={(e) => setPayload(e.target.value)}
                                            placeholder={t('performance.stopwatch.scanner_payload', 'Barcode content...')}
                                            className="flex-1"
                                        />
                                    </div>
                                    <div className="flex items-center gap-2 px-1">
                                        <input
                                            type="checkbox"
                                            id="compareBarcode"
                                            checked={compareBarcode}
                                            onChange={(e) => setCompareBarcode(e.target.checked)}
                                            className="w-4 h-4 rounded border-outline-variant/30 text-primary focus:ring-primary/50 bg-surface-variant/20"
                                        />
                                        <label htmlFor="compareBarcode" className="text-sm cursor-pointer select-none">
                                            {t('performance.stopwatch.compare_barcode', 'Compare with display')}
                                        </label>
                                    </div>
                                    <div className="bg-white rounded-xl border border-outline-variant/30 flex flex-col relative min-h-[150px] shrink-0 p-8 pt-12 items-center justify-start overflow-visible shadow-sm">
                                        <div className="absolute top-2 left-2 text-[10px] text-black/40 font-mono select-none z-[100] pointer-events-none">
                                            {t('performance.stopwatch.scanner_visualizer', 'Virtual Code Visualizer')}
                                        </div>
                                        <div className="absolute top-2 right-2 z-[100]">
                                            <div className="flex items-center gap-1.5 bg-black/10 hover:bg-black/20 transition-colors px-2 py-1 rounded-md pointer-events-auto shadow-sm backdrop-blur-md border border-black/10">
                                                <ZoomIn size={12} className="text-black/70" />
                                                <input 
                                                    type="range" 
                                                    min="0.5" max="3" step="0.1" 
                                                    value={barcodeScale} 
                                                    onChange={(e) => setBarcodeScale(parseFloat(e.target.value))}
                                                    className="w-16 h-1 bg-black/20 rounded-lg appearance-none cursor-pointer"
                                                />
                                            </div>
                                        </div>
                                        <div className="transition-all duration-100 ease-out z-10 flex justify-center w-full overflow-visible">
                                            <BarcodeErrorBoundary>
                                                {symbology === 'QR' ? (
                                                    <QRCodeSVG value={payload || ' '} size={160 * barcodeScale} />
                                                ) : (
                                                    <Barcode value={payload || ' '} format={symbology as any} width={2 * barcodeScale} height={80 * barcodeScale} displayValue={true} background="#ffffff" lineColor="#000000" />
                                                )}
                                            </BarcodeErrorBoundary>
                                        </div>
                                    </div>
                                    <div className="text-xs text-on-surface-variant/60 bg-surface-variant/10 p-3 rounded-lg border border-outline-variant/20 shrink-0 mt-4">
                                        <p className="mb-2"><strong>{t('common.tip', 'Tip')}:</strong> {t('performance.stopwatch.scanner_tip1', 'Point the POS device at the screen. Make sure the stopwatch is running and the correct keywords are set in the right panel.')}</p>
                                        <p>{t('performance.stopwatch.scanner_tip2', 'The first captured keyword starts the timer (0ms). The next matches will show the exact hardware delta (<= 300ms GS1 requirement).')}</p>
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* Splitter Divider */}
                        <div 
                            className="hidden xl:flex w-1 bg-outline-variant/30 hover:bg-primary/60 cursor-col-resize shrink-0 transition-colors z-10 shadow-[0_0_0_2px_transparent] hover:shadow-[0_0_0_2px_rgba(var(--color-primary),0.2)]"
                            onPointerDown={handlePointerDown}
                        />

                        {/* Right Pane */}
                        <div className="p-4 flex flex-col min-h-0 flex-1 border-t xl:border-t-0 xl:border-l xl:border-transparent border-outline-variant/30 overflow-hidden">
                            <div className="flex justify-between items-center mb-4 shrink-0">
                                <div className="flex items-center gap-4">
                                    <span className="text-sm font-medium opacity-80 flex items-center gap-2">
                                        <Zap size={16} className="text-yellow-500" />
                                        {t('performance.stopwatch.laps', 'Checkpoints')}
                                    </span>
                                    {mode === 'standard' && (
                                        <Select
                                            value={deltaUnit}
                                            onChange={(e) => setDeltaUnit?.(e.target.value as any)}
                                            options={[
                                                { label: 'ms', value: 'ms' },
                                                { label: 's', value: 's' },
                                                { label: 'min', value: 'min' },
                                                { label: 'h', value: 'h' },
                                            ]}
                                            containerClassName="w-24"
                                        />
                                    )}
                                </div>
                                {laps.length > 0 && mode === 'standard' && (
                                    <div className="flex items-center gap-2">
                                        <div className="text-xs font-semibold px-2 py-1 bg-surface-variant/20 border border-outline-variant/30 rounded-md">
                                            {t('performance.stopwatch.total_time', 'Total')}: <span className="text-success">{formatDelta(totalTimeMs, deltaUnit)}</span>
                                        </div>
                                        <Button onClick={handleSaveRound} variant="ghost" size="sm" className="h-6 text-xs hover:bg-primary/10">
                                            <Save size={14} className="mr-1" />
                                            {t('common.save', 'Save')}
                                        </Button>
                                        <Button onClick={handleClearLaps} variant="ghost" size="sm" className="h-6 text-xs text-error/80 hover:bg-error/10">
                                            {t('common.clear', 'Clear')}
                                        </Button>
                                    </div>
                                )}
                            </div>

                            {mode === 'standard' ? (
                                <>
                                    {laps.length === 0 ? (
                                        <div className="text-center p-8 border border-dashed border-outline-variant/30 rounded-xl text-xs opacity-50 bg-surface-variant/10 shrink-0">
                                            {t('performance.stopwatch.waiting', 'Waiting for keywords in Logcat... (Make sure Logcat is running)')}
                                        </div>
                                    ) : (
                                        <div className="flex-1 min-h-0 overflow-y-auto border border-outline-variant/30 rounded-xl custom-scrollbar bg-surface-variant/5">
                                            <table className="w-full text-xs text-left">
                                                <thead className="bg-surface-variant/50 sticky top-0 backdrop-blur-sm z-10">
                                                    <tr>
                                                        <th className="px-4 py-3 font-medium opacity-70 w-12 text-center">#</th>
                                                        <th className="px-4 py-3 font-medium opacity-70">{t('performance.stopwatch.keyword', 'Keyword')}</th>
                                                        <th className="px-4 py-3 font-medium opacity-70">{t('performance.stopwatch.time', 'Time')}</th>
                                                        <th className="px-4 py-3 font-medium opacity-70">{t('performance.stopwatch.delta', 'Delta')}</th>
                                                        <th className="px-4 py-3 font-medium opacity-70 w-12"></th>
                                                    </tr>
                                                </thead>
                                                <tbody className="divide-y divide-outline-variant/20">
                                                    {laps.map((lap, i) => (
                                                        <tr key={i} className="hover:bg-surface-variant/20 group transition-colors">
                                                            <td className="px-4 py-3 opacity-50 text-center">{i + 1}</td>
                                                            <td className="px-4 py-3 font-mono">{lap.keyword}</td>
                                                            <td className="px-4 py-3 opacity-80">{new Date(lap.timestamp).toLocaleTimeString()}</td>
                                                            <td className="px-4 py-3 font-mono text-success font-semibold">{formatDelta(lap.deltaMs, deltaUnit)}</td>
                                                            <td className="px-4 py-3 text-right">
                                                                <Button
                                                                    onClick={() => handleRemoveLap?.(i)}
                                                                    variant="ghost"
                                                                    size="sm"
                                                                    className="h-8 w-8 p-0 text-error/50 hover:text-error hover:bg-error/10 rounded-full opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center"
                                                                    title={t('common.remove', 'Remove')}
                                                                >
                                                                    <Trash2 size={14} />
                                                                </Button>
                                                            </td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    )}

                                    {savedRounds.length > 0 && (
                                        <div className="mt-4 border-t border-outline-variant/30 pt-4 flex flex-col min-h-[150px]">
                                            <div className="flex items-center justify-between mb-2">
                                                <span className="text-sm font-medium opacity-80">{t('common.saved_rounds', 'Saved Rounds')}</span>
                                                <div className="flex items-center gap-2">
                                                    <Button
                                                        variant="ghost"
                                                        size="sm"
                                                        className="h-6 text-xs text-primary/80 hover:bg-primary/10"
                                                        onClick={handleExportCsv}
                                                    >
                                                        <Download size={12} className="mr-1" />
                                                        {t('common.export', 'Export')}
                                                    </Button>
                                                    <Button
                                                        variant="ghost"
                                                        size="sm"
                                                        className="h-6 text-xs text-error/80 hover:bg-error/10"
                                                        onClick={handleClearAllRounds}
                                                    >
                                                        <Trash2 size={12} className="mr-1" />
                                                        {t('common.clear_all', 'Clear All')}
                                                    </Button>
                                                </div>
                                            </div>
                                            <div className="flex-1 overflow-x-auto overflow-y-auto border border-outline-variant/30 rounded-xl custom-scrollbar bg-surface-variant/5">
                                                <table className="w-full text-left text-xs min-w-max">
                                                    <thead className="bg-surface-variant/50 sticky top-0 backdrop-blur-sm z-10">
                                                        <tr>
                                                            <th className="px-4 py-2 font-medium opacity-70 w-12 text-center border-r border-outline-variant/20">#</th>
                                                            {savedRounds.map((round, i) => (
                                                                <th key={round.id} className="px-4 py-2 font-medium opacity-70 text-center border-r border-outline-variant/20 last:border-0 relative group">
                                                                    <div className="flex items-center justify-center gap-2">
                                                                        {t('common.round', 'Round')} {i + 1}
                                                                        <Button
                                                                            variant="ghost"
                                                                            size="sm"
                                                                            className="h-5 w-5 p-0 text-error opacity-0 group-hover:opacity-100 transition-opacity absolute right-1"
                                                                            onClick={() => handleRemoveSavedRound(round.id)}
                                                                            title={t('common.remove', 'Remove')}
                                                                        >
                                                                            <X size={12} />
                                                                        </Button>
                                                                    </div>
                                                                </th>
                                                            ))}
                                                        </tr>
                                                    </thead>
                                                    <tbody className="divide-y divide-outline-variant/20">
                                                        {Array.from({ length: Math.max(0, ...savedRounds.map(r => r.laps.length)) }).map((_, lapIndex) => (
                                                            <tr key={lapIndex} className="hover:bg-surface-variant/20 transition-colors">
                                                                <td className="px-4 py-2 opacity-50 text-center font-medium border-r border-outline-variant/20">{lapIndex + 1}</td>
                                                                {savedRounds.map((round) => {
                                                                    const lap = round.laps[lapIndex];
                                                                    return (
                                                                        <td key={round.id} className="px-4 py-2 font-mono text-center border-r border-outline-variant/20 last:border-0">
                                                                            {lap ? (
                                                                                <span className="text-success">{formatDelta(lap.deltaMs, deltaUnit)}</span>
                                                                            ) : (
                                                                                <span className="opacity-30">-</span>
                                                                            )}
                                                                        </td>
                                                                    );
                                                                })}
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                    <tfoot className="sticky bottom-0 bg-surface-variant/80 backdrop-blur-sm border-t border-outline-variant/30 z-10">
                                                        <tr>
                                                            <td className="px-4 py-3 font-semibold opacity-80 text-center border-r border-outline-variant/20">{t('common.total', 'Total')}</td>
                                                            {savedRounds.map(round => (
                                                                <td key={round.id} className="px-4 py-3 font-mono font-bold text-success text-center border-r border-outline-variant/20 last:border-0">
                                                                    {formatDelta(round.totalTimeMs, deltaUnit)}
                                                                </td>
                                                            ))}
                                                        </tr>
                                                    </tfoot>
                                                </table>
                                            </div>
                                        </div>
                                    )}
                                </>
                            ) : (
                                // Scanner Laps View
                                <div className="flex-1 min-h-0 flex flex-col">
                                    {!isScannerCompanionActive ? (
                                        <div className="text-center p-8 border border-dashed border-outline-variant/30 rounded-xl text-xs opacity-50 bg-surface-variant/10 shrink-0">
                                            {t('performance.stopwatch.scanner_offline', 'Companion disconnected or Scanner Stopwatch not running.')}
                                        </div>
                                    ) : (
                                        <div className="flex-1 min-h-0 flex flex-col">
                                            {batchProgress && (
                                                <div className="mb-2 px-3 py-2 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-between text-xs shrink-0">
                                                    <span className="font-semibold text-primary">
                                                        {t('performance.stopwatch.batch_running', 'Running {{current}} / {{total}}', { current: batchProgress.current, total: batchProgress.total })}
                                                    </span>
                                                    <span className="font-mono text-on-surface-variant">{batchProgress.label}</span>
                                                </div>
                                            )}
                                            {isStandaloneBatch && !batchProgress && (
                                                <div className="mb-2 px-3 py-2 rounded-lg bg-secondary/10 border border-secondary/20 text-xs text-secondary shrink-0">
                                                    {t('performance.stopwatch.standalone_active', 'Companion standalone batch active — display match comparison disabled.')}
                                                </div>
                                            )}
                                            {scannerLaps.length > 0 && (
                                                <div className="flex items-center justify-between gap-2 mb-2 shrink-0 px-2 pt-2">
                                                    <span className="text-[11px] text-on-surface-variant/70">
                                                        {scannerLaps.length > 100
                                                            ? t('performance.stopwatch.showing_latest', 'Showing latest {{shown}} of {{total}}', { shown: visibleScannerLaps.length, total: scannerLaps.length })
                                                            : t('performance.stopwatch.total_laps', 'Total: {{total}}', { total: scannerLaps.length })}
                                                    </span>
                                                    <div className="flex items-center gap-2">
                                                        <SplitButton
                                                            label={t('common.export', 'Export')}
                                                            onClick={handleExportScannerCsv}
                                                            variant="ghost"
                                                            size="sm"
                                                            className="h-6 text-xs text-primary/80 hover:bg-primary/10"
                                                            leftIcon={<Download size={12} />}
                                                            options={[
                                                                {
                                                                    label: t('performance.stopwatch.export_csv', 'Export CSV'),
                                                                    onClick: handleExportScannerCsv,
                                                                },
                                                                {
                                                                    label: t('performance.stopwatch.export_excel', 'Export Excel (.xlsx)'),
                                                                    onClick: () => {
                                                                        exportScannerExcel(scannerLaps, selectedDevice);
                                                                        feedback.toast.success(t('common.export_success', 'Exported successfully!'));
                                                                    },
                                                                },
                                                                {
                                                                    label: t('performance.stopwatch.export_word', 'Export Word (.docx)'),
                                                                    onClick: async () => {
                                                                        await exportScannerWord(scannerLaps, selectedDevice);
                                                                        feedback.toast.success(t('common.export_success', 'Exported successfully!'));
                                                                    },
                                                                },
                                                            ]}
                                                        />
                                                        <Button onClick={clearScannerLaps} variant="ghost" size="sm" className="h-6 text-xs text-error/80 hover:bg-error/10">
                                                            <Trash2 size={12} className="mr-1" />
                                                            {t('common.clear_all', 'Clear All')}
                                                        </Button>
                                                    </div>
                                                </div>
                                            )}
                                            <div className="flex-1 min-h-0 overflow-y-auto border border-outline-variant/30 rounded-xl custom-scrollbar bg-surface-variant/5">
                                            <table className="w-full text-xs text-left">
                                                <thead className="bg-surface-variant/50 sticky top-0 backdrop-blur-sm z-10">
                                                    <tr>
                                                        <th className="px-4 py-3 font-medium opacity-70 w-12 text-center">#</th>
                                                        <th className="px-4 py-3 font-medium opacity-70">{t('performance.stopwatch.scanner_content', 'Content')}</th>
                                                        <th className="px-4 py-3 font-medium opacity-70" title="Init + Search + Decode">{t('performance.stopwatch.scanner_latency', 'Latency (3-step)')}</th>
                                                        {showMatchColumn && <th className="px-4 py-3 font-medium opacity-70 w-16 text-center">{t('performance.stopwatch.scanner_match', 'Match')}</th>}
                                                    </tr>
                                                </thead>
                                                <tbody className="divide-y divide-outline-variant/20">
                                                    {visibleScannerLaps.map((lap, i) => {
                                                        const lapNumber = scannerLapStartIndex + i + 1;
                                                        const isValid = showMatchColumn ? lap.barcodeValue === payload : null;
                                                        return (
                                                            <tr key={lapNumber} className="hover:bg-surface-variant/20 group transition-colors">
                                                                <td className="px-4 py-3 opacity-50 text-center">{lapNumber}</td>
                                                                <td className="px-4 py-3 font-mono">{lap.barcodeValue}</td>
                                                                <td className="px-4 py-3">
                                                                    <div className="flex flex-col gap-0.5">
                                                                        <span className="font-semibold text-success">{lap.totalLatencyMs}ms total</span>
                                                                        <span className="text-[10px] opacity-60">Init: {lap.cameraInitMs}ms</span>
                                                                        <span className="text-[10px] opacity-60">Search: {lap.searchMs}ms</span>
                                                                        <span className="text-[10px] opacity-60">Decode: {lap.decodeMs}ms</span>
                                                                    </div>
                                                                </td>
                                                                {showMatchColumn && (
                                                                    <td className="px-4 py-3 text-center">
                                                                        {isValid ? <CheckCircle2 size={16} className="text-success mx-auto" /> : <XCircle size={16} className="text-error mx-auto" />}
                                                                    </td>
                                                                )}
                                                            </tr>
                                                        );
                                                    })}
                                                    {pendingLap && (
                                                        <tr className="bg-primary/5 animate-pulse">
                                                            <td className="px-4 py-3 opacity-50 text-center">-</td>
                                                            <td className="px-4 py-3 opacity-60 italic">Processing...</td>
                                                            <td className="px-4 py-3 opacity-60 italic">-</td>
                                                            {showMatchColumn && <td className="px-4 py-3">-</td>}
                                                        </tr>
                                                    )}
                                                </tbody>
                                            </table>
                                        </div>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </Section>
            <div className="flex items-center justify-between w-full mt-2 shrink-0">
                <div className="flex items-center gap-2">
                    <div className="w-40">
                        <Select
                            options={[
                                { label: t('logcat.entire_system', 'Entire System'), value: "" },
                                ...(settings.tools?.appPackage ? settings.tools.appPackage.split(',') : []).map(p => ({ label: p.trim(), value: p.trim() })).filter(o => o.value)
                            ]}
                            value={selectedPackage}
                            onChange={(e) => {
                                setSelectedPackage(e.target.value);
                                updateSetting('stopwatchSelectedPackage', e.target.value);
                            }}
                            leftIcon={<PackageIcon size={14} />}
                            disabled={isStopwatchRunning}
                            containerClassName="w-full"
                            dropdownPosition="top"
                        />
                    </div>
                    <div className="w-28">
                        <Select
                            options={[
                                { label: "Verbose", value: "V" },
                                { label: "Debug", value: "D" },
                                { label: "Info", value: "I" },
                                { label: "Warning", value: "W" },
                                { label: "Error", value: "E" },
                                { label: "Fatal", value: "F" },
                                { label: "Silent", value: "S" },
                            ]}
                            value={logLevel}
                            onChange={(e) => {
                                setLogLevel(e.target.value);
                                updateSetting('logcatLevel', e.target.value);
                            }}
                            dropdownPosition="top"
                        />
                    </div>
                    <div className="flex-1 min-w-[140px] sm:flex-none sm:w-48">
                        <input
                            type="text"
                            value={extraTags}
                            onChange={e => setExtraTags(e.target.value)}
                            onBlur={() => updateSetting('logcatExtraTags', extraTags)}
                            onKeyDown={e => {
                                if (e.key === 'Enter') {
                                    updateSetting('logcatExtraTags', extraTags);
                                }
                            }}
                            placeholder={t('logcat.custom_tags_placeholder', 'Tags (e.g. App:V)')}
                            className="w-full h-8 bg-surface border border-outline-variant/30 rounded-lg px-3 py-1 text-[13px] font-normal normal-case text-on-surface focus:outline-none focus:border-primary/50 transition-colors"
                            disabled={isStopwatchRunning}
                        />
                    </div>
                </div>
            </div>
        </div>
    );
}
