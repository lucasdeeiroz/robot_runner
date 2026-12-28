import { WEB_SETTINGS_KEY } from "./storageKeys";
import type { Device } from "@/lib/types";
import { emitWebEvent } from "./eventBus";
import { uint8ArrayToBase64, webUsbAdb, type WebUsbStreamHandle } from "./webUsbAdb";
import { shellEscape } from "./shellEscape";
import { parseBatteryInfo, parseMemInfo, queryBatteryAudit, queryDeviceStats, queryProcesses, startPolling } from "./webDeviceStats";
import {
    isWebDmesgActive,
    isWebLogcatActive,
    readWebDmesgBuffer,
    readWebLogcatBuffer,
    startWebDmesg,
    startWebLogcat,
    stopWebDmesg,
    stopWebLogcat,
} from "./webLogcat";
import { listWebFilePaths, readWebFile, readWebFolder, removeWebFile, writeWebFile } from "./webVfs";
import { downloadBlob, fileNameOf, getWebFile, isWebFilePath } from "@/lib/platform/webFiles";
import {
    COMPANION_REMOTE_PORT,
    checkCompanionInstalledWeb,
    companionRequestBytesWeb,
    companionRequestTextWeb,
    enableCompanionAccessibilityWeb,
    fetchCompanionScreenshotWeb,
    grantCompanionPermissionsWeb,
    launchCompanionAppWeb,
    startCompanionServerWeb,
    stopCompanionServerWeb,
} from "./webCompanion";

const activeShellCommands = new Map<string, WebUsbStreamHandle>();
const screenRecordingStreams = new Map<string, WebUsbStreamHandle>();
const activePolls = new Map<string, () => void>();
const PM_FAILURE = /^\s*(Failure|Error)\b/m;

const UI_CHANGE_MARKERS = [
    "ActivityTaskManager: START",
    "ActivityTaskManager: Displayed",
    "WINDOW_STATE_CHANGE",
    "focusChanged",
    "InputDispatcher: Focus entered",
    "InputDispatcher: Focus left",
    "AccessibilityManager: sendAccessibilityEvent",
];
const REPORTS_FOLDER = "web-reports";
const REMOTE_RECORDING = "/sdcard/robot_runner_rec.mp4";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseStorageDf(raw: string): { total: number; used: number } {
    for (const line of raw.split(/\r?\n/).slice(1)) {
        const [, total, used] = line.trim().split(/\s+/).map((part) => parseInt(part, 10));
        if (!Number.isNaN(total) && !Number.isNaN(used) && used !== undefined) return { total, used };
    }
    return { total: 0, used: 0 };
}

/** Same output as the Desktop command: a JPEG that fits in the given box. */
async function captureCompressedScreenshot(serial: string, maxWidth: number, maxHeight: number): Promise<string> {
    const png = await webUsbAdb.captureScreenshotBytes(serial);
    const bitmap = await createImageBitmap(new Blob([png as BlobPart], { type: "image/png" }));
    const scale = Math.min(1, maxWidth / bitmap.width, maxHeight / bitmap.height);
    const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
    return uint8ArrayToBase64(new Uint8Array(await jpeg.arrayBuffer()));
}

let wakeLock: WakeLockSentinel | null = null;
async function setBrowserAwake(enabled: boolean): Promise<void> {
    if (enabled && !wakeLock && "wakeLock" in navigator) {
        // Denied in background tabs or with low battery; keeping the screen on is only a convenience
        wakeLock = await navigator.wakeLock.request("screen").catch(() => null);
        wakeLock?.addEventListener("release", () => { wakeLock = null; });
    } else if (!enabled) {
        await wakeLock?.release();
        wakeLock = null;
    }
}

function startPoll(key: string, serial: string, intervalMs: number, poll: () => Promise<void>): void {
    activePolls.get(key)?.();
    activePolls.set(key, startPolling(serial, intervalMs, poll));
}

function stopPoll(key: string): void {
    activePolls.get(key)?.();
    activePolls.delete(key);
}

function readMeta(html: string, pattern: RegExp): string | undefined {
    const value = html.match(pattern)?.[1]?.trim();
    if (!value) return undefined;
    return new DOMParser().parseFromString(value, "text/html").documentElement.textContent ?? undefined;
}

async function queryDeviceInfo(serial: string): Promise<Device> {
    const script =
        "getprop ro.product.model; echo '---SEP---'; getprop ro.build.version.release; echo '---SEP---'; dumpsys battery; echo '---SEP---'; cat /proc/meminfo 2>/dev/null; echo '---SEP---'; df -k /data 2>/dev/null; echo '---SEP---'; pm list packages com.lucasdeeiroz.robotrunner 2>/dev/null";
    const stdout = await webUsbAdb.shellText(serial, script);
    const parts = stdout.split("---SEP---");

    const model = (parts[0] || "").trim() || webUsbAdb.getEntry(serial)?.name || "Android Device";
    const androidVersion = (parts[1] || "").trim() || undefined;
    const battery = parseBatteryInfo(parts[2] || "");
    const mem = parseMemInfo(parts[3] || "");
    const storage = parseStorageDf(parts[4] || "");
    const isCompanionInstalled = (parts[5] || "").includes("com.lucasdeeiroz.robotrunner");

    return {
        udid: serial,
        model,
        state: "device",
        android_version: androidVersion,
        battery_level: battery.level,
        battery_temp: battery.temp,
        is_charging: battery.isCharging,
        ram_total: mem.total || undefined,
        ram_used: mem.used || undefined,
        storage_total: storage.total || undefined,
        storage_used: storage.used || undefined,
        is_companion_installed: isCompanionInstalled,
        is_companion_active: false,
    };
}

