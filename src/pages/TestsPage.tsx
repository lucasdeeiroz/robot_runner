import { useState, useEffect, useRef } from 'react';
import { useTestSessions } from "@/lib/testSessionStore";
import { useSettings } from "@/lib/settings";
import { ToolboxView } from "@/components/tabs/tests/toolbox/ToolboxView";
import { HistorySubTab } from "@/components/tabs/tests/HistorySubTab";
import { ReportsSubTab } from "@/components/tabs/tests/ReportsSubTab";
import { AndroidVersionPill } from "@/components/atoms/AndroidVersionPill";
import { XCircle, LayoutGrid, Minimize2, Maximize2, FileText, Settings, Globe } from 'lucide-react';
import { PageHeader } from "@/components/organisms/PageHeader";
import clsx from 'clsx';
import { useTranslation } from "react-i18next";
import { TabBar } from "@/components/organisms/TabBar";
import { useDevices } from '@/lib/deviceStore';
import { DeviceSelector } from '@/components/molecules/DeviceSelector';
import { Device } from '@/lib/types';
import { Button } from '@/components/atoms/Button';
import { Switch } from "@/components/atoms/Switch";
import { AnimatePresence } from 'framer-motion';
import { StaggerContainer, StaggerItem } from '@/components/motion/MotionPrimitives';
import { useOutsideClick } from '@/hooks/useOutsideClick';

interface TestsPageProps {
    onNavigate?: (page: string) => void;
}

