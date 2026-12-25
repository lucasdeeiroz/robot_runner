import { useState, useEffect, useRef } from "react";
import { Map, Sparkles, ScanEye, Play, PlayCircle } from "lucide-react";
import { PageHeader } from "@/components/organisms/PageHeader";
import { useTranslation } from "react-i18next";
import { TestsSubTab } from "@/components/tabs/run/TestsSubTab";
import { InspectorSubTab } from "@/components/tabs/run/InspectorSubTab";
import { MapperSubTab } from "@/components/tabs/run/MapperSubTab";
import { AIGeneratorSubTab } from "@/components/tabs/run/AIGeneratorSubTab";
import { useTestSessions } from "@/lib/testSessionStore";
import { useDevices } from '@/lib/deviceStore'; // Import Global Store

import { useSettings, isToolGroupUnavailable } from "@/lib/settings";
import { Device } from "@/lib/types";
import { logEvent } from "@/lib/analytics";

// Atoms & Molecules
import { TabItem } from "@/components/molecules/Tabs";
import { TabBar } from "@/components/organisms/TabBar";
import { DeviceSelector } from "@/components/molecules/DeviceSelector";
import { useCompanion } from "@/hooks/useCompanion";
import { CompanionBadge } from "@/components/atoms/CompanionBadge";

type TabType = 'tests' | 'inspector' | 'mapper' | 'ai_generator';

interface RunPageProps {
    onNavigate?: (page: string) => void;
    initialTab?: TabType;
}