function getStringArg(args: Record<string, unknown> | undefined, ...keys: string[]): string {
    if (!args) return "";
    for (const key of keys) {
        const value = args[key];
        if (typeof value === "string") return value;
        if (typeof value === "number" || typeof value === "boolean") return String(value);
    }
    return "";
}

function requireBoolArg(args: Record<string, unknown> | undefined, key: string): boolean {
    const value = args?.[key];
    if (typeof value !== "boolean") throw new Error(`Missing "${key}" argument.`);
    return value;
}

function getNumArg(args: Record<string, unknown> | undefined, fallback: number, ...keys: string[]): number {
    if (!args) return fallback;
    for (const key of keys) {
        const value = args[key];
        if (typeof value === "number" && Number.isFinite(value)) return value;
        if (typeof value === "string" && value.trim() !== "") {
            const parsed = Number(value);
            if (Number.isFinite(parsed)) return parsed;
        }
    }
    return fallback;
}

const DESKTOP_ONLY_COMMANDS = new Set([
    "run_robot_test",
    "run_maestro_test",
    "run_appium_test",
    "run_cypress_test",
    "run_selenium_test",
    "compile_and_send_rrt",
    "start_appium_server",
    "stop_appium_server",
    "open_appium_log_terminal",
    "start_appium_in_terminal",
    "start_ngrok",
    "stop_ngrok",
    "adb_connect",
    "adb_pair",
    "adb_pair_device",
    "call_claude_code_cli",
    "call_antigravity_cli",
    "get_git_status",
    "git_stage_file",
    "git_unstage_file",
    "git_commit",
    "git_push",
    "git_fetch",
    "git_pull",
    "create_venv",
    "install_requirements",
    "apply_portable_update",
    "check_environment",
    "dispatch_telemetry_event",
    "get_ai_context",
    "get_execution_failures",
    "get_folder_size",
    "get_host_local_ip",
    "get_node_children",
    "get_reports_dir",
    "get_robot_test_cases",
    "get_tool_version",
    "list_files",
    "open_log_folder",
    "parse_robot_xml",
    "read_compressed_image_base64",
    "read_file_tail",
    "resolve_test_path",
    "save_node_ai_analysis",
    "save_test_summary",
    "save_web_screenshot",
    "send_web_input",
    "start_web_recording",
    "stop_test",
    "stop_web_recording",
]);

function unsupportedAdbError(subcommand: string): Error {
    return new Error(`"adb ${subcommand}" is not available in the browser. Use "shell" commands, or Robot Runner Desktop.`);
}

function desktopOnlyError(cmd: string): Error {
    return new Error(`Command "${cmd}" requires Robot Runner Desktop (installable or portable) or a Local Bridge.`);
}

