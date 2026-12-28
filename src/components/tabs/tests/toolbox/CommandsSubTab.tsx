import { onPreferencesApplied } from '@/lib/cloudSync/preferences';
import { useState, useEffect, useRef } from "react";
import { Terminal, Send, Trash2, Power, Wifi, Smartphone, Battery, Save, Star, X, Square, Globe, Activity, Clock, Package, PackageSearch, Cpu, LayoutTemplate, Maximize, Grid } from "lucide-react";
import { invoke, listen, type UnlistenFn } from "@/lib/transport";
import { useTranslation } from "react-i18next";
import { Modal } from "@/components/organisms/Modal";
import { feedback } from "@/lib/feedback";
import { Section } from "@/components/organisms/Section";
import { Button } from "@/components/atoms/Button";
import { Input } from "@/components/atoms/Input";
import { DropdownMenu } from "@/components/molecules/DropdownMenu";

interface CommandsSubTabProps {
    selectedDevice: string;
    isTestRunning?: boolean;
    allowActionsDuringTest?: boolean;
}

interface SavedCommand {
    id: string;
    label: string;
    cmd: string;
}

const commandsCacheMap = new Map<string, string[]>();

export function CommandsSubTab({ selectedDevice, isTestRunning = false, allowActionsDuringTest = false }: CommandsSubTabProps) {
    const { t } = useTranslation();
    const cachedHistory = selectedDevice ? commandsCacheMap.get(selectedDevice) : undefined;
    const [command, setCommand] = useState("");
    const [history, setHistory] = useState<string[]>(() => cachedHistory ?? []);

    // Sync cache on history change
    useEffect(() => {
        if (selectedDevice) {
            commandsCacheMap.set(selectedDevice, history);
        }
    }, [selectedDevice, history]);
    const [isExecuting, setIsExecuting] = useState(false);
    const [savedCommands, setSavedCommands] = useState<SavedCommand[]>([]);
    const [currentCmdId, setCurrentCmdId] = useState<string | null>(null);
    const historyRef = useRef<HTMLDivElement>(null);

    // Save Command Modal State
    const [isSaveModalOpen, setIsSaveModalOpen] = useState(false);
    const [saveLabel, setSaveLabel] = useState("");



    // Listeners ref
    const listenersRef = useRef<UnlistenFn[]>([]);

    // Cleanup listeners on unmount
    useEffect(() => {
        return () => {
            listenersRef.current.forEach(unlisten => unlisten());
            listenersRef.current = [];
        };
    }, []);

    // Account sync or another tab may have changed the list, so it is never rebuilt from state
    const readSavedCommands = (): SavedCommand[] => {
        try {
            return JSON.parse(localStorage.getItem("saved_commands") ?? "[]") as SavedCommand[];
        } catch (e) {
            feedback.toast.error("commands.parse_error", e);
            return [];
        }
    };

    useEffect(() => {
        const reload = () => setSavedCommands(readSavedCommands());
        reload();
        return onPreferencesApplied(reload);
    }, []);

    const openSaveModal = () => {
        if (!command.trim()) return;
        setSaveLabel(command.length > 20 ? command.substring(0, 20) + "..." : command);
        setIsSaveModalOpen(true);
    };

    const confirmSaveCommand = () => {
        if (!saveLabel.trim()) return;

        const newCmd: SavedCommand = {
            id: Date.now().toString(),
            label: saveLabel,
            cmd: command
        };

        const updated = [...readSavedCommands(), newCmd];
        setSavedCommands(updated);
        localStorage.setItem("saved_commands", JSON.stringify(updated));

        setIsSaveModalOpen(false);
        setSaveLabel("");
    };

    const deleteSavedCommand = (id: string, e: React.MouseEvent) => {
        e.stopPropagation();
        if (!window.confirm(t('commands.actions.delete_confirm'))) return;
        const updated = readSavedCommands().filter(c => c.id !== id);
        setSavedCommands(updated);
        localStorage.setItem("saved_commands", JSON.stringify(updated));
    };


    const executeCommand = async (cmdStr: string, label?: string) => {
        // Generate ID
        const cmdId = `cmd_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
        setCurrentCmdId(cmdId);
        setIsExecuting(true);
        setHistory(prev => [...prev, `> ${label || cmdStr}`]);

        try {
            // Setup listeners
            const unlistenOutput = await listen<string>(`cmd-output-${cmdId}`, (event) => {
                setHistory(prev => [...prev, event.payload]);
            });
            const unlistenClose = await listen<string>(`cmd-close-${cmdId}`, (event) => {
                setHistory(prev => [...prev, `[Process exited: ${event.payload}]`]);
                setIsExecuting(false);
                setCurrentCmdId(null);
                // remove listeners
                listenersRef.current = listenersRef.current.filter(Fn => Fn !== unlistenOutput && Fn !== unlistenClose);
                unlistenOutput();
                unlistenClose();
            });

            listenersRef.current.push(unlistenOutput, unlistenClose);

            // Auto-scroll on start
            setTimeout(() => {
                if (historyRef.current) historyRef.current.scrollTop = historyRef.current.scrollHeight;
            }, 100);

            await invoke("start_adb_command", {
                id: cmdId,
                device: selectedDevice,
                command: cmdStr
            });

        } catch (e) {
            setHistory(prev => [...prev, `Error: ${e}`]);
            setIsExecuting(false);
            setCurrentCmdId(null);
        }
    };

    // Auto-scroll effect
    useEffect(() => {
        const el = historyRef.current;
        if (!el) return;

        const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
        if (isAtBottom) {
            el.scrollTop = el.scrollHeight;
        }
    }, [history]);

    const handleCancel = async () => {
        if (currentCmdId) {
            try {
                await invoke('stop_adb_command', { id: currentCmdId });
                setHistory(prev => [...prev, "^ Cancelled by user"]);
            } catch (e) {
                feedback.toast.error("commands.cancel_error", e);
            }
        }
    };

    const handleSend = () => {
        if (!command.trim()) return;
        executeCommand(command);
        setCommand("");
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'Enter' && !isExecuting) { // Prevent enter if executing
            handleSend();
        }
    };

    const handleConnectWifi = async () => {
        setIsExecuting(true);
        setHistory(prev => [...prev, `> Connecting over Wi-Fi...`]);
        try {
            // 1. Fetch IP Address
            const output = await invoke<string>('run_adb_command', { 
                device: selectedDevice, 
                args: ['shell', 'ip', 'addr', 'show', 'wlan0'] 
            });
            const ipMatch = output.match(/inet\s+(\d+\.\d+\.\d+\.\d+)/);
            
            if (ipMatch && ipMatch[1]) {
                const ip = ipMatch[1];
                setHistory(prev => [...prev, `> Device IP found: ${ip}`]);
                
                // 2. Restart ADB in tcpip mode
                setHistory(prev => [...prev, `> tcpip 5555`]);
                await invoke("start_adb_command", {
                    id: `cmd_tcpip_${Date.now()}`,
                    device: selectedDevice,
                    command: "tcpip 5555"
                });

                // 3. Wait for daemon restart
                await new Promise(r => setTimeout(r, 3000));

                // 4. Connect
                setHistory(prev => [...prev, `> adb connect ${ip}:5555`]);
                const result = await invoke<string>('adb_connect', { target: `${ip}:5555` });
                setHistory(prev => [...prev, result]);
                feedback.toast.success(t('common.connect_wifi_success', 'Wi-Fi connection established'));
            } else {
                setHistory(prev => [...prev, `> Failed to find device IP address on wlan0`]);
                feedback.toast.error("Could not find Wi-Fi IP address");
            }
        } catch (e) {
            setHistory(prev => [...prev, `> Error: ${String(e)}`]);
            feedback.toast.error("Wi-Fi connection error", e);
        } finally {
            setIsExecuting(false);
        }
    };

    const quickActionCategories = [
        {
            name: t('commands.categories.network', 'Network'),
            actions: [
                { label: t('commands.actions.ip_address', 'IP Address'), icon: <Wifi size={12} />, cmd: "shell ip addr show wlan0 | grep inet" },
                { label: t('commands.actions.ping_google', 'Ping Google'), icon: <Globe size={12} />, cmd: "shell ping -c 4 google.com" },
                { label: t('commands.actions.netstat', 'Netstat'), icon: <Activity size={12} />, cmd: "shell netstat" },
            ]
        },
        {
            name: t('commands.categories.device', 'Device & OS'),
            actions: [
                { label: t('commands.actions.battery', 'Battery Status'), icon: <Battery size={12} />, cmd: "shell dumpsys battery" },
                { label: t('commands.actions.reboot', 'Reboot'), icon: <Power size={12} />, cmd: "reboot" },
                { label: t('commands.actions.uptime', 'Uptime'), icon: <Clock size={12} />, cmd: "shell uptime" },
                { label: t('commands.actions.device_info', 'Device Info'), icon: <Smartphone size={12} />, cmd: "shell getprop ro.product.model" },
            ]
        },
        {
            name: t('commands.categories.apps', 'Apps & Packages'),
            actions: [
                { label: t('commands.actions.list_packages', '3rd Party Apps'), icon: <Package size={12} />, cmd: "shell pm list packages -3" },
                { label: t('commands.actions.list_all_packages', 'All Apps'), icon: <PackageSearch size={12} />, cmd: "shell pm list packages" },
                { label: t('commands.actions.top', 'Top Processes'), icon: <Cpu size={12} />, cmd: "shell top -n 1" },
            ]
        },
        {
            name: t('commands.categories.ui', 'UI & Display'),
            actions: [
                { label: t('commands.actions.dump_ui', 'Dump UI Hierarchy'), icon: <LayoutTemplate size={12} />, cmd: "shell uiautomator dump" },
                { label: t('commands.actions.screen_size', 'Screen Res'), icon: <Maximize size={12} />, cmd: "shell wm size" },
                { label: t('commands.actions.screen_density', 'Screen Density'), icon: <Grid size={12} />, cmd: "shell wm density" },
            ]
        }
    ];
    if (!selectedDevice) {
        return (
            <div className="h-full flex flex-col items-center justify-center text-on-surface/80">
                <Terminal size={48} className="mb-4 opacity-20" />
                <p>{t('commands.empty')}</p>
            </div>
        );
    }

    return (
        <div className="h-full flex-1 min-h-0 flex flex-col p-2 overflow-hidden">
            <Section
                title={t('commands.title', 'ADB Commands')}
                icon={Terminal}
                variant="transparent"
                className="pb-2 mb-2 p-2"
                status={
                    <div className="text-xs text-on-surface/80">
                        {selectedDevice}
                    </div>
                }
                // menus={!isNarrow ? null : null} // Placeholder removed

                actions={
                    <div className="flex items-center gap-1">
                        <Button
                            onClick={handleConnectWifi}
                            variant="ghost"
                            size="icon"
                            className="p-1 hover:text-primary text-on-surface-variant/80"
                            data-tooltip={t('common.connect_wifi', 'Connect via Wi-Fi')}
                            data-position="left"
                            disabled={isExecuting || (isTestRunning && !allowActionsDuringTest)}
                        >
                            <Wifi size={16} />
                        </Button>
                        <Button
                            onClick={() => setHistory([])}
                            variant="ghost"
                            size="icon"
                            className="p-1 hover:text-error text-on-surface-variant/80"
                            data-tooltip={t('commands.clear')}
                            data-position="left"
                        >
                            <Trash2 size={16} />
                        </Button>
                    </div>
                }
            />

            {/* Console Output */}
            <div
                ref={historyRef}
                className="relative flex-1 min-h-0 bg-surface text-on-surface/80 font-mono text-xs rounded-2xl border border-outline-variant/30 p-4 overflow-y-auto whitespace-pre-wrap custom-scrollbar"
            >
                {history.length === 0 && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center text-on-surface-variant/80 font-sans text-sm">
                        <Terminal size={32} className="opacity-20 mb-2" />
                        <p>{isTestRunning ? t('commands.status.test_running', "Test execution in progress") : t('commands.waiting')}</p>
                    </div>
                )}
                {history.map((line, i) => (
                    <div key={i} className="text-on-surface/80 whitespace-pre-wrap break-all">
                        {line.startsWith('>') ? <span className="text-primary dark:text-primary/80 font-bold">{line}</span> : line}
                    </div>
                ))}
            </div>

            {/* Actions Area */}
            <div className="space-y-2 p-2">
                {/* Quick Actions (Single line) */}
                <div className="flex gap-2 p-1 overflow-x-auto custom-scrollbar items-center">
                    {quickActionCategories.map((category) => (
                        <DropdownMenu
                            key={category.name}
                            direction="up"
                            align="left"
                            useAnchor={true}
                            trigger={
                                <Button
                                    variant="outline"
                                    className="bg-surface-variant/20 hover:bg-surface-variant text-[11px] font-bold border-outline-variant/30 py-1.5 px-3 whitespace-nowrap rounded-lg"
                                >
                                    {category.name}
                                </Button>
                            }
                            items={category.actions.map(action => ({
                                label: action.label,
                                icon: action.icon,
                                onClick: () => executeCommand(action.cmd, action.label),
                                disabled: isExecuting || (isTestRunning && !allowActionsDuringTest)
                            }))}
                        />
                    ))}
                </div>

                {/* Saved Commands */}
                {savedCommands.length > 0 && (
                    <div className="flex gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-warning/80 self-center mr-2">{t('commands.saved')}:</span>
                        {savedCommands.map(saved => (
                            <div
                                key={saved.id}
                                className="group flex items-center gap-1 bg-warning-container/50 border border-warning/20 rounded-2xl px-1 pr-2 overflow-hidden"
                            >
                                <Button
                                    onClick={() => setCommand(saved.cmd)} // Fill input
                                    disabled={isTestRunning && !allowActionsDuringTest}
                                    variant="ghost"
                                    className="flex items-center gap-2 px-2 py-1.5 text-xs font-medium text-on-warning-container hover:text-on-warning-container/50 h-auto"
                                    data-tooltip={saved.cmd}
                                    data-position="top"
                                    leftIcon={<Star size={12} className="fill-warning/40 text-warning-container/60" />}
                                >
                                    {saved.label}
                                </Button>
                                <Button
                                    onClick={(e) => deleteSavedCommand(saved.id, e)}
                                    variant="ghost"
                                    size="icon"
                                    className="p-1 h-5 w-5 text-warning/80 hover:text-error opacity-0 group-hover:opacity-100"
                                >
                                    <X size={12} />
                                </Button>
                            </div>
                        ))}
                    </div>
                )}
            </div>


            {/* Input Line */}
            <div className="flex gap-2">
                <div className="flex-1 flex items-center gap-2 bg-surface p-2 border-t border-outline-variant/30 rounded-2xl">
                    <Terminal size={18} className="text-on-surface-variant/80" />
                    <Input
                        value={command}
                        onChange={e => setCommand(e.target.value)}
                        onKeyDown={handleKeyDown}
                        placeholder={t('commands.input_placeholder', "Enter command...")}
                        className="flex-1 border-none outline-none font-mono text-sm bg-transparent"
                        autoComplete="off"
                        disabled={isExecuting}
                    />
                </div>

                <Button
                    onClick={openSaveModal}
                    disabled={!command.trim() || isExecuting}
                    variant="ghost"
                    className="px-3 bg-surface-variant/30 hover:bg-outline-variant text-on-surface-variant/80 border border-outline-variant/30"
                    data-tooltip={t('commands.actions.save')}
                    data-position="top"
                >
                    <Save size={18} />
                </Button>

                {isExecuting ? (
                    <Button
                        onClick={handleCancel}
                        variant="danger"
                        data-tooltip={t('commands.actions.cancel', "Cancel command")}
                        data-position="top"
                    >
                        <Square size={18} fill="currentColor" />
                    </Button>
                ) : (
                    <Button
                        onClick={handleSend}
                        disabled={!command.trim() || (isTestRunning && !allowActionsDuringTest)}
                        variant="primary"
                    >
                        <Send size={18} />
                    </Button>
                )}
            </div>

            {/* Save Command Modal */}
            <Modal
                isOpen={isSaveModalOpen}
                onClose={() => setIsSaveModalOpen(false)}
                title={t('commands.modal.title')}
            >
                <div className="space-y-4">
                    <div>
                        <label className="block text-sm font-medium text-on-surface-variant/80 mb-1">
                            {t('commands.modal.label')}
                        </label>
                        <Input
                            value={saveLabel}
                            onChange={(e) => setSaveLabel(e.target.value)}
                            placeholder={t('commands.modal.placeholder')}
                            className="bg-surface border-outline-variant/30 focus:ring-2 focus:ring-primary"
                            autoFocus
                        />
                    </div>
                    <div>
                        <label className="block text-sm font-medium text-on-surface-variant/80 mb-1">
                            {t('commands.modal.command')}
                        </label>
                        <div className="px-3 py-2 bg-surface-variant/30 rounded-2xl font-mono text-sm text-on-surface-variant/80 break-all border border-outline-variant">
                            {command}
                        </div>
                    </div>
                    <div className="flex justify-end gap-3 pt-4">
                        <Button
                            onClick={() => setIsSaveModalOpen(false)}
                            variant="ghost"
                            className="text-on-surface-variant/80 hover:bg-surface-variant/30"
                        >
                            {t('commands.modal.cancel')}
                        </Button>
                        <Button
                            onClick={confirmSaveCommand}
                            disabled={!saveLabel.trim()}
                            variant="primary"
                        >
                            {t('commands.modal.save')}
                        </Button>
                    </div>
                </div>
            </Modal>
        </div>
    );
}