export function TestsPage({ onNavigate }: TestsPageProps) {
    const { t } = useTranslation();
    const { settings, updateSetting } = useSettings();
    const { sessions, activeSessionId, setActiveSessionId, clearSession } = useTestSessions();
    const isExplorer = settings.usageMode === 'explorer';
    const initialTab = isExplorer ? (sessions.length > 0 ? sessions[0].runId : 'reports') : 'history';
    const [subTab, setSubTab] = useState<'history' | string>(initialTab);

    useEffect(() => {
        const handleNavigateSubTab = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail && detail === 'history') {
                setSubTab('history');
                setActiveSessionId('dashboard');
            } else if (detail && detail === 'reports') {
                setSubTab('reports');
                setActiveSessionId('dashboard');
            }
        };
        window.addEventListener('ai_navigate_tests_subtab', handleNavigateSubTab);
        return () => window.removeEventListener('ai_navigate_tests_subtab', handleNavigateSubTab);
    }, [setActiveSessionId]);

    // Settings Dropdown State
    const [isSettingsOpen, setIsSettingsOpen] = useState(false);
    const settingsRef = useRef<HTMLDivElement>(null);
    useOutsideClick(settingsRef, () => setIsSettingsOpen(false));

    const [isGridView, setIsGridView] = useState(false);
    // Track visible sessions in Grid View. Default to all active session IDs.
    const [visibleGridSessions, setVisibleGridSessions] = useState<Set<string>>(new Set());

    // Smart Grid State
    const gridContainerRef = useRef<HTMLDivElement>(null);
    const [gridCols, setGridCols] = useState(1);

    // Device Management (Global)
    const { devices, selectedDevices, loading: loadingDevices, loadDevices: refreshDevices, setSelectedDevices } = useDevices();

    // Toolbox session helper
    const { addToolboxSession } = useTestSessions();
    const busyDeviceIds = sessions.filter(s => s.status === 'running' && s.type === 'test').map(s => s.deviceUdid);

    const handleDeviceToggle = (udid: string) => {
        // Enforce Single Selection
        if (selectedDevices.includes(udid)) {
            setSelectedDevices([]);
        } else {
            setSelectedDevices([udid]);
        }
    };



    const handleOpenToolbox = (device: Device) => {
        const name = device.model;
        addToolboxSession(device.udid, name, device.model, device.android_version || undefined);
        // Switch to the new session tab
        setActiveSessionId(device.udid); // Toolbox sessions use UDID as runId often
        setSubTab(device.udid);
    };



    // Filter visible sessions for Grid View
    const visibleSessions = sessions.filter(s => visibleGridSessions.has(s.runId));

    useEffect(() => {
        if (!isGridView) return;

        const updateGrid = () => {
            if (!gridContainerRef.current) return;
            const width = gridContainerRef.current.offsetWidth;
            const minWidth = 360; // Increased min-width to avoid crowding
            const count = visibleSessions.length;
            if (count === 0) return;

            const maxCols = Math.max(1, Math.floor(width / minWidth));

            // If only 1 col fits, accept it.
            if (maxCols === 1) {
                setGridCols(1);
                return;
            }

            let bestCols = maxCols;
            let minWaste = Infinity;

            // Iterate down to 2. We skip 1 to avoid "stacking" unless necessary.
            for (let c = maxCols; c >= 2; c--) {
                const rows = Math.ceil(count / c);
                const slots = rows * c;
                const waste = slots - count;

                if (waste <= minWaste) {
                    minWaste = waste;
                    bestCols = c;
                }
            }
            setGridCols(bestCols);
        };

        const observer = new ResizeObserver(updateGrid);
        if (gridContainerRef.current) observer.observe(gridContainerRef.current);
        // Also run on session count change
        updateGrid();

        return () => observer.disconnect();
    }, [isGridView, visibleSessions.length]);

    // Auto-disable grid if items drop below 2
    useEffect(() => {
        if (isGridView && visibleSessions.length < 2) {
            setIsGridView(false);
            if (visibleSessions.length === 1) {
                // Switch to that session tab
                setSubTab(visibleSessions[0].runId);
            }
            // Reset grid visibility so it can be re-opened populated
            setVisibleGridSessions(new Set(sessions.map(s => s.runId)));
        }
    }, [isGridView, visibleSessions.length]);

    // Sync visibleGridSessions when sessions change (e.g. new session added)
    useEffect(() => {
        setVisibleGridSessions(prev => {
            const next = new Set(prev);
            sessions.forEach(s => {
                if (!prev.has(s.runId)) next.add(s.runId);
            });
            return next;
        });
    }, [sessions.length]);

    const toggleGridSession = (id: string) => {
        setVisibleGridSessions(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    useEffect(() => {
        if (activeSessionId !== 'dashboard') {
            setSubTab(activeSessionId);
        } else {
            setSubTab(prev => (prev === 'history' || prev === 'reports') ? prev : (isExplorer ? 'reports' : 'history'));
        }
    }, [activeSessionId, isExplorer]);

    const handleTabChange = (id: string) => {
        setSubTab(id);
        if (id !== 'history' && id !== 'reports') {
            setActiveSessionId(id);
        } else {
            setActiveSessionId('dashboard');
        }
    };

    const activeSession = sessions.find(s => s.runId === subTab);

    return (
        <div className="h-full flex-1 min-h-0 flex flex-col gap-4">
            <PageHeader
                title={t('sidebar.tests')}
                description={t('sidebar.description_tests')}
                icon={FileText}
                iconSize="xl"
            />


            {/* View Toggle (Grid/Tabs) */}
            <div className="absolute top-4 right-4 z-10 hidden md:block">
            </div>

            {/* Modified Tabs Row with Grid Toggle */}
            <TabBar
                tabs={[
                    ...(isExplorer ? [] : [
                        {
                            id: 'history',
                            label: t('tests_page.history', 'History'),
                            selected: isGridView ? false : undefined
                        },
                    ]),
                    {
                        id: 'reports',
                        label: t('tests_page.reports', 'Reports'),
                        selected: isGridView ? false : undefined
                    },
                    ...sessions.map(s => {
                        const isSuccess = s.exitCode === "0";
                        const isFailed = s.status === 'finished' && !isSuccess;

                        return {
                            id: s.runId,
                            label: (
                                <div className="flex items-center gap-2">
                                    {/* Status Dot */}
                                    {s.type === 'toolbox' && <span className="w-2.5 h-2.5 rounded-full bg-on-surface/10" />}
                                    {s.type === 'test' && s.status === 'running' && <span className="w-2.5 h-2.5 rounded-full bg-orange-500 animate-pulse" />}
                                    {s.type === 'test' && s.status === 'finished' && isSuccess && <span className="w-2.5 h-2.5 rounded-full bg-success" />}
                                    {s.type === 'test' && isFailed && <span className="w-2.5 h-2.5 rounded-full bg-error" />}
                                    {s.type === 'test' && s.status === 'error' && <span className="w-2.5 h-2.5 rounded-full bg-error" />}

                                    {s.androidVersion === 'web' ? (
                                        <>
                                            <span className="capitalize">{s.deviceModel || s.deviceName}</span>
                                            <Globe size={13} className="text-primary shrink-0" />
                                        </>
                                    ) : (
                                        <>
                                            <span>{s.deviceModel || s.deviceName}</span>
                                            <AndroidVersionPill version={s.androidVersion} />
                                        </>
                                    )}
                                </div>
                            ),
                            onClose: () => clearSession(s.runId),
                            selected: isGridView ? visibleGridSessions.has(s.runId) : undefined
                        };
                    })
                ]}
                activeId={subTab}
                onChange={(id) => {
                    if (isGridView) {
                        if (id === 'history' || id === 'reports') {
                            setIsGridView(false);
                            handleTabChange(id);
                        } else {
                            toggleGridSession(id);
                        }
                    } else {
                        handleTabChange(id);
                    }
                }}
                variant="pills"
                className="z-20 relative shrink-0"
                layoutId="tests-page-tabs"
                actions={
                    <div className="flex flex-wrap items-center gap-2">
                        {sessions.length >= 2 ? (
                            <Button
                                variant="unstyled"
                                size="icon"
                                onClick={() => setIsGridView(!isGridView)}
                                className={clsx(
                                    "rounded-2xl border transition-all shrink-0 flex items-center justify-center",
                                    isGridView
                                        ? "bg-primary/10 border-none text-primary dark:text-primary/80"
                                        : "border-none text-on-surface-variant/80 hover:text-on-surface-variant/80 hover:bg-surface-variant/30"
                                )}
                                title={isGridView ? t('toolbox.actions.switch_to_tabs') : t('toolbox.actions.switch_to_grid')}
                            >
                                <LayoutGrid size={20} />
                            </Button>
                        ) : undefined}
                        <DeviceSelector
                            devices={devices}
                            selectedDevices={selectedDevices}
                            toggleDevice={handleDeviceToggle}
                            loadingDevices={loadingDevices}
                            loadDevices={refreshDevices}
                            handleOpenToolbox={handleOpenToolbox}
                            busyDeviceIds={busyDeviceIds}
                            onDropdownOpen={() => {
                                if (selectedDevices.length > 1) {
                                    setSelectedDevices([selectedDevices[0]]);
                                }
                            }}
                            compact={sessions.length >= 2}
                        />
                        <div ref={settingsRef} className="relative">
                            <Button
                                variant="unstyled"
                                size="icon"
                                onClick={() => setIsSettingsOpen(!isSettingsOpen)}
                                className={clsx(
                                    "rounded-2xl border transition-all shrink-0 h-8 w-8 flex items-center justify-center",
                                    isSettingsOpen
                                        ? "bg-primary/10 border-none text-primary dark:text-primary/80"
                                        : "border-none text-on-surface-variant/80 hover:text-on-surface-variant/80 hover:bg-surface-variant/30"
                                )}
                                title={t('settings.title')}
                            >
                                <Settings size={20} />
                            </Button>

                            <AnimatePresence>
                                {isSettingsOpen && (
                                    <StaggerContainer
                                        className="absolute top-full right-0 mt-2 w-[min(18rem,calc(100vw-2rem))] bg-surface backdrop-blur-md border border-outline-variant/30 rounded-2xl shadow-xl p-3 z-50 flex flex-col gap-4"
                                        onClick={(e: React.MouseEvent) => e.stopPropagation()}
                                    >
                                        <div className="text-xs font-bold uppercase tracking-wider text-on-surface-variant/60 px-1">
                                            {t('settings.tool_options.title', 'Tool Options')}
                                        </div>

                                        <StaggerItem className="flex items-center justify-between gap-4">
                                            <div className="flex-1 min-w-0">
                                                <div className="text-sm font-medium text-on-surface/80">
                                                    {t('settings.recycle_device_views')}
                                                </div>
                                                <div className="text-[10px] text-on-surface-variant/60 leading-tight mt-0.5">
                                                    {t('settings.recycle_device_views_desc')}
                                                </div>
                                            </div>
                                            <Switch
                                                checked={settings.recycleDeviceViews}
                                                onCheckedChange={(c) => updateSetting('recycleDeviceViews', c)}
                                            />
                                        </StaggerItem>

                                        <StaggerItem className="flex items-center justify-between gap-4">
                                            <div className="flex-1 min-w-0">
                                                <div className="text-sm font-medium text-on-surface/80">
                                                    {t('settings.tool_options.allow_actions_during_test')}
                                                </div>
                                                <div className="text-[10px] text-on-surface-variant/60 leading-tight mt-0.5">
                                                    {t('settings.tool_options.allow_actions_during_test_desc')}
                                                </div>
                                            </div>
                                            <Switch
                                                checked={settings.allowActionsDuringTest}
                                                onCheckedChange={(c) => updateSetting('allowActionsDuringTest', c)}
                                            />
                                        </StaggerItem>
                                    </StaggerContainer>
                                )}
                            </AnimatePresence>
                        </div>
                    </div>
                }
            />

            {/* Content */}
            <div className="h-full flex-1 min-h-0 flex flex-col relative">
                {isGridView ? (
                    <div
                        ref={gridContainerRef}
                        className={clsx(
                            "h-full flex-1 min-h-0 overflow-y-auto grid gap-4 pb-4",
                            visibleSessions.length >= 4 ? "content-start" : ""
                        )}
                        style={{ 
                            gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))`, 
                            gridAutoRows: visibleSessions.length >= 4 ? '520px' : 'minmax(0, 1fr)' 
                        }}
                    >
                        {/* Session Grid Items */}
                        {visibleSessions.map((s) => {
                            return (
                                <GridItem
                                    key={s.runId}
                                    className="min-w-0 h-full"
                                    title={
                                        <div className="flex items-center gap-2">
                                            {s.type === 'toolbox' && <span className="w-2 h-2 rounded-2xl bg-on-surface/10" />}
                                            {s.type === 'test' && s.status === 'running' && <span className="w-2 h-2 rounded-2xl bg-orange-500 animate-pulse" />}
                                            {s.type === 'test' && s.status === 'finished' && <span className={clsx("w-2 h-2 rounded-2xl", (s.exitCode === "0") ? "bg-success" : "bg-error")} />}
                                            {s.androidVersion === 'web' ? (
                                                <>
                                                    <span className="capitalize">{s.deviceModel || s.deviceName}</span>
                                                    <Globe size={13} className="text-primary shrink-0" />
                                                </>
                                            ) : (
                                                <>
                                                    <span>{s.deviceModel || s.deviceName}</span>
                                                    <AndroidVersionPill version={s.androidVersion} className="bg-surface-variant/30" />
                                                </>
                                            )}
                                        </div>
                                    }
                                    onClose={() => clearSession(s.runId)}
                                    onHide={() => toggleGridSession(s.runId)}
                                    onMaximize={() => {
                                        setIsGridView(false);
                                        handleTabChange(s.runId);
                                    }}
                                >
                                    <ToolboxView session={s} isCompact={true} />
                                </GridItem>
                            );
                        })}
                    </div>
                ) : (
                    <div className="h-full flex-1 min-h-0 flex flex-col relative font-inter">
                        {subTab === 'history' && !isExplorer ? (
                            <div className="flex-1 flex flex-col">
                                <HistorySubTab onNavigate={onNavigate} />
                            </div>
                        ) : subTab === 'reports' ? (
                            <div className="flex-1 flex flex-col">
                                <ReportsSubTab />
                            </div>
                        ) : activeSession ? (
                            <div className="flex-1 min-h-0 flex flex-col">
                                <ToolboxView key={activeSession.deviceUdid || activeSession.runId} session={activeSession} />
                            </div>
                        ) : (
                            <div className="flex-1 flex flex-col items-center justify-center text-on-surface/80 gap-4">
                                <FileText size={48} className="opacity-20" />
                                <p>{t('tests_page.session_not_found')}</p>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div >
    );
}

function GridItem({ title, children, onClose, onHide, className, onMaximize }: { title: React.ReactNode, children: React.ReactNode, onClose?: () => void, onHide?: () => void, className?: string, onMaximize?: () => void }) {
    const { t } = useTranslation();
    return (
        <div className={clsx(
            "flex flex-col border border-outline-variant/30 rounded-2xl shadow-sm min-h-0 relative z-0",
            className
        )}>
            <div className="flex items-center justify-between px-3 py-2 border-b border-outline-variant/30 shrink-0">
                <span className="text-sm font-semibold text-on-surface-variant/80 flex items-center gap-2 max-w-[80%] truncate">
                    {title}
                </span>
                <div className="flex items-center gap-1">
                    {onMaximize && (
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={onMaximize}
                            className="h-6 w-6 p-0 text-on-surface/80 hover:text-on-surface-variant/80"
                            title={t('common.maximize')}
                        >
                            <Maximize2 size={14} />
                        </Button>
                    )}
                    {onHide && (
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={onHide}
                            className="h-6 w-6 p-0 text-on-surface/80 hover:text-on-surface-variant/80"
                            title={t('common.minimize')}
                        >
                            <Minimize2 size={14} />
                        </Button>
                    )}
                    {onClose && (
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={onClose}
                            className="h-6 w-6 p-0 text-on-surface/80 hover:text-error hover:bg-error/10"
                            title={t('common.close')}
                        >
                            <XCircle size={14} />
                        </Button>
                    )}
                </div>
            </div>
            <div className="flex-1 min-h-0 relative">
                {children}
            </div>
        </div>
    );
}
