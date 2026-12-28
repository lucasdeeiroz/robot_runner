import React, { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Link2, Unplug, Copy, Check, Server, Terminal, Globe, ExternalLink } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Modal } from "@/components/organisms/Modal";
import { Button } from "@/components/atoms/Button";
import { Input } from "@/components/atoms/Input";
import {
    DEFAULT_LOCAL_BRIDGE_URL,
    invoke,
    isTauriRuntime,
    localBridge,
} from "@/lib/transport";
import { feedback } from "@/lib/feedback";

export const ROBOT_RUNNER_WEB_URL = "https://lucasdeeiroz.github.io/robot_runner/";

export interface DesktopBridgeStatus {
    running: boolean;
    url: string | null;
    port: number;
    token: string | null;
}

interface LocalBridgeModalProps {
    isOpen: boolean;
    onClose: () => void;
    onConnectionChanged?: () => void;
}

export function LocalBridgeModal({ isOpen, onClose, onConnectionChanged }: LocalBridgeModalProps) {
    const { t } = useTranslation();
    const isDesktop = isTauriRuntime();

    // Web mode state
    const [url, setUrl] = useState(localBridge.getSavedConfig()?.url || DEFAULT_LOCAL_BRIDGE_URL);
    const [token, setToken] = useState(localBridge.getSavedConfig()?.token || "");
    const [connecting, setConnecting] = useState(false);
    const [bridgeConnected, setBridgeConnected] = useState(localBridge.isConnected());

    // Desktop mode state
    const [desktopStatus, setDesktopStatus] = useState<DesktopBridgeStatus | null>(null);
    const [desktopBusy, setDesktopBusy] = useState(false);
    const [copiedField, setCopiedField] = useState<"url" | "token" | "web" | null>(null);

    useEffect(() => {
        if (!isOpen) return;
        if (isDesktop) {
            void invoke<DesktopBridgeStatus>("get_local_bridge_status")
                .then(setDesktopStatus)
                .catch(() => undefined);
        } else {
            const saved = localBridge.getSavedConfig();
            if (saved) {
                setUrl(saved.url);
                setToken(saved.token);
            }
            setBridgeConnected(localBridge.isConnected());
        }
    }, [isOpen, isDesktop]);

    const handleWebConnect = async (e: React.FormEvent) => {
        e.preventDefault();
        setConnecting(true);
        try {
            await localBridge.connect(url, token);
            setBridgeConnected(true);
            feedback.toast.success("home.bridge.connected_toast");
            onConnectionChanged?.();
            onClose();
        } catch (err) {
            feedback.toast.raw.error(err instanceof Error ? err.message : String(err));
        } finally {
            setConnecting(false);
        }
    };

    const handleWebDisconnect = () => {
        localBridge.disconnect();
        setBridgeConnected(false);
        feedback.toast.info("home.bridge.disconnected_toast");
        onConnectionChanged?.();
        onClose();
    };

    const handleDesktopToggle = async () => {
        setDesktopBusy(true);
        try {
            if (desktopStatus?.running) {
                const status = await invoke<DesktopBridgeStatus>("stop_local_bridge");
                setDesktopStatus(status);
                feedback.toast.info("home.bridge.server_stopped");
            } else {
                const status = await invoke<DesktopBridgeStatus>("start_local_bridge");
                setDesktopStatus(status);
                feedback.toast.success("home.bridge.server_started");
            }
            onConnectionChanged?.();
        } catch (err) {
            feedback.toast.raw.error(err instanceof Error ? err.message : String(err));
        } finally {
            setDesktopBusy(false);
        }
    };

    const copyText = async (value: string, field: "url" | "token" | "web") => {
        try {
            await navigator.clipboard.writeText(value);
            setCopiedField(field);
            setTimeout(() => setCopiedField(null), 1500);
        } catch {
            // ignore clipboard errors
        }
    };

    const handleOpenWebEdition = async () => {
        try {
            if (isDesktop) {
                await openUrl(ROBOT_RUNNER_WEB_URL);
            } else {
                window.open(ROBOT_RUNNER_WEB_URL, "_blank", "noopener,noreferrer");
            }
        } catch (err) {
            feedback.toast.raw.error(err instanceof Error ? err.message : String(err));
        }
    };

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            title={
                isDesktop
                    ? t("home.bridge.desktop_modal_title", "Web Local Bridge Server")
                    : t("home.bridge.web_modal_title", "Connect to Local Bridge")
            }
            className="max-w-lg"
        >
            {isDesktop ? (
                <div className="space-y-5">
                    <p className="text-xs text-on-surface-variant/80 leading-relaxed">
                        {t(
                            "home.bridge.desktop_desc",
                            "Expose a local authenticated loopback bridge (127.0.0.1) so Robot Runner Web can access emulators, Wi-Fi ADB, native Scrcpy, Appium, and Robot Framework without stopping ADB."
                        )}
                    </p>

                    <div className="bg-surface-variant/30 border border-outline-variant/20 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-3">
                            <div
                                className={`w-2.5 h-2.5 rounded-full ${
                                    desktopStatus?.running ? "bg-success animate-pulse" : "bg-on-surface-variant/30"
                                }`}
                            />
                            <div>
                                <div className="text-sm font-semibold text-on-surface">
                                    {desktopStatus?.running
                                        ? t("home.bridge.status_running", "Bridge Active")
                                        : t("home.bridge.status_stopped", "Bridge Stopped")}
                                </div>
                                <div className="text-[11px] font-mono text-on-surface-variant/70">
                                    {desktopStatus?.url || DEFAULT_LOCAL_BRIDGE_URL}
                                </div>
                            </div>
                        </div>

                        <Button
                            variant={desktopStatus?.running ? "danger" : "primary"}
                            size="sm"
                            onClick={() => void handleDesktopToggle()}
                            disabled={desktopBusy}
                            leftIcon={desktopStatus?.running ? <Unplug size={14} /> : <Server size={14} />}
                            className="rounded-xl px-4"
                        >
                            {desktopStatus?.running
                                ? t("home.bridge.stop_server", "Stop Bridge")
                                : t("home.bridge.start_server", "Start Bridge")}
                        </Button>
                    </div>

                    {desktopStatus?.running && desktopStatus.token && (
                        <div className="space-y-3 bg-surface-variant/20 border border-outline-variant/20 rounded-2xl p-4">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant/70">
                                    {t("home.bridge.url_label", "Bridge URL")}
                                </span>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => void copyText(desktopStatus.url || DEFAULT_LOCAL_BRIDGE_URL, "url")}
                                    leftIcon={copiedField === "url" ? <Check size={13} /> : <Copy size={13} />}
                                    className="h-7 px-2 text-xs rounded-lg"
                                >
                                    {copiedField === "url" ? t("common.copied", "Copied") : t("common.copy", "Copy")}
                                </Button>
                            </div>
                            <code className="block text-xs font-mono bg-surface/80 border border-outline-variant/20 rounded-xl px-3 py-2 text-on-surface break-all">
                                {desktopStatus.url || DEFAULT_LOCAL_BRIDGE_URL}
                            </code>

                            <div className="flex items-center justify-between gap-2 pt-1">
                                <span className="text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant/70">
                                    {t("home.bridge.token_label", "Pairing Token")}
                                </span>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => void copyText(desktopStatus.token || "", "token")}
                                    leftIcon={copiedField === "token" ? <Check size={13} /> : <Copy size={13} />}
                                    className="h-7 px-2 text-xs rounded-lg"
                                >
                                    {copiedField === "token" ? t("common.copied", "Copied") : t("common.copy", "Copy")}
                                </Button>
                            </div>
                            <code className="block text-xs font-mono bg-surface/80 border border-outline-variant/20 rounded-xl px-3 py-2 text-primary break-all">
                                {desktopStatus.token}
                            </code>
                        </div>
                    )}

                    <div className="bg-primary/5 border border-primary/20 rounded-2xl p-3.5 flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <div className="w-8 h-8 rounded-xl bg-primary/15 text-primary flex items-center justify-center shrink-0">
                                <Globe size={16} />
                            </div>
                            <div className="min-w-0">
                                <div className="text-xs font-semibold text-on-surface">
                                    {t("home.bridge.web_edition_title", "Robot Runner Web")}
                                </div>
                                <div className="text-[11px] font-mono text-on-surface-variant/75 truncate">
                                    {ROBOT_RUNNER_WEB_URL}
                                </div>
                            </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => void copyText(ROBOT_RUNNER_WEB_URL, "web")}
                                leftIcon={copiedField === "web" ? <Check size={13} /> : <Copy size={13} />}
                                className="h-8 px-2.5 text-xs rounded-xl"
                            >
                                {copiedField === "web" ? t("common.copied", "Copied") : t("common.copy", "Copy")}
                            </Button>
                            <Button
                                variant="primary"
                                size="sm"
                                onClick={() => void handleOpenWebEdition()}
                                rightIcon={<ExternalLink size={13} />}
                                className="h-8 px-3 text-xs rounded-xl"
                            >
                                {t("home.bridge.open_web", "Open Web")}
                            </Button>
                        </div>
                    </div>

                    <div className="flex items-center gap-2 text-[11px] text-on-surface-variant/70 bg-surface-variant/10 rounded-xl p-3">
                        <Terminal size={14} className="shrink-0 text-primary/70" />
                        <span>
                            {t("home.bridge.cli_hint", "CLI tip: launch Robot Runner with --bridge to start automatically.")}
                        </span>
                    </div>
                </div>
            ) : (
                <form onSubmit={(e) => void handleWebConnect(e)} className="space-y-4">
                    <p className="text-xs text-on-surface-variant/80 leading-relaxed">
                        {t(
                            "home.bridge.web_desc",
                            "Connect to a local Robot Runner Desktop bridge for full parity: Android emulators, Wi-Fi ADB, native Scrcpy, Appium, and no need to run adb kill-server."
                        )}
                    </p>

                    <Input
                        label={t("home.bridge.url_label", "Bridge URL")}
                        type="text"
                        value={url}
                        onChange={(e) => setUrl(e.target.value)}
                        placeholder={DEFAULT_LOCAL_BRIDGE_URL}
                    />

                    <Input
                        label={t("home.bridge.token_label", "Pairing Token")}
                        type="password"
                        value={token}
                        onChange={(e) => setToken(e.target.value)}
                        placeholder={t("home.bridge.token_placeholder", "Paste the 64-character token from Desktop Bridge")}
                    />

                    <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                        {bridgeConnected && (
                            <Button
                                type="button"
                                variant="danger"
                                size="sm"
                                onClick={handleWebDisconnect}
                                leftIcon={<Unplug size={14} />}
                                className="rounded-xl mr-auto"
                            >
                                {t("home.bridge.disconnect", "Disconnect")}
                            </Button>
                        )}
                        <Button type="button" variant="ghost" size="sm" onClick={onClose} className="rounded-xl">
                            {t("common.cancel", "Cancel")}
                        </Button>
                        <Button
                            type="submit"
                            variant="primary"
                            size="sm"
                            disabled={connecting || !token.trim()}
                            leftIcon={<Link2 size={14} />}
                            className="rounded-xl px-5"
                        >
                            {connecting
                                ? t("home.bridge.connecting", "Connecting...")
                                : t("home.bridge.connect", "Connect Bridge")}
                        </Button>
                    </div>
                </form>
            )}
        </Modal>
    );
}
