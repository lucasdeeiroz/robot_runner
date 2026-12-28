import React, { useEffect, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { useTranslation } from "react-i18next";
import {
    X,
    Camera,
    Video,
    Square,
    ArrowLeft,
    Home,
    LayoutGrid,
    Power,
    Volume2,
    VolumeX,
    Send,
    RefreshCw,
    MonitorSmartphone,
    Pause,
    Play,
} from "lucide-react";
import { Button } from "@/components/atoms/Button";
import { Input } from "@/components/atoms/Input";
import { invoke, isTauriRuntime, listen, localBridge } from "@/lib/transport";
import { feedback } from "@/lib/feedback";
import { useFileSave } from "@/hooks/useFileSave";

interface WebMirrorPayload {
    device: string;
}

const EMBEDDED_MIRROR_DOM_EVENT = "robot-runner-open-embedded-mirror";

export function openEmbeddedMirror(device: string): void {
    if (typeof window === "undefined" || !device) return;
    window.dispatchEvent(new CustomEvent<WebMirrorPayload>(EMBEDDED_MIRROR_DOM_EVENT, { detail: { device } }));
}

export function WebMirrorModal() {
    const { t } = useTranslation();
    const [deviceUdid, setDeviceUdid] = useState<string | null>(null);
    const [frameSrc, setFrameSrc] = useState<string | null>(null);
    const [screenSize, setScreenSize] = useState<[number, number]>([1080, 2400]);
    const [isPaused, setIsPaused] = useState(false);
    const [isRecording, setIsRecording] = useState(false);
    const [fps, setFps] = useState(0);
    const [textInput, setTextInput] = useState("");
    const [isLoadingFrame, setIsLoadingFrame] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const screenshotSaver = useFileSave({
        fileType: "Image",
        extensions: ["png"],
        defaultNamePrefix: "screenshot",
        settingPathKey: "screenshots",
    });

    const recordingSaver = useFileSave({
        fileType: "Video",
        extensions: ["mp4"],
        defaultNamePrefix: "recording",
        settingPathKey: "recordings",
    });

    const imgRef = useRef<HTMLImageElement>(null);
    const dragStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
    const activeRef = useRef(false);
    const pausedRef = useRef(false);
    const recordingRef = useRef(false);
    const deviceUdidRef = useRef<string | null>(null);

    useEffect(() => {
        pausedRef.current = isPaused;
    }, [isPaused]);

    useEffect(() => {
        recordingRef.current = isRecording;
    }, [isRecording]);

    useEffect(() => {
        deviceUdidRef.current = deviceUdid;
    }, [deviceUdid]);

    // Subscribe to both DOM embedded-mirror events (Desktop & Web) and web transport "open-web-mirror" events
    useEffect(() => {
        const handleOpen = (device: string) => {
            if (!device) return;
            setDeviceUdid(device);
            setIsPaused(false);
            setErrorMsg(null);
        };

        const onDomEvent = (e: Event) => {
            const detail = (e as CustomEvent<WebMirrorPayload>).detail;
            if (detail?.device) handleOpen(detail.device);
        };
        window.addEventListener(EMBEDDED_MIRROR_DOM_EVENT, onDomEvent);

        let unlisten: (() => void) | null = null;
        if (!isTauriRuntime()) {
            void listen<WebMirrorPayload>("open-web-mirror", ({ payload }) => {
                if (payload?.device) handleOpen(payload.device);
            }).then((fn) => {
                unlisten = fn;
            });
        }

        return () => {
            window.removeEventListener(EMBEDDED_MIRROR_DOM_EVENT, onDomEvent);
            unlisten?.();
        };
    }, []);

    const closeModal = useCallback(() => {
        const activeDevice = deviceUdidRef.current;
        if (recordingRef.current && activeDevice) {
            // Stop orphaned screenrecord process on device without blocking modal dismissal
            void invoke("run_adb_command", {
                device: activeDevice,
                args: ["shell", "pkill -2 screenrecord || killall -2 screenrecord"],
            }).catch(() => undefined);
        }
        activeRef.current = false;
        recordingRef.current = false;
        setDeviceUdid(null);
        setFrameSrc(null);
        setIsRecording(false);
        setFps(0);
        setErrorMsg(null);
    }, []);

    // Live frame streaming loop over WebUSB (uses Companion /screenshot/fast when available, else screencap)
    useEffect(() => {
        if (!deviceUdid) return;
        activeRef.current = true;
        setIsLoadingFrame(true);

        void invoke<[number, number]>("get_device_screen_size", { deviceId: deviceUdid })
            .then((size) => {
                if (Array.isArray(size) && size[0] > 0 && size[1] > 0) {
                    setScreenSize(size);
                }
            })
            .catch(() => undefined);

        let frameCount = 0;
        let lastFpsTick = performance.now();

        const loop = async () => {
            while (activeRef.current) {
                if (pausedRef.current) {
                    await new Promise((r) => setTimeout(r, 250));
                    continue;
                }
                const frameStart = performance.now();
                try {
                    const dataUrl = await invoke<string>("fetch_companion_fast_screenshot", {
                        device: deviceUdid,
                    });
                    if (!activeRef.current) break;
                    setFrameSrc(dataUrl);
                    setIsLoadingFrame(false);
                    setErrorMsg(null);

                    frameCount++;
                    const now = performance.now();
                    if (now - lastFpsTick >= 1000) {
                        setFps(Math.round((frameCount * 1000) / (now - lastFpsTick)));
                        frameCount = 0;
                        lastFpsTick = now;
                    }
                } catch (err) {
                    if (!activeRef.current) break;
                    setIsLoadingFrame(false);
                    setErrorMsg(err instanceof Error ? err.message : String(err));
                    await new Promise((r) => setTimeout(r, 1200));
                    continue;
                }

                // Cap frame request cadence slightly so touch/shell commands remain responsive
                const elapsed = performance.now() - frameStart;
                const delay = Math.max(40, 120 - elapsed);
                await new Promise((r) => setTimeout(r, delay));
            }
        };

        void loop();
        return () => {
            activeRef.current = false;
        };
    }, [deviceUdid]);

    const mapPointerToDevice = (e: React.PointerEvent<HTMLImageElement>): { x: number; y: number } | null => {
        const img = imgRef.current;
        if (!img) return null;
        const rect = img.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;

        const naturalW = img.naturalWidth || screenSize[0];
        const naturalH = img.naturalHeight || screenSize[1];
        const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const relY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        return {
            x: Math.round(relX * naturalW),
            y: Math.round(relY * naturalH),
        };
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
        const coords = mapPointerToDevice(e);
        if (!coords) return;
        dragStartRef.current = { x: coords.x, y: coords.y, time: Date.now() };
    };

    const handlePointerUp = async (e: React.PointerEvent<HTMLImageElement>) => {
        if (!deviceUdid || !dragStartRef.current) return;
        const start = dragStartRef.current;
        dragStartRef.current = null;
        const end = mapPointerToDevice(e);
        if (!end) return;

        const dist = Math.hypot(end.x - start.x, end.y - start.y);
        const duration = Math.max(120, Math.min(1200, Date.now() - start.time));
        try {
            if (dist < 18) {
                await invoke("adb_input_tap", { device: deviceUdid, x: end.x, y: end.y });
            } else {
                await invoke("adb_input_swipe", {
                    device: deviceUdid,
                    x1: start.x,
                    y1: start.y,
                    x2: end.x,
                    y2: end.y,
                    ms: duration,
                });
            }
        } catch (err) {
            console.warn("[WebMirror] Pointer dispatch failed:", err);
        }
    };

    const sendKey = async (keycode: string) => {
        if (!deviceUdid) return;
        try {
            await invoke("adb_input_keyevent", { device: deviceUdid, keycode });
        } catch (err) {
            console.warn("[WebMirror] Keyevent failed:", err);
        }
    };

    const handleSendText = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!deviceUdid || !textInput.trim()) return;
        const escaped = textInput.replace(/\s+/g, "%s");
        try {
            await invoke("adb_input_text", { device: deviceUdid, text: escaped });
            setTextInput("");
        } catch (err) {
            feedback.toast.raw.error(err instanceof Error ? err.message : String(err));
        }
    };

    const handleScreenshot = async () => {
        if (!deviceUdid) return;
        try {
            await screenshotSaver.saveFile(async (path) => {
                await invoke("save_screenshot", { device: deviceUdid, path });
            }, "feedback.screenshot_saved");
        } catch (err) {
            console.error("[WebMirror] Screenshot failed:", err);
        }
    };

    const handleToggleRecord = async () => {
        if (!deviceUdid) return;
        if (isRecording) {
            try {
                const savedPath = await recordingSaver.saveFile(async (path) => {
                    await invoke("stop_screen_recording", {
                        device: deviceUdid,
                        localPath: path,
                    });
                }, "feedback.recording_saved");
                if (savedPath) {
                    setIsRecording(false);
                }
            } catch (err) {
                setIsRecording(false);
                console.error("[WebMirror] Stop recording failed:", err);
            }
        } else {
            try {
                await invoke("start_screen_recording", { device: deviceUdid });
                setIsRecording(true);
            } catch (err) {
                feedback.toast.error("toolbox.recording.start_error", err);
            }
        }
    };

    if (!deviceUdid || typeof document === "undefined") return null;

    return createPortal(
        <AnimatePresence>
            <div className="fixed inset-0 z-[110] flex items-center justify-center p-2 sm:p-4">
                <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="absolute inset-0 bg-black/70 backdrop-blur-md"
                    onClick={closeModal}
                />
                <motion.div
                    initial={{ opacity: 0, scale: 0.96, y: 12 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.96, y: 12 }}
                    className="relative z-10 bg-surface border border-outline-variant/30 rounded-3xl shadow-2xl flex flex-col max-h-[94dvh] w-full max-w-xl overflow-hidden"
                >
                    {/* Header */}
                    <div className="flex items-center justify-between px-4 py-3 border-b border-outline-variant/20 bg-surface-variant/20">
                        <div className="flex items-center gap-2.5 min-w-0">
                            <MonitorSmartphone size={18} className="text-primary shrink-0" />
                            <div className="min-w-0">
                                <h3 className="text-sm font-bold text-on-surface truncate">
                                    {isTauriRuntime() || localBridge.isConnected()
                                        ? t("home.web_mirror.embedded_title", "Embedded Screen Mirror")
                                        : t("home.web_mirror.title", "WebUSB Screen Mirror")}
                                </h3>
                                <p className="text-[11px] text-on-surface-variant/70 font-mono truncate">
                                    {deviceUdid} • {isPaused ? t("home.web_mirror.paused", "Paused") : `${fps} FPS`}
                                </p>
                            </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                            <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => setIsPaused((p) => !p)}
                                title={isPaused ? t("home.web_mirror.resume", "Resume") : t("home.web_mirror.pause", "Pause")}
                                className="rounded-xl"
                            >
                                {isPaused ? <Play size={16} /> : <Pause size={16} />}
                            </Button>
                            <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => void handleScreenshot()}
                                title={t("toolbox.screenshot", "Screenshot")}
                                className="rounded-xl"
                            >
                                <Camera size={16} />
                            </Button>
                            <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => void handleToggleRecord()}
                                title={isRecording ? t("toolbox.stop_recording", "Stop Recording") : t("toolbox.record_screen", "Record Screen")}
                                className={`rounded-xl ${isRecording ? "text-error bg-error/10 animate-pulse" : ""}`}
                            >
                                {isRecording ? <Square size={15} /> : <Video size={16} />}
                            </Button>
                            <Button
                                variant="ghost"
                                size="icon"
                                onClick={closeModal}
                                aria-label={t("common.close", "Close")}
                                className="rounded-xl"
                            >
                                <X size={18} />
                            </Button>
                        </div>
                    </div>

                    {/* Interactive Screen Canvas */}
                    <div className="flex-1 min-h-[240px] sm:min-h-[380px] bg-black/90 flex items-center justify-center p-2 sm:p-3 overflow-hidden select-none">
                        {frameSrc ? (
                            <img
                                ref={imgRef}
                                src={frameSrc}
                                alt={t("home.web_mirror.screen_alt", "Mirrored Android device screen")}
                                draggable={false}
                                onPointerDown={handlePointerDown}
                                onPointerUp={(e) => void handlePointerUp(e)}
                                className="max-h-[50dvh] sm:max-h-[62vh] max-w-full object-contain rounded-xl cursor-crosshair touch-none shadow-xl border border-outline-variant/20"
                            />
                        ) : (
                            <div className="flex flex-col items-center gap-3 text-center px-6">
                                <RefreshCw size={24} className={`text-primary ${isLoadingFrame ? "animate-spin" : ""}`} />
                                <p className="text-xs text-on-surface-variant">
                                    {errorMsg || t("home.web_mirror.connecting", "Streaming device display over WebUSB...")}
                                </p>
                            </div>
                        )}
                    </div>

                    {/* Navigation & Text Input Footer */}
                    <div className="p-2.5 sm:p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-outline-variant/20 bg-surface-variant/10 flex flex-col gap-2.5">
                        <div className="flex flex-wrap items-center justify-center gap-1.5 sm:gap-2">
                            <Button variant="ghost" size="sm" onClick={() => void sendKey("4")} title="Back" className="rounded-xl px-3">
                                <ArrowLeft size={16} />
                            </Button>
                            <Button variant="ghost" size="sm" onClick={() => void sendKey("3")} title="Home" className="rounded-xl px-3">
                                <Home size={16} />
                            </Button>
                            <Button variant="ghost" size="sm" onClick={() => void sendKey("187")} title="Recents" className="rounded-xl px-3">
                                <LayoutGrid size={16} />
                            </Button>
                            <div className="w-px h-5 bg-outline-variant/30 mx-1" />
                            <Button variant="ghost" size="sm" onClick={() => void sendKey("24")} title="Volume Up" className="rounded-xl px-3">
                                <Volume2 size={16} />
                            </Button>
                            <Button variant="ghost" size="sm" onClick={() => void sendKey("25")} title="Volume Down" className="rounded-xl px-3">
                                <VolumeX size={16} />
                            </Button>
                            <Button variant="ghost" size="sm" onClick={() => void sendKey("26")} title="Power" className="rounded-xl px-3">
                                <Power size={16} />
                            </Button>
                        </div>

                        <form onSubmit={(e) => void handleSendText(e)} className="flex items-center gap-2">
                            <Input
                                value={textInput}
                                onChange={(e) => setTextInput(e.target.value)}
                                placeholder={t("home.web_mirror.input_placeholder", "Type text to send to device...")}
                                className="flex-1"
                            />
                            <Button
                                type="submit"
                                variant="primary"
                                size="sm"
                                disabled={!textInput.trim()}
                                leftIcon={<Send size={14} />}
                                className="rounded-xl h-10 px-4"
                            >
                                {t("ai_agent.send", "Send")}
                            </Button>
                        </form>
                    </div>
                </motion.div>
            </div>
        </AnimatePresence>,
        document.body
    );
}
