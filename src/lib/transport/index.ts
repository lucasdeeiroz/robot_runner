import { invoke as tauriInvoke, isTauri } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { listenWebEvent, type TransportEvent, type UnlistenFn } from "./eventBus";
import { localBridge } from "./localBridge";
import { invokeWebCommand } from "./webCommands";
import { webUsbAdb } from "./webUsbAdb";

export type TransportMode = "tauri" | "bridge" | "webusb" | "web-readonly";

export function isTauriRuntime(): boolean {
    return isTauri();
}

export function isWebMode(): boolean {
    return !isTauri();
}

export function getTransportMode(): TransportMode {
    if (isTauri()) return "tauri";
    if (localBridge.isConnected()) return "bridge";
    return webUsbAdb.isSupported() ? "webusb" : "web-readonly";
}

// Browser-local settings & secret commands that always stay scoped to the browser even when Bridge is active
const WEB_BROWSER_ONLY_COMMANDS = new Set([
    "get_portable_settings",
    "save_portable_settings",
    "encrypt_secret",
    "decrypt_secret",
    // Synced settings must not change which adb the computer runs
    "update_custom_adb_path",
]);

const WEB_FOLDERS = ["web-maps", "web-reports"];
const TEXT_FILE_COMMANDS = new Set(["save_file", "fs_write_text_file", "read_file", "fs_read_text_file"]);

function isAbsolutePath(path: string): boolean {
    // Environment variables (%USERPROFILE%, $HOME) are expanded by the Desktop backend
    return /^([a-zA-Z]:[\\/]|[\\/]|~|%|\$)/.test(path);
}

// Filesystem commands that stay in the browser when targeting its own folders
const WEB_VFS_COMMANDS = new Set([
    "fs_exists",
    "fs_mkdir",
    "fs_write_text_file",
    "fs_read_text_file",
    "fs_remove_file",
    "fs_read_dir_names",
    "save_file",
    "read_file",
    "open_path",
]);

function shouldStayBrowserLocal(cmd: string, args?: Record<string, unknown>): boolean {
    if (WEB_BROWSER_ONLY_COMMANDS.has(cmd)) return true;
    if (WEB_VFS_COMMANDS.has(cmd)) {
        const pathArg = typeof args?.path === "string" ? args.path : "";
        if (WEB_FOLDERS.some((folder) => pathArg === folder || pathArg.startsWith(`${folder}/`))) return true;
        // Text can be read from picked files and downloaded without a round trip. A relative path
        // would also end up in whatever folder the Desktop app was started from.
        return TEXT_FILE_COMMANDS.has(cmd) && !isAbsolutePath(pathArg);
    }
    return false;
}

/**
 * Hybrid command invoker (3-tier adapter):
 * 1. Desktop (installable/portable Tauri): direct Tauri IPC pass-through (zero overhead).
 * 2. Web + Local Bridge: authenticated loopback HTTP/SSE bridge to local Rust backend (full parity).
 * 3. Web + WebUSB ADB: direct browser WebUSB ADB + Companion socket + localStorage (zero install).
 */
export async function invoke<T = unknown>(
    cmd: string,
    args?: Record<string, unknown>
): Promise<T> {
    if (isTauri()) {
        return tauriInvoke<T>(cmd, args);
    }
    if (localBridge.isConnected() && !shouldStayBrowserLocal(cmd, args)) {
        try {
            return await localBridge.invoke<T>(cmd, args);
        } catch (err) {
            // Fall back to WebUSB only if the bridge explicitly reports an unmapped command
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.includes("is not mapped yet")) {
                throw err;
            }
        }
    }
    return invokeWebCommand<T>(cmd, args);
}

/**
 * Hybrid event listener.
 * - On Desktop (Tauri): delegates directly to Tauri's event system.
 * - On Web Browser: subscribes to the shared event bus (fed by both Local Bridge SSE and WebUSB streams).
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

export { webUsbAdb, localBridge };
export { DEFAULT_LOCAL_BRIDGE_URL } from "./localBridge";
export type { LocalBridgeConfig, LocalBridgeState } from "./localBridge";
export { emitWebEvent } from "./eventBus";
export type { TransportEvent, UnlistenFn } from "./eventBus";