export async function invokeWebCommand<T>(
    cmd: string,
    args?: Record<string, unknown>
): Promise<T> {
    switch (cmd) {
        // ---- Device Discovery & Server Status ----
        case "is_adb_server_running":
            return (webUsbAdb.isSupported() && webUsbAdb.hasDevices()) as T;

        case "get_adb_version":
            return (webUsbAdb.isSupported() ? "WebUSB ADB (Tango 2.6)" : "WebUSB Unavailable") as T;

        case "update_custom_adb_path":
            return undefined as T;

        case "start_adb_server":
        case "restart_adb_server": {
            webUsbAdb.clearReleased();
            await webUsbAdb.reconnectAuthorizedDevices();
            return "WebUSB ADB ready" as T;
        }

        case "kill_adb_server":
        case "adb_disconnect_all": {
            await webUsbAdb.disconnectAll();
            return "Disconnected all WebUSB devices" as T;
        }

        case "adb_disconnect": {
            const target = getStringArg(args, "target", "device", "address");
            // Wireless targets (ip + port) only exist on Desktop
            if (!target) throw desktopOnlyError(cmd);
            await webUsbAdb.disconnectDevice(target);
            return "Disconnected" as T;
        }

        case "get_connected_devices": {
            if (!webUsbAdb.isSupported()) return [] as T;
            await webUsbAdb.reconnectAuthorizedDevices();
            const serials = webUsbAdb.getConnectedSerials();
            const devices = await Promise.all(
                serials.map(async (serial) => {
                    try {
                        return await queryDeviceInfo(serial);
                    } catch (err) {
                        console.warn(`[WebUSB ADB] Metadata query failed for ${serial}:`, err);
                        return {
                            udid: serial,
                            model: webUsbAdb.getEntry(serial)?.name || serial,
                            state: "device",
                        } as Device;
                    }
                })
            );
            return devices as T;
        }

        case "get_device_ip": {
            const device = getStringArg(args, "device");
            const out = await webUsbAdb.shellText(device, "ip addr show wlan0 2>/dev/null || ip route");
            const match = out.match(/inet\s+(\d+\.\d+\.\d+\.\d+)/);
            return (match ? match[1] : "") as T;
        }

        case "get_fleet_health": {
            const devices = await invokeWebCommand<Device[]>("get_connected_devices");
            return devices.map((d) => ({
                udid: d.udid,
                model: d.model,
                battery_level: d.battery_level ?? 0,
                battery_temp: d.battery_temp ?? 0,
                ram_used: d.ram_used ?? 0,
                ram_total: d.ram_total ?? 0,
                status: d.state,
            })) as T;
        }

        // ---- Shell & Raw ADB ----
        case "run_adb_command": {
            const device = getStringArg(args, "device");
            const rawArgs = Array.isArray(args?.args) ? (args.args as string[]) : [];
            if (rawArgs.length === 0) return "" as T;

            if (rawArgs[0] === "shell") {
                const shellCmd = rawArgs.slice(1).join(" ");
                return (await webUsbAdb.shellChecked(device, shellCmd)) as T;
            }
            if (rawArgs[0] === "get-state") {
                return (webUsbAdb.getEntry(device) ? "device" : "offline") as T;
            }
            if (rawArgs[0] === "get-serialno") {
                return device as T;
            }
            if (rawArgs[0] === "reboot") {
                const target = rawArgs[1] ? ` ${shellEscape(rawArgs[1])}` : "";
                return (await webUsbAdb.shellText(device, `reboot${target}`)).trim() as T;
            }
            if (rawArgs[0] === "logcat") {
                return (await webUsbAdb.shellChecked(device, rawArgs.map(shellEscape).join(" "))) as T;
            }
            throw unsupportedAdbError(rawArgs[0]);
        }

        case "start_adb_command": {
            const id = getStringArg(args, "id");
            const device = getStringArg(args, "device");
            const rawCommand = getStringArg(args, "command").trim();
            const [subcommand, ...rest] = rawCommand.split(/\s+/);
            if (subcommand !== "shell" && subcommand !== "logcat" && subcommand !== "reboot") {
                throw unsupportedAdbError(subcommand);
            }
            const shellCmd = subcommand === "shell"
                ? rawCommand.slice("shell".length).trim()
                : subcommand === "reboot"
                    ? (rest[0] ? `reboot ${shellEscape(rest[0])}` : "reboot")
                    : rawCommand;

            const handle = await webUsbAdb.spawnLineStream(
                device,
                shellCmd,
                (line) => emitWebEvent(`cmd-output-${id}`, line),
                () => {
                    activeShellCommands.delete(id);
                    emitWebEvent(`cmd-close-${id}`, "Process finished");
                }
            );
            activeShellCommands.set(id, handle);
            return undefined as T;
        }

        case "stop_adb_command": {
            const id = getStringArg(args, "id");
            const handle = activeShellCommands.get(id);
            if (handle) {
                activeShellCommands.delete(id);
                await handle.stop();
            }
            return undefined as T;
        }

        // ---- Input & Settings ----
        case "adb_input_tap": {
            const device = getStringArg(args, "device");
            const x = getNumArg(args, 0, "x");
            const y = getNumArg(args, 0, "y");
            await webUsbAdb.shellChecked(device, `input tap ${x} ${y}`);
            return undefined as T;
        }

        case "adb_input_swipe": {
            const device = getStringArg(args, "device");
            const x1 = getNumArg(args, 0, "x1");
            const y1 = getNumArg(args, 0, "y1");
            const x2 = getNumArg(args, 0, "x2");
            const y2 = getNumArg(args, 0, "y2");
            const ms = getNumArg(args, 300, "ms");
            await webUsbAdb.shellChecked(device, `input swipe ${x1} ${y1} ${x2} ${y2} ${ms}`);
            return undefined as T;
        }

        case "adb_input_keyevent": {
            const device = getStringArg(args, "device");
            const keycode = getStringArg(args, "keycode");
            await webUsbAdb.shellChecked(device, `input keyevent ${shellEscape(keycode)}`);
            return undefined as T;
        }

        case "adb_input_text": {
            const device = getStringArg(args, "device");
            const text = getStringArg(args, "text");
            await webUsbAdb.shellChecked(device, `input text ${shellEscape(text)}`);
            return undefined as T;
        }

        case "adb_settings_put": {
            const device = getStringArg(args, "device");
            const namespace = getStringArg(args, "namespace");
            const key = getStringArg(args, "key");
            const value = getStringArg(args, "value");
            await webUsbAdb.shellChecked(
                device,
                `settings put ${shellEscape(namespace)} ${shellEscape(key)} ${shellEscape(value)}`
            );
            return undefined as T;
        }

        case "adb_settings_get": {
            const device = getStringArg(args, "device");
            const namespace = getStringArg(args, "namespace");
            const key = getStringArg(args, "key");
            return (
                await webUsbAdb.shellChecked(device, `settings get ${shellEscape(namespace)} ${shellEscape(key)}`)
            ).trim() as T;
        }

        case "get_notifications": {
            const device = getStringArg(args, "device");
            return (await webUsbAdb.shellText(device, "dumpsys notification --noredact")) as T;
        }

        case "get_events": {
            const device = getStringArg(args, "device");
            return (await webUsbAdb.shellText(device, "getevent -l -c 40")) as T;
        }

        // ---- Inspector & Screenshots ----
        case "get_compressed_screenshot": {
            const deviceId = getStringArg(args, "deviceId", "device_id", "device");
            return (await captureCompressedScreenshot(deviceId, getNumArg(args, 800, "maxWidth"), getNumArg(args, 800, "maxHeight"))) as T;
        }

        case "get_screenshot": {
            const deviceId = getStringArg(args, "deviceId", "device_id", "device");
            return (await webUsbAdb.captureScreenshotBase64(deviceId)) as T;
        }

        case "save_screenshot": {
            const device = getStringArg(args, "device");
            const bytes = await webUsbAdb.captureScreenshotBytes(device);
            const filename = fileNameOf(getStringArg(args, "path") || `screenshot_${device}_${Date.now()}.png`);
            downloadBlob(new Blob([bytes as BlobPart], { type: "image/png" }), filename);
            return filename as T;
        }

        case "get_xml_dump": {
            const deviceId = getStringArg(args, "deviceId", "device_id", "device");
            const dumpPaths = ["/sdcard/ui_diag.xml", "/data/local/tmp/ui_diag.xml"];
            for (let attempt = 0; attempt < 3; attempt++) {
                const target = dumpPaths[attempt % dumpPaths.length];
                const raw = await webUsbAdb.shellText(
                    deviceId,
                    `uiautomator dump ${target} >/dev/null 2>&1 && cat ${target} && rm -f ${target}`
                );
                const startIdx = raw.indexOf("<");
                const xml = startIdx >= 0 ? raw.slice(startIdx) : raw;
                if (xml.includes("hierarchy")) {
                    return xml as T;
                }
                await new Promise((r) => setTimeout(r, 800));
            }
            throw new Error("Failed to dump UI hierarchy via WebUSB ADB.");
        }

        case "get_device_screen_size": {
            const deviceId = getStringArg(args, "deviceId", "device_id", "device");
            const out = await webUsbAdb.shellText(deviceId, "wm size");
            const match = out.match(/Override size:\s*(\d+)x(\d+)/) || out.match(/Physical size:\s*(\d+)x(\d+)/);
            if (match) {
                return [parseInt(match[1], 10), parseInt(match[2], 10)] as T;
            }
            return [1080, 2400] as T;
        }

        // ---- Hardware Controls ----
        case "adb_hardware_battery_set": {
            const device = getStringArg(args, "device");
            const level = getNumArg(args, 50, "level");
            await webUsbAdb.shellChecked(device, `dumpsys battery set level ${level}`);
            return undefined as T;
        }
        case "adb_hardware_battery_reset": {
            await webUsbAdb.shellChecked(getStringArg(args, "device"), "dumpsys battery reset");
            return undefined as T;
        }
        case "adb_hardware_battery_unplug": {
            await webUsbAdb.shellChecked(getStringArg(args, "device"), "dumpsys battery unplug");
            return undefined as T;
        }
        case "adb_hardware_network_wifi": {
            const action = requireBoolArg(args, "enable") ? "enable" : "disable";
            await webUsbAdb.shellChecked(getStringArg(args, "device"), `svc wifi ${action}`);
            return undefined as T;
        }
        case "adb_hardware_network_data": {
            const action = requireBoolArg(args, "enable") ? "enable" : "disable";
            await webUsbAdb.shellChecked(getStringArg(args, "device"), `svc data ${action}`);
            return undefined as T;
        }
        case "adb_hardware_airplane_mode": {
            const device = getStringArg(args, "device");
            const enable = requireBoolArg(args, "enable");
            await webUsbAdb.shellChecked(
                device,
                `settings put global airplane_mode_on ${enable ? 1 : 0} && am broadcast -a android.intent.action.AIRPLANE_MODE --ez state ${enable}`
            );
            return undefined as T;
        }
        case "adb_hardware_send_broadcast": {
            const device = getStringArg(args, "device");
            const action = getStringArg(args, "action");
            const extras = Array.isArray(args?.extras) ? (args.extras as string[]).map(shellEscape).join(" ") : "";
            await webUsbAdb.shellChecked(device, `am broadcast -a ${shellEscape(action)} ${extras}`.trim(), PM_FAILURE);
            return undefined as T;
        }
        case "adb_hardware_dnd": {
            const device = getStringArg(args, "device");
            const enable = requireBoolArg(args, "enable");
            await webUsbAdb.shellChecked(
                device,
                `cmd notification set_dnd ${enable ? "on" : "off"} && settings put global zen_mode ${enable ? 2 : 0}`
            );
            return undefined as T;
        }
        case "adb_hardware_dark_mode": {
            const device = getStringArg(args, "device");
            const enable = requireBoolArg(args, "enable");
            await webUsbAdb.shellChecked(device, `cmd uimode night ${enable ? "yes" : "no"}`);
            return undefined as T;
        }
        case "adb_hardware_screen_rotation": {
            const device = getStringArg(args, "device");
            const autoRotate = requireBoolArg(args, "autoRotate");
            const rotation = getNumArg(args, 0, "rotation");
            const cmdStr = autoRotate
                ? "settings put system accelerometer_rotation 1"
                : `settings put system accelerometer_rotation 0 && settings put system user_rotation ${rotation}`;
            await webUsbAdb.shellChecked(device, cmdStr);
            return undefined as T;
        }
        case "adb_hardware_keep_awake": {
            const enable = requireBoolArg(args, "enable");
            await webUsbAdb.shellChecked(getStringArg(args, "device"), `svc power stayon ${enable}`);
            return undefined as T;
        }
        case "adb_hardware_volume_mute": {
            const mute = requireBoolArg(args, "mute");
            await webUsbAdb.shellChecked(
                getStringArg(args, "device"),
                `media volume --stream 3 --set ${mute ? 0 : 10}`
            );
            return undefined as T;
        }
        case "adb_hardware_deep_link": {
            const device = getStringArg(args, "device");
            const uri = getStringArg(args, "uri");
            const pkg = getStringArg(args, "package");
            const pkgArg = pkg ? ` ${shellEscape(pkg)}` : "";
            await webUsbAdb.shellChecked(
                device,
                `am start -W -a android.intent.action.VIEW -d ${shellEscape(uri)}${pkgArg}`, PM_FAILURE);
            return undefined as T;
        }
        case "adb_hardware_permission": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            const permission = getStringArg(args, "permission");
            const action = requireBoolArg(args, "grant") ? "grant" : "revoke";
            await webUsbAdb.shellChecked(device, `pm ${action} ${shellEscape(pkg)} ${shellEscape(permission)}`, PM_FAILURE);
            return undefined as T;
        }
        case "adb_hardware_locale": {
            const device = getStringArg(args, "device");
            const locale = getStringArg(args, "locale");
            await webUsbAdb.shellChecked(device, `setprop persist.sys.locale ${shellEscape(locale)}`);
            return undefined as T;
        }

        // ---- Packages / Apps ----
        case "get_installed_packages": {
            const device = getStringArg(args, "device");
            // 1. Try Companion Hybrid Bridge over WebUSB TCP socket first (<20ms + icons & labels)
            try {
                const rawJson = await companionRequestTextWeb(device, "GET", "/apps", undefined, 8000);
                const parsed = JSON.parse(rawJson) as {
                    status?: string;
                    apps?: Array<{
                        name?: string;
                        label?: string | null;
                        path?: string;
                        version?: string;
                        is_system?: boolean;
                        is_disabled?: boolean;
                        icon?: string | null;
                    }>;
                };
                if (parsed.status === "ok" && Array.isArray(parsed.apps) && parsed.apps.length > 0) {
                    const companionApps = parsed.apps
                        .filter((a) => Boolean(a.name))
                        .map((a) => ({
                            name: a.name || "",
                            label: a.label ?? null,
                            path: a.path || "",
                            version: a.version || "",
                            is_system: Boolean(a.is_system),
                            is_disabled: Boolean(a.is_disabled),
                            icon: a.icon ?? null,
                        }))
                        .sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name));
                    return companionApps as T;
                }
            } catch {
                // Fallback to standard ADB pm list packages
            }

            const raw = await webUsbAdb.shellText(
                device,
                "pm list packages -f; echo '---SEP---'; pm list packages -d"
            );
            const [allRaw = "", disabledRaw = ""] = raw.split("---SEP---");
            const disabledSet = new Set(
                disabledRaw
                    .split(/\r?\n/)
                    .map((l) => l.trim())
                    .filter((l) => l.startsWith("package:"))
                    .map((l) => l.slice("package:".length).trim())
            );

            const packages = allRaw
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter((l) => l.startsWith("package:"))
                .map((l) => {
                    const record = l.slice("package:".length);
                    const lastEq = record.lastIndexOf("=");
                    if (lastEq === -1) return null;
                    const path = record.slice(0, lastEq).trim();
                    const name = record.slice(lastEq + 1).trim();
                    const isSystem =
                        path.startsWith("/system") ||
                        path.startsWith("/product") ||
                        path.startsWith("/vendor") ||
                        path.startsWith("/apex");
                    return {
                        name,
                        label: null,
                        path,
                        version: "",
                        is_system: isSystem,
                        is_disabled: disabledSet.has(name),
                        icon: null,
                    };
                })
                .filter((item): item is NonNullable<typeof item> => item !== null)
                .sort((a, b) => a.name.localeCompare(b.name));

            return packages as T;
        }

        case "get_app_icon":
            return null as T;

        case "uninstall_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (await webUsbAdb.shellChecked(device, `pm uninstall ${shellEscape(pkg)}`, PM_FAILURE)) as T;
        }
        case "enable_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (await webUsbAdb.shellChecked(device, `pm enable ${shellEscape(pkg)}`, PM_FAILURE)) as T;
        }
        case "disable_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (await webUsbAdb.shellChecked(device, `pm disable-user --user 0 ${shellEscape(pkg)}`, PM_FAILURE)) as T;
        }
        case "clear_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (await webUsbAdb.shellChecked(device, `pm clear ${shellEscape(pkg)}`, PM_FAILURE)) as T;
        }
        case "launch_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (
                await webUsbAdb.shellChecked(
                    device,
                    `monkey -p ${shellEscape(pkg)} -c android.intent.category.LAUNCHER 1`, PM_FAILURE)
            ) as T;
        }
        case "force_stop_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (await webUsbAdb.shellChecked(device, `am force-stop ${shellEscape(pkg)}`, PM_FAILURE)) as T;
        }
        case "get_focused_package": {
            const device = getStringArg(args, "device");
            const raw = await webUsbAdb.shellText(
                device,
                "dumpsys window displays 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2"
            );
            const match = raw.match(/([a-zA-Z0-9_.]+)\/[a-zA-Z0-9_.$-]+/);
            return (match ? match[1] : "") as T;
        }
        case "set_stay_on": {
            const device = getStringArg(args, "device");
            const enable = requireBoolArg(args, "enabled");
            await webUsbAdb.shellChecked(device, `svc power stayon ${enable}`);
            return undefined as T;
        }
        case "get_app_version": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            const raw = await webUsbAdb.shellText(
                device,
                `dumpsys package ${shellEscape(pkg)} 2>/dev/null | grep versionName | head -n 1`
            );
            const match = raw.match(/versionName=([^\s]+)/);
            if (!match) throw new Error(`Version not found for package ${pkg}.`);
            return match[1] as T;
        }

        case "install_package": {
            const flag = (...keys: string[]) => keys.some((key) => args?.[key] === true);
            const output = await webUsbAdb.installApkFile(getStringArg(args, "device"), getWebFile(getStringArg(args, "path")), {
                reinstall: args?.reinstall !== false,
                downgrade: flag("downgrade"),
                grantPermissions: flag("grantPermissions", "grant_permissions"),
                allowTest: flag("allowTest", "allow_test"),
                installSdcard: flag("installSdcard", "install_sdcard"),
            });
            return output as T;
        }

        case "pull_apk": {
            const device = getStringArg(args, "device");
            const remotePath = getStringArg(args, "path");
            const destination = getStringArg(args, "destination") || "app.apk";
            const filename = destination.split(/[\\/]/).pop() || "app.apk";
            const bytes = await webUsbAdb.pullFileBytes(device, remotePath);
            downloadBlob(new Blob([bytes as BlobPart], { type: "application/vnd.android.package-archive" }), filename);
            return filename as T;
        }

        // ---- Screen Recording & In-Browser Mirroring ----
        case "open_scrcpy": {
            const device = getStringArg(args, "device");
            if (!device) {
                throw new Error("A connected WebUSB device is required to open Web Mirror.");
            }
            emitWebEvent("open-web-mirror", { device });
            return undefined as T;
        }

        case "start_screen_recording": {
            const device = getStringArg(args, "device");
            const prev = screenRecordingStreams.get(device);
            if (prev) {
                await prev.stop();
                screenRecordingStreams.delete(device);
            }
            const output: string[] = [];
            const handle = await webUsbAdb.spawnLineStream(device, `screenrecord ${REMOTE_RECORDING} 2>&1`, (line) => output.push(line));
            const exitedEarly = await Promise.race([handle.exited.then(() => true), wait(1_000).then(() => false)]);
            if (exitedEarly) {
                throw new Error(output.join(" ").trim() || "The device could not start the screen recording.");
            }
            // Kept after the device's own time limit ends the recording, so it can still be saved
            screenRecordingStreams.set(device, handle);
            return "Recording started via WebUSB" as T;
        }

        case "stop_screen_recording": {
            const device = getStringArg(args, "device");
            const filename = fileNameOf(getStringArg(args, "localPath", "local_path") || `recording_${device}_${Date.now()}.mp4`);

            // SIGINT lets screenrecord finish the MP4; the file is complete once the process exits
            await webUsbAdb.shellText(device, "pkill -2 screenrecord || killall -2 screenrecord");
            const handle = screenRecordingStreams.get(device);
            await Promise.race([handle ? handle.exited : wait(2_000), wait(10_000)]);
            await handle?.stop();
            screenRecordingStreams.delete(device);

            const bytes = await webUsbAdb.pullFileBytes(device, REMOTE_RECORDING);
            if (bytes.byteLength < 100) {
                throw new Error("Failed to pull video: recorded MP4 file is empty.");
            }
            downloadBlob(new Blob([bytes as BlobPart], { type: "video/mp4" }), filename);
            // Only after the video is safe in the browser
            await webUsbAdb.shellText(device, `rm -f ${REMOTE_RECORDING}`).catch(() => undefined);
            return filename as T;
        }

        // ---- Logcat Streaming ----
        case "start_logcat": {
            await startWebLogcat({
                device: getStringArg(args, "device"),
                sessionId: getStringArg(args, "sessionId", "session_id") || "default",
                packageName: getStringArg(args, "filter") || undefined,
                level: getStringArg(args, "level") || undefined,
                extraTags: getStringArg(args, "extraTags") || undefined,
            });
            return "Logcat started" as T;
        }

        case "stop_logcat": {
            await stopWebLogcat(getStringArg(args, "device"), getStringArg(args, "sessionId", "session_id") || "default");
            return "Logcat stopped" as T;
        }

        case "is_logcat_active":
            return isWebLogcatActive(getStringArg(args, "device"), getStringArg(args, "sessionId", "session_id") || "default") as T;

        case "fetch_logcat_buffer": {
            const sessionId = getStringArg(args, "sessionId", "session_id") || "default";
            return readWebLogcatBuffer(getStringArg(args, "device"), sessionId, getNumArg(args, 0, "offset")) as T;
        }

        case "get_logcat_details": {
            const sessionId = getStringArg(args, "sessionId", "session_id") || "default";
            return { is_active: isWebLogcatActive(getStringArg(args, "device"), sessionId), output_file: null } as T;
        }

        case "check_ui_change": {
            const device = getStringArg(args, "device");
            const lastFocus = getStringArg(args, "lastFocus", "last_focus");
            const focusRaw = await webUsbAdb.shellText(device, "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' | head -n 1");
            const focus = focusRaw.trim();
            if (lastFocus && lastFocus !== focus) return [true, focus] as T;
            const recentLog = await webUsbAdb.shellText(device, "logcat -d -t 50");
            return [UI_CHANGE_MARKERS.some((marker) => recentLog.includes(marker)), focus] as T;
        }

        // ---- Dmesg Streaming ----
        case "start_dmesg": {
            await startWebDmesg(getStringArg(args, "device"));
            return "Dmesg started" as T;
        }

        case "stop_dmesg": {
            await stopWebDmesg(getStringArg(args, "device"));
            return "Dmesg stopped" as T;
        }

        case "is_dmesg_active":
            return isWebDmesgActive(getStringArg(args, "device")) as T;

        case "fetch_dmesg_buffer":
            return readWebDmesgBuffer(getStringArg(args, "device"), getNumArg(args, 0, "offset")) as T;

        case "get_dmesg_details":
            return { is_active: isWebDmesgActive(getStringArg(args, "device")), output_file: null } as T;

        // ---- Performance & Battery ----
        case "get_device_stats": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package") || undefined;
            return (await queryDeviceStats(device, pkg)) as T;
        }

        case "start_performance_stream": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package") || undefined;
            startPoll(`perf_${device}`, device, getNumArg(args, 3000, "intervalMs", "interval_ms"), async () => {
                emitWebEvent("device-performance", { device, stats: await queryDeviceStats(device, pkg) });
            });
            return undefined as T;
        }

        case "stop_performance_stream": {
            stopPoll(`perf_${getStringArg(args, "device")}`);
            return undefined as T;
        }

        case "start_process_monitor_stream": {
            const device = getStringArg(args, "device");
            startPoll(`proc_${device}`, device, getNumArg(args, 3000, "intervalMs", "interval_ms"), async () => {
                emitWebEvent("process_monitor_update", { device, processes: await queryProcesses(device) });
            });
            return undefined as T;
        }

        case "stop_process_monitor_stream": {
            stopPoll(`proc_${getStringArg(args, "device")}`);
            return undefined as T;
        }

        case "enable_keep_awake":
        case "disable_keep_awake":
        case "toggle_wakelock": {
            await setBrowserAwake(cmd === "toggle_wakelock" ? requireBoolArg(args, "enabled") : cmd === "enable_keep_awake");
            return undefined as T;
        }

        case "reset_battery_stats": {
            await webUsbAdb.shellChecked(getStringArg(args, "device"), "dumpsys batterystats --reset");
            return undefined as T;
        }

        case "get_battery_audit":
            return (await queryBatteryAudit(getStringArg(args, "device"))) as T;

        // ---- Browser-Local Settings, VFS, & Reports Persistence ----
        case "get_portable_settings":
            return localStorage.getItem(WEB_SETTINGS_KEY) as T;

        case "save_portable_settings": {
            const content = getStringArg(args, "content");
            localStorage.setItem(WEB_SETTINGS_KEY, content);
            return true as T;
        }

        case "encrypt_secret":
            return getStringArg(args, "plainText", "plain_text") as T;

        case "decrypt_secret":
            return getStringArg(args, "encryptedText", "encrypted_text") as T;

        case "fs_exists": {
            const path = getStringArg(args, "path");
            return ((await readWebFile(path)) !== null || (await listWebFilePaths(path)).length > 0) as T;
        }

        case "fs_mkdir":
            return undefined as T;

        case "read_file":
        case "fs_read_text_file": {
            const path = getStringArg(args, "path");
            if (isWebFilePath(path)) return (await getWebFile(path).text()) as T;
            const file = await readWebFile(path);
            if (!file) throw new Error(`File not found in browser storage: ${path}`);
            return file.content as T;
        }

        case "fs_remove_file": {
            await removeWebFile(getStringArg(args, "path"));
            return undefined as T;
        }

        case "fs_read_dir_names": {
            const dir = getStringArg(args, "path").replace(/\/+$/, "");
            const names = (await listWebFilePaths(dir)).map((path) => path.slice(dir.length + 1).split("/")[0]);
            return Array.from(new Set(names)) as T;
        }

        case "save_file":
        case "fs_write_text_file": {
            const path = getStringArg(args, "path") || `export_${Date.now()}.txt`;
            const content = getStringArg(args, "content");
            if (path.startsWith("web-maps/")) {
                await writeWebFile(path, content);
                return undefined as T;
            }
            downloadBlob(new Blob([content], { type: "text/plain;charset=utf-8" }), path);
            return fileNameOf(path) as T;
        }

        case "list_app_reports": {
            const reports = await readWebFolder(REPORTS_FOLDER);
            return reports
                .map(({ path, content, modified }) => ({
                    name: fileNameOf(path),
                    path,
                    size_bytes: new Blob([content]).size,
                    modified_timestamp: modified,
                    title: readMeta(content, /<title>([^<]*)<\/title>/i),
                    result: readMeta(content, /<meta name="report-result" content="([^"]*)"/i),
                    analyst: readMeta(content, /<meta name="report-analyst" content="([^"]*)"/i),
                    comments: readMeta(content, /<meta name="report-comments" content="([^"]*)"/i),
                }))
                .sort((a, b) => b.modified_timestamp - a.modified_timestamp) as T;
        }

        case "save_app_report": {
            const filename = getStringArg(args, "filename") || `report_${Date.now()}.html`;
            const path = `${REPORTS_FOLDER}/${filename.replace(/[^\p{L}\p{N}_.-]/gu, "_")}`;
            await writeWebFile(path, getStringArg(args, "content"));
            return path as T;
        }

        case "delete_app_report": {
            await removeWebFile(getStringArg(args, "path"));
            return undefined as T;
        }

        case "open_path": {
            const path = getStringArg(args, "path");
            const file = await readWebFile(path);
            if (!file) throw desktopOnlyError(cmd);
            // Downloaded rather than opened: a tab with this address would run the report as part of the app
            downloadBlob(new Blob([file.content], { type: "text/html;charset=utf-8" }), path);
            return undefined as T;
        }

        case "get_appium_status":
            return { running: false } as T;

        case "get_test_history":
        case "list_directory":
        case "list_directory_recursive":
            return [] as T;

        // ---- Android Companion over Direct WebUSB ADB TCP Socket (tcp:9876) ----
        case "check_companion_installed": {
            const device = getStringArg(args, "device");
            if (!device || !webUsbAdb.getEntry(device)) return false as T;
            return (await checkCompanionInstalledWeb(device)) as T;
        }
        case "start_companion_forward":
            return COMPANION_REMOTE_PORT as T;
        case "stop_companion_forward":
            return undefined as T;
        case "start_companion_server": {
            const device = getStringArg(args, "device");
            const timeoutSeconds = getNumArg(args, 300, "timeoutSeconds", "timeout_seconds");
            await startCompanionServerWeb(device, timeoutSeconds);
            return undefined as T;
        }
        case "stop_companion_server": {
            await stopCompanionServerWeb(getStringArg(args, "device"));
            return undefined as T;
        }
        case "launch_companion_app": {
            await launchCompanionAppWeb(getStringArg(args, "device"));
            return undefined as T;
        }
        case "enable_companion_accessibility": {
            await enableCompanionAccessibilityWeb(getStringArg(args, "device"));
            return undefined as T;
        }
        case "grant_companion_permissions": {
            await grantCompanionPermissionsWeb(getStringArg(args, "device"));
            return undefined as T;
        }
        case "companion_http_request": {
            const device = getStringArg(args, "device");
            const method = getStringArg(args, "method") || "GET";
            const endpoint = getStringArg(args, "endpoint");
            const body = typeof args?.body === "string" ? args.body : undefined;
            const timeoutMs = getNumArg(args, 10_000, "timeoutMs", "timeout_ms");
            const response = await companionRequestBytesWeb(device, method, endpoint, body, timeoutMs);
            return { status: response.status, body: new TextDecoder().decode(response.bodyBytes) } as T;
        }
        case "get_companion_frame_delta": {
            const device = getStringArg(args, "device");
            const delta = await companionRequestTextWeb(device, "GET", "/frame-delta", undefined, 1500)
                .then((raw) => JSON.parse(raw) as Record<string, unknown>)
                .catch(() => null);
            return {
                tti_ms: delta?.tti_ms ?? 0,
                last_touch_timestamp: delta?.last_touch_timestamp ?? 0,
                last_redraw_timestamp: delta?.last_redraw_timestamp ?? 0,
                package_name: delta?.package_name ?? "",
                source: delta ? (delta.source ?? "companion_hardware") : "desktop_clock",
            } as T;
        }
        case "fetch_companion_info": {
            const device = getStringArg(args, "device");
            return (await companionRequestTextWeb(device, "GET", "/device-info", undefined, 5000)) as T;
        }
        case "fetch_companion_ui_tree": {
            const device = getStringArg(args, "device");
            return (await companionRequestTextWeb(device, "GET", "/ui-tree", undefined, 4000)) as T;
        }
        case "fetch_companion_events": {
            const device = getStringArg(args, "device");
            return (await companionRequestTextWeb(device, "GET", "/events/recent", undefined, 5000)) as T;
        }
        case "fetch_companion_pending_snippet": {
            const device = getStringArg(args, "device");
            try {
                const raw = await companionRequestTextWeb(device, "GET", "/inspector/pending-snippet", undefined, 2500);
                const parsed = JSON.parse(raw) as { status?: string; snippet?: string | null };
                return (parsed?.snippet ?? null) as T;
            } catch {
                return null as T;
            }
        }
        case "fetch_companion_screenshot": {
            return (await fetchCompanionScreenshotWeb(getStringArg(args, "device"), false)) as T;
        }
        case "fetch_companion_fast_screenshot": {
            return (await fetchCompanionScreenshotWeb(getStringArg(args, "device"), true)) as T;
        }
        case "run_companion_standalone_checkup": {
            const device = getStringArg(args, "device");
            return (await companionRequestTextWeb(device, "GET", "/checkup/run", undefined, 60_000)) as T;
        }
        case "generate_companion_pdf_report": {
            const device = getStringArg(args, "device");
            return (await companionRequestTextWeb(device, "GET", "/checkup/pdf", undefined, 60_000)) as T;
        }
        case "trigger_companion_action": {
            const device = getStringArg(args, "device");
            const endpoint = getStringArg(args, "endpoint");
            const method = getStringArg(args, "method") || "POST";
            const payload = typeof args?.payload === "string" ? args.payload : undefined;
            return (await companionRequestTextWeb(device, method, endpoint, payload, 15_000)) as T;
        }
        case "perform_companion_node_action": {
            const device = getStringArg(args, "device");
            const payload = JSON.stringify({
                resourceId: args?.resourceId ?? args?.resource_id ?? null,
                text: args?.text ?? null,
                contentDescription: args?.contentDescription ?? args?.content_description ?? null,
                action: getStringArg(args, "action"),
                value: args?.value ?? null,
            });
            return (await companionRequestTextWeb(device, "POST", "/action/node-perform", payload, 5000)) as T;
        }
        case "fetch_companion_artifacts": {
            const device = getStringArg(args, "device");
            return (await companionRequestTextWeb(device, "GET", "/sync/artifacts", undefined, 15_000)) as T;
        }
        case "fetch_companion_fleet_peers": {
            const device = getStringArg(args, "device");
            return (await companionRequestTextWeb(device, "GET", "/fleet/peers", undefined, 5000)) as T;
        }
        case "push_companion_payload": {
            const device = getStringArg(args, "device");
            const payload = getStringArg(args, "payload");
            return (await companionRequestTextWeb(device, "POST", "/sync/push", payload, 15_000)) as T;
        }
        case "get_host_metadata": {
            return {
                hostname: typeof location !== "undefined" ? location.hostname || "Web Browser" : "Web Browser",
                os_name: typeof navigator !== "undefined" ? navigator.platform || "Web" : "Web",
            } as T;
        }

        default: {
            if (DESKTOP_ONLY_COMMANDS.has(cmd)) {
                throw desktopOnlyError(cmd);
            }
            throw new Error(`Command "${cmd}" is not available in Web Mode.`);
        }
    }
}
