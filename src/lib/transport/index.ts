import { invoke as tauriInvoke, isTauri } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { listenWebEvent, type TransportEvent, type UnlistenFn } from "./eventBus";
import { invokeWebCommand } from "./webCommands";
import { webUsbAdb } from "./webUsbAdb";

export type TransportMode = "tauri" | "webusb" | "web-readonly";

export function isTauriRuntime(): boolean {
    return isTauri();
}

export function isWebMode(): boolean {
    return !isTauri();
}

export function getTransportMode(): TransportMode {
    if (isTauri()) return "tauri";
    return webUsbAdb.isSupported() ? "webusb" : "web-readonly";
}

/**
 * Hybrid command invoker.
 * - On Desktop (installable/portable Tauri): delegates directly to Tauri IPC with zero overhead.
 * - On Web Browser: routes ADB & persistence commands through WebUSB ADB + browser storage.
 */
export async function invoke<T = unknown>(
    cmd: string,
    args?: Record<string, unknown>
): Promise<T> {
    if (isTauri()) {
        return tauriInvoke<T>(cmd, args);
    }
    return invokeWebCommand<T>(cmd, args);
}

/**
 * Hybrid event listener.
 * - On Desktop (Tauri): delegates directly to Tauri's event system.
 * - On Web Browser: subscribes to the local WebUSB streaming event bus.
 */
export async function listen<T = unknown>(
    event: string,
    handler: (event: TransportEvent<T>) => void
): Promise<UnlistenFn> {
    if (isTauri()) {
        return tauriListen<T>(event, (tauriEvt) => {
            handler({ event: tauriEvt.event, payload: tauriEvt.payload });
        });
    }
    return listenWebEvent<T>(event, handler);
}

export { webUsbAdb };
export { emitWebEvent } from "./eventBus";
export type { TransportEvent, UnlistenFn } from "./eventBus";