export function RunPage({ onNavigate, initialTab }: RunPageProps) {
    const { t } = useTranslation();
    const { systemCheckStatus, settings } = useSettings();
    const containerRef = useRef<HTMLDivElement>(null);
    const [isNarrow, setIsNarrow] = useState(false);

    useEffect(() => {
        if (!containerRef.current) return;
        const observer = new ResizeObserver((entries) => {
            for (const entry of entries) {
                setIsNarrow(entry.contentRect.width < 820);
            }
        });
        observer.observe(containerRef.current);
        return () => observer.disconnect();
    }, []);

    // Launcher stays unavailable while its testing dependencies are missing or still being identified in background
    const isLauncherDisabled = isToolGroupUnavailable(systemCheckStatus, 'testing') || settings.usageMode === 'explorer';
    const isLauncherPending = settings.usageMode !== 'explorer' && (systemCheckStatus?.pendingGroups?.includes('testing') ?? false);
    const isInspectorDisabled = false;

    // Tracks whether the user picked a tab, so a late dependency check never overrides their choice
    const userSelectedTabRef = useRef(false);

    const [activeTab, setActiveTab] = useState<TabType>(() => {
        if (initialTab && !(initialTab === 'tests' && isLauncherDisabled) && !(initialTab === 'inspector' && isInspectorDisabled)) return initialTab;
        if (isLauncherDisabled) return 'inspector';
        return 'tests';
    });

    // Restore the default Launcher tab once its dependencies are confirmed in background
    useEffect(() => {
        if (!isLauncherDisabled && !userSelectedTabRef.current && (!initialTab || initialTab === 'tests') && activeTab === 'inspector') {
            setActiveTab('tests');
        }
    }, [isLauncherDisabled]);

    // Safety check if status updates later
    useEffect(() => {
        if (activeTab === 'tests' && isLauncherDisabled) {
            setActiveTab('inspector');
        } else if (activeTab === 'inspector' && isInspectorDisabled) {
            setActiveTab('mapper');
        }
    }, [systemCheckStatus, settings.usageMode, activeTab]);

    // React to initialTab changes if they come later (e.g. redirect)
    useEffect(() => {
        if (initialTab) {
            if (initialTab === 'tests' && isLauncherDisabled) {
                setActiveTab('inspector');
            } else if (initialTab === 'inspector' && isInspectorDisabled) {
                setActiveTab('mapper');
            } else {
                setActiveTab(initialTab);
            }
        }
    }, [initialTab, isLauncherDisabled, isInspectorDisabled]);

    useEffect(() => {
        const handleNavigateSubTab = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail && (detail === 'tests' || detail === 'inspector' || detail === 'mapper' || detail === 'ai_generator')) {
                userSelectedTabRef.current = true;
                setActiveTab(detail as TabType);
            }
        };
        window.addEventListener('ai_navigate_run_subtab', handleNavigateSubTab);
        return () => window.removeEventListener('ai_navigate_run_subtab', handleNavigateSubTab);
    }, []);

    // Define Tabs
    const tabs: TabItem[] = [
        ...(settings.usageMode === 'explorer' ? [] : [{
            id: 'tests',
            label: !isNarrow ? t('run_tab.launcher') : '',
            icon: Play,
            tooltip: isLauncherPending
                ? t('startup.background.feature_pending', 'Checking required tools...')
                : (isNarrow ? t('run_tab.launcher') : undefined)
        }]),
        { id: 'inspector', label: !isNarrow ? t('run_tab.inspector') : '', icon: ScanEye, tooltip: isNarrow ? t('run_tab.inspector') : undefined },
        { id: 'mapper', label: !isNarrow ? t('dashboard.tabs.mapper', "Mapper") : '', icon: Map, tooltip: isNarrow ? t('dashboard.tabs.mapper', "Mapper") : undefined },
        { id: 'ai_generator', label: !isNarrow ? t('dashboard.tabs.scenarios', "Scenarios") : '', icon: Sparkles, tooltip: isNarrow ? t('dashboard.tabs.scenarios', "Scenarios") : undefined },
    ];

    // Global Device State
    const { devices, selectedDevices, loading: loadingDevices, loadDevices, setSelectedDevices } = useDevices();

    const activeDeviceId = selectedDevices[0] || "";
    const { status: companionStatus, deviceInfo: companionInfo, connectCompanion, launchCompanion } = useCompanion(activeDeviceId);

    const { sessions, addToolboxSession } = useTestSessions();
    // Only 'test' type sessions mark device as busy
    const busyDeviceIds = sessions.filter(s => s.status === 'running' && s.type === 'test').map(s => s.deviceUdid);

    // Enforce single selection when switching away from 'tests' tab
    useEffect(() => {
        if (activeTab !== 'tests' && selectedDevices.length > 1) {
            setSelectedDevices([selectedDevices[0]]);
        }
    }, [activeTab, selectedDevices, setSelectedDevices]);

    const toggleDevice = (udid: string) => {
        if (activeTab === 'tests') {
            // Multi-select allowed
            const newSelection = selectedDevices.includes(udid)
                ? selectedDevices.filter(id => id !== udid)
                : [...selectedDevices, udid];
            setSelectedDevices(newSelection);
        } else {
            // Single-select required
            setSelectedDevices([udid]);
        }
    };

    const handleOpenToolbox = (device: Device) => {

        const name = device.model; // Clean name without version
        addToolboxSession(device.udid, name, device.model, device.android_version || undefined);
        if (onNavigate) {
            onNavigate('tests');
        }
    };

    return (
        <div ref={containerRef} className="h-full flex flex-col gap-4">
            <PageHeader
                title={t('sidebar.run')}
                description={t('sidebar.description_run')}
                icon={PlayCircle}
                iconSize="xl"
            />

            {/* Header / Device Selection Bar */}
            <TabBar
                layoutId="run-page-tabs"
                tabs={tabs}
                activeId={activeTab}
                onChange={(id) => {
                    if (id === 'tests' && isLauncherDisabled) return;
                    if (id === 'inspector' && isInspectorDisabled) return;
                    userSelectedTabRef.current = true;
                    setActiveTab(id as TabType);
                    logEvent('run_tab_changed', { tab: id });
                }}
                variant="pills"
                className="z-20 relative"
                menus={
                    activeDeviceId ? (
                        <CompanionBadge
                            status={companionStatus}
                            deviceInfo={companionInfo}
                            showBattery={true}
                            onConnect={() => connectCompanion(true, true)}
                            onLaunch={launchCompanion}
                            className="hidden sm:inline-flex"
                        />
                    ) : undefined
                }
                actions={
                    <DeviceSelector
                        devices={devices}
                        selectedDevices={selectedDevices}
                        toggleDevice={toggleDevice}
                        loadingDevices={loadingDevices}
                        loadDevices={loadDevices}
                        handleOpenToolbox={handleOpenToolbox}
                        busyDeviceIds={busyDeviceIds}
                    />
                }
            />

            {/* Main Content Area */}
            <div className="flex-1 min-h-0 bg-surface p-2.5 sm:p-4 relative z-10 rounded-2xl border border-outline-variant/30 flex flex-col">
                {settings.usageMode !== 'explorer' && activeTab === 'tests' && (
                    <div className="h-full flex-1 min-h-0 flex flex-col">
                        <TestsSubTab selectedDevices={selectedDevices} devices={devices} onNavigate={onNavigate} />
                    </div>
                )}

                {activeTab === 'inspector' && (
                    <div className="h-full flex-1 min-h-0 flex flex-col">
                        <InspectorSubTab
                            selectedDevice={selectedDevices[0] || ""}
                            isActive={true}
                            isTestRunning={selectedDevices[0] ? busyDeviceIds.includes(selectedDevices[0]) : false}
                        />
                    </div>
                )}

                {activeTab === 'mapper' && (
                    <div className="h-full flex-1 min-h-0 flex flex-col">
                        <MapperSubTab
                            isActive={true}
                            selectedDeviceId={selectedDevices[0] || null}
                        />
                    </div>
                )}

                {activeTab === 'ai_generator' && (
                    <div className="h-full flex-1 min-h-0 flex flex-col">
                        <AIGeneratorSubTab onNavigate={onNavigate} />
                    </div>
                )}
            </div>
        </div >
    );
}
