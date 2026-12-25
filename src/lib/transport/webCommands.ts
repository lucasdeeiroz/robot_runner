import type { Device } from "@/lib/types";
import { emitWebEvent } from "./eventBus";
import { webUsbAdb, type WebUsbStreamHandle } from "./webUsbAdb";
import {
    COMPANION_REMOTE_PORT,
    checkCompanionInstalledWeb,
    companionRequestTextWeb,
    enableCompanionAccessibilityWeb,
    fetchCompanionScreenshotWeb,
    grantCompanionPermissionsWeb,
    launchCompanionAppWeb,
    startCompanionServerWeb,
    stopCompanionServerWeb,
} from "./webCompanion";

interface LogcatSession {
    device: string;
    sessionId: string;
    buffer: string[];
    stream: WebUsbStreamHandle;
    tagFilter?: string;
    packageFilter?: string;
}

interface DmesgSession {
    device: string;
    buffer: string[];
    stream: WebUsbStreamHandle;
}

const logcatSessions = new Map<string, LogcatSession>();
const dmesgSessions = new Map<string, DmesgSession>();
const activeShellCommands = new Map<string, WebUsbStreamHandle>();
const screenRecordingStreams = new Map<string, WebUsbStreamHandle>();
const performanceIntervals = new Map<string, ReturnType<typeof setInterval>>();

const WEB_SETTINGS_KEY = "robot_runner_web_settings_v1";
const WEB_REPORTS_KEY = "robot_runner_web_reports_v1";
const WEB_VFS_PREFIX = "robot_runner_web_vfs:";

function shellEscape(arg: string): string {
    if (/^[a-zA-Z0-9._/:=@+-]+$/.test(arg)) return arg;
    return `'${arg.replace(/'/g, "'\\''")}'`;
}

function parseBatteryInfo(raw: string): {
    level: number;
    temp: number;
    status: string;
    powerSource: string;
    isCharging: boolean;
} {
    let level = 0;
    let scale = 100;
    let temp = 0;
    let statusCode = 1;
    let ac = false;
    let usb = false;
    let wireless = false;

    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        const colonIdx = trimmed.indexOf(":");
        if (colonIdx === -1) continue;
        const key = trimmed.slice(0, colonIdx).trim().toLowerCase();
        const val = trimmed.slice(colonIdx + 1).trim();

        if (key === "level") level = parseInt(val, 10) || 0;
        else if (key === "scale") scale = parseInt(val, 10) || 100;
        else if (key === "temperature") temp = (parseInt(val, 10) || 0) / 10;
        else if (key === "status") statusCode = parseInt(val, 10) || 1;
        else if (key === "ac powered") ac = val === "true";
        else if (key === "usb powered") usb = val === "true";
        else if (key === "wireless powered") wireless = val === "true";
    }

    const normalizedLevel = scale > 0 ? Math.round((level / scale) * 100) : level;
    const statusMap: Record<number, string> = {
        2: "Charging",
        3: "Discharging",
        4: "Not charging",
        5: "Full",
    };
    const powerSource = ac ? "AC" : usb ? "USB" : wireless ? "Wireless" : "Battery";
    const isCharging = statusCode === 2 || statusCode === 5 || ac || usb || wireless;

    return {
        level: Math.max(0, Math.min(100, normalizedLevel)),
        temp,
        status: statusMap[statusCode] || "Unknown",
        powerSource,
        isCharging,
    };
}

function parseMemInfo(raw: string): { total: number; used: number } {
    let total = 0;
    let available = 0;
    let free = 0;

    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith("MemTotal:")) {
            total = parseInt(trimmed.replace(/\D+/g, ""), 10) || 0;
        } else if (trimmed.startsWith("MemAvailable:")) {
            available = parseInt(trimmed.replace(/\D+/g, ""), 10) || 0;
        } else if (trimmed.startsWith("MemFree:")) {
            free = parseInt(trimmed.replace(/\D+/g, ""), 10) || 0;
        }
    }

    const avail = available > 0 ? available : free;
    const used = total > avail ? total - avail : 0;
    return { total, used };
}

function parseStorageDf(raw: string): { total: number; used: number } {
    const lines = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    for (let i = 1; i < lines.length; i++) {
        const parts = lines[i].split(/\s+/);
        if (parts.length >= 3) {
            const total = parseInt(parts[1], 10);
            const used = parseInt(parts[2], 10);
            if (!Number.isNaN(total) && !Number.isNaN(used)) {
                return { total, used };
            }
        }
    }
    return { total: 0, used: 0 };
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
    if (typeof document === "undefined") return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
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

async function queryDeviceStats(serial: string, targetPackage?: string) {
    const script =
        "dumpsys battery; echo '---SEP---'; cat /proc/meminfo 2>/dev/null; echo '---SEP---'; top -b -n 1 2>/dev/null | head -n 12; echo '---SEP---'; dumpsys window displays 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2";
    const stdout = await webUsbAdb.shellText(serial, script);
    const parts = stdout.split("---SEP---");

    const battery = parseBatteryInfo(parts[0] || "");
    const mem = parseMemInfo(parts[1] || "");
    const topRaw = parts[2] || "";

    let cpuUsage = 0;
    const idleMatch = topRaw.match(/(\d+(?:\.\d+)?)%\s*idle/i);
    if (idleMatch) {
        cpuUsage = Math.max(0, Math.min(100, 100 - parseFloat(idleMatch[1])));
    } else {
        const userMatch = topRaw.match(/(\d+(?:\.\d+)?)%\s*user/i);
        const sysMatch = topRaw.match(/(\d+(?:\.\d+)?)%\s*sys/i);
        if (userMatch || sysMatch) {
            cpuUsage = Math.min(
                100,
                (userMatch ? parseFloat(userMatch[1]) : 0) + (sysMatch ? parseFloat(sysMatch[1]) : 0)
            );
        }
    }

    const focusRaw = (parts[3] || "").trim();
    const focusMatch = focusRaw.match(/([a-zA-Z0-9_.]+\/[a-zA-Z0-9_.$-]+)/);
    const foregroundActivity = focusMatch ? focusMatch[1] : undefined;

    let appStats: { cpu_usage: number; ram_used: number; fps: number } | undefined;
    if (targetPackage) {
        const memRaw = await webUsbAdb
            .shellText(serial, `dumpsys meminfo ${shellEscape(targetPackage)} 2>/dev/null | grep -E "TOTAL\\s+" | head -n 1`)
            .catch(() => "");
        const pssMatch = memRaw.match(/TOTAL\s+(\d+)/);
        appStats = {
            cpu_usage: 0,
            ram_used: pssMatch ? parseInt(pssMatch[1], 10) : 0,
            fps: 0,
        };
    }

    return {
        cpu_usage: Number(cpuUsage.toFixed(1)),
        ram_used: mem.used,
        ram_total: mem.total,
        battery_level: battery.level,
        temperature: battery.temp,
        battery_status: battery.status,
        battery_power_source: battery.powerSource,
        app_stats: appStats ?? null,
        foreground_activity: foregroundActivity ?? null,
        screen_state: "ON",
        telemetry_source: "WebUSB ADB",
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

function getBoolArg(args: Record<string, unknown> | undefined, ...keys: string[]): boolean {
    if (!args) return false;
    for (const key of keys) {
        const value = args[key];
        if (typeof value === "boolean") return value;
    }
    return false;
}

function getNumArg(args: Record<string, unknown> | undefined, fallback: number, ...keys: string[]): number {
    if (!args) return fallback;
    for (const key of keys) {
        const value = args[key];
        if (typeof value === "number" && !Number.isNaN(value)) return value;
        if (typeof value === "string" && value.trim() !== "") {
            const parsed = Number(value);
            if (!Number.isNaN(parsed)) return parsed;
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
]);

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
            if (target) await webUsbAdb.disconnectDevice(target);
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
                return (await webUsbAdb.shellText(device, shellCmd)).trim() as T;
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
            return (await webUsbAdb.shellText(device, rawArgs.map(shellEscape).join(" "))).trim() as T;
        }

        case "start_adb_command": {
            const id = getStringArg(args, "id");
            const device = getStringArg(args, "device");
            const rawCommand = getStringArg(args, "command").trim();
            const shellCmd = rawCommand.startsWith("shell ")
                ? rawCommand.slice("shell ".length)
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
            await webUsbAdb.shellText(device, `input tap ${x} ${y}`);
            return undefined as T;
        }

        case "adb_input_swipe": {
            const device = getStringArg(args, "device");
            const x1 = getNumArg(args, 0, "x1");
            const y1 = getNumArg(args, 0, "y1");
            const x2 = getNumArg(args, 0, "x2");
            const y2 = getNumArg(args, 0, "y2");
            const ms = getNumArg(args, 300, "ms");
            await webUsbAdb.shellText(device, `input swipe ${x1} ${y1} ${x2} ${y2} ${ms}`);
            return undefined as T;
        }

        case "adb_input_keyevent": {
            const device = getStringArg(args, "device");
            const keycode = getStringArg(args, "keycode");
            await webUsbAdb.shellText(device, `input keyevent ${shellEscape(keycode)}`);
            return undefined as T;
        }

        case "adb_input_text": {
            const device = getStringArg(args, "device");
            const text = getStringArg(args, "text");
            await webUsbAdb.shellText(device, `input text ${shellEscape(text)}`);
            return undefined as T;
        }

        case "adb_settings_put": {
            const device = getStringArg(args, "device");
            const namespace = getStringArg(args, "namespace");
            const key = getStringArg(args, "key");
            const value = getStringArg(args, "value");
            await webUsbAdb.shellText(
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
                await webUsbAdb.shellText(device, `settings get ${shellEscape(namespace)} ${shellEscape(key)}`)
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
        case "get_screenshot":
        case "get_compressed_screenshot": {
            const deviceId = getStringArg(args, "deviceId", "device_id", "device");
            return (await webUsbAdb.captureScreenshotBase64(deviceId)) as T;
        }

        case "save_screenshot": {
            const device = getStringArg(args, "device");
            const b64 = await webUsbAdb.captureScreenshotBase64(device);
            const binary = atob(b64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            const filename = `screenshot_${device}_${Date.now()}.png`;
            triggerBrowserDownload(new Blob([bytes], { type: "image/png" }), filename);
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
            await webUsbAdb.shellText(device, `dumpsys battery set level ${level}`);
            return undefined as T;
        }
        case "adb_hardware_battery_reset": {
            await webUsbAdb.shellText(getStringArg(args, "device"), "dumpsys battery reset");
            return undefined as T;
        }
        case "adb_hardware_battery_unplug": {
            await webUsbAdb.shellText(getStringArg(args, "device"), "dumpsys battery unplug");
            return undefined as T;
        }
        case "adb_hardware_network_wifi": {
            const action = getBoolArg(args, "enable") ? "enable" : "disable";
            await webUsbAdb.shellText(getStringArg(args, "device"), `svc wifi ${action}`);
            return undefined as T;
        }
        case "adb_hardware_network_data": {
            const action = getBoolArg(args, "enable") ? "enable" : "disable";
            await webUsbAdb.shellText(getStringArg(args, "device"), `svc data ${action}`);
            return undefined as T;
        }
        case "adb_hardware_airplane_mode": {
            const device = getStringArg(args, "device");
            const enable = getBoolArg(args, "enable");
            await webUsbAdb.shellText(
                device,
                `settings put global airplane_mode_on ${enable ? 1 : 0} && am broadcast -a android.intent.action.AIRPLANE_MODE --ez state ${enable}`
            );
            return undefined as T;
        }
        case "adb_hardware_send_broadcast": {
            const device = getStringArg(args, "device");
            const action = getStringArg(args, "action");
            const extras = Array.isArray(args?.extras) ? (args.extras as string[]).map(shellEscape).join(" ") : "";
            await webUsbAdb.shellText(device, `am broadcast -a ${shellEscape(action)} ${extras}`.trim());
            return undefined as T;
        }
        case "adb_hardware_dnd": {
            const device = getStringArg(args, "device");
            const enable = getBoolArg(args, "enable");
            await webUsbAdb.shellText(
                device,
                `cmd notification set_dnd ${enable ? "on" : "off"} && settings put global zen_mode ${enable ? 2 : 0}`
            );
            return undefined as T;
        }
        case "adb_hardware_dark_mode": {
            const device = getStringArg(args, "device");
            const enable = getBoolArg(args, "enable");
            await webUsbAdb.shellText(device, `cmd uimode night ${enable ? "yes" : "no"}`);
            return undefined as T;
        }
        case "adb_hardware_screen_rotation": {
            const device = getStringArg(args, "device");
            const autoRotate = getBoolArg(args, "autoRotate", "auto_rotate");
            const rotation = getNumArg(args, 0, "rotation");
            const cmdStr = autoRotate
                ? "settings put system accelerometer_rotation 1"
                : `settings put system accelerometer_rotation 0 && settings put system user_rotation ${rotation}`;
            await webUsbAdb.shellText(device, cmdStr);
            return undefined as T;
        }
        case "adb_hardware_keep_awake": {
            const enable = getBoolArg(args, "enable");
            await webUsbAdb.shellText(getStringArg(args, "device"), `svc power stayon ${enable}`);
            return undefined as T;
        }
        case "adb_hardware_volume_mute": {
            const mute = getBoolArg(args, "mute");
            await webUsbAdb.shellText(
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
            await webUsbAdb.shellText(
                device,
                `am start -W -a android.intent.action.VIEW -d ${shellEscape(uri)}${pkgArg}`
            );
            return undefined as T;
        }
        case "adb_hardware_permission": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            const permission = getStringArg(args, "permission");
            const action = getBoolArg(args, "grant") ? "grant" : "revoke";
            await webUsbAdb.shellText(device, `pm ${action} ${shellEscape(pkg)} ${shellEscape(permission)}`);
            return undefined as T;
        }
        case "adb_hardware_locale": {
            const device = getStringArg(args, "device");
            const locale = getStringArg(args, "locale");
            await webUsbAdb.shellText(device, `setprop persist.sys.locale ${shellEscape(locale)}`);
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
            return (await webUsbAdb.shellText(device, `pm uninstall ${shellEscape(pkg)}`)) as T;
        }
        case "enable_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (await webUsbAdb.shellText(device, `pm enable ${shellEscape(pkg)}`)) as T;
        }
        case "disable_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (await webUsbAdb.shellText(device, `pm disable-user --user 0 ${shellEscape(pkg)}`)) as T;
        }
        case "clear_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (await webUsbAdb.shellText(device, `pm clear ${shellEscape(pkg)}`)) as T;
        }
        case "launch_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (
                await webUsbAdb.shellText(
                    device,
                    `monkey -p ${shellEscape(pkg)} -c android.intent.category.LAUNCHER 1`
                )
            ) as T;
        }
        case "force_stop_package": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package");
            return (await webUsbAdb.shellText(device, `am force-stop ${shellEscape(pkg)}`)) as T;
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
            const enable = getBoolArg(args, "enable");
            await webUsbAdb.shellText(device, `svc power stayon ${enable}`);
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
            return (match ? match[1] : "Unknown") as T;
        }

        case "pull_apk": {
            const device = getStringArg(args, "device");
            const remotePath = getStringArg(args, "path");
            const destination = getStringArg(args, "destination") || "app.apk";
            const filename = destination.split(/[\\/]/).pop() || "app.apk";
            const bytes = await webUsbAdb.pullFileBytes(device, remotePath);
            const blobBytes = new Uint8Array(bytes.byteLength);
            blobBytes.set(bytes);
            triggerBrowserDownload(
                new Blob([blobBytes], { type: "application/vnd.android.package-archive" }),
                filename
            );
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
            const handle = await webUsbAdb.spawnLineStream(
                device,
                "screenrecord --verbose /sdcard/robot_runner_rec.mp4",
                () => undefined,
                () => {
                    screenRecordingStreams.delete(device);
                }
            );
            screenRecordingStreams.set(device, handle);
            return "Recording started via WebUSB" as T;
        }

        case "stop_screen_recording": {
            const device = getStringArg(args, "device");
            const localPath = getStringArg(args, "localPath", "local_path") || `recording_${device}_${Date.now()}.mp4`;
            const filename = localPath.split(/[\\/]/).pop() || `recording_${device}.mp4`;

            // Send SIGINT so Android's screenrecord finalizes the MP4 moov atom cleanly
            await webUsbAdb.shellText(device, "pkill -2 screenrecord 2>/dev/null || killall -2 screenrecord 2>/dev/null || true");
            const handle = screenRecordingStreams.get(device);
            if (handle) {
                screenRecordingStreams.delete(device);
                await handle.stop().catch(() => undefined);
            }
            await new Promise((r) => setTimeout(r, 900));

            try {
                const bytes = await webUsbAdb.pullFileBytes(device, "/sdcard/robot_runner_rec.mp4");
                if (bytes.byteLength < 100) {
                    throw new Error("Failed to pull video: recorded MP4 file is empty.");
                }
                const blobBytes = new Uint8Array(bytes.byteLength);
                blobBytes.set(bytes);
                triggerBrowserDownload(new Blob([blobBytes], { type: "video/mp4" }), filename);
                return filename as T;
            } finally {
                await webUsbAdb.shellText(device, "rm -f /sdcard/robot_runner_rec.mp4").catch(() => undefined);
            }
        }

        // ---- Logcat Streaming ----
        case "start_logcat": {
            const device = getStringArg(args, "device");
            const sessionId = getStringArg(args, "sessionId", "session_id") || "default";
            const key = `${device}_${sessionId}`;

            const prev = logcatSessions.get(key);
            if (prev) {
                await prev.stream.stop();
                logcatSessions.delete(key);
            }

            const buffer: string[] = [];
            let batch: string[] = [];
            let flushTimer: ReturnType<typeof setTimeout> | null = null;

            const flush = () => {
                if (flushTimer) {
                    clearTimeout(flushTimer);
                    flushTimer = null;
                }
                if (batch.length === 0) return;
                emitWebEvent("logcat-data", {
                    device,
                    session_id: sessionId,
                    lines: batch,
                });
                batch = [];
            };

            const stream = await webUsbAdb.spawnLineStream(
                device,
                "logcat -v threadtime",
                (line) => {
                    buffer.push(line);
                    if (buffer.length > 5000) buffer.splice(0, 500);
                    batch.push(line);
                    if (batch.length >= 50) {
                        flush();
                    } else if (!flushTimer) {
                        flushTimer = setTimeout(flush, 150);
                    }
                },
                () => {
                    flush();
                    logcatSessions.delete(key);
                }
            );

            logcatSessions.set(key, {
                device,
                sessionId,
                buffer,
                stream,
                tagFilter: getStringArg(args, "tagFilter", "tag_filter") || undefined,
                packageFilter: getStringArg(args, "packageFilter", "package_filter") || undefined,
            });
            return "Logcat started via WebUSB" as T;
        }

        case "stop_logcat": {
            const device = getStringArg(args, "device");
            const sessionId = getStringArg(args, "sessionId", "session_id") || "default";
            const key = `${device}_${sessionId}`;
            const session = logcatSessions.get(key);
            if (session) {
                logcatSessions.delete(key);
                await session.stream.stop();
            }
            return "Logcat stopped" as T;
        }

        case "is_logcat_active": {
            const device = getStringArg(args, "device");
            const sessionId = getStringArg(args, "sessionId", "session_id") || "default";
            return logcatSessions.has(`${device}_${sessionId}`) as T;
        }

        case "fetch_logcat_buffer": {
            const device = getStringArg(args, "device");
            const sessionId = getStringArg(args, "sessionId", "session_id") || "default";
            const offset = getNumArg(args, 0, "offset");
            const session = logcatSessions.get(`${device}_${sessionId}`);
            if (!session) return [[], 0] as T;
            const slice = session.buffer.slice(offset);
            return [slice, session.buffer.length] as T;
        }

        case "get_logcat_details": {
            const device = getStringArg(args, "device");
            const sessionId = getStringArg(args, "sessionId", "session_id") || "default";
            const session = logcatSessions.get(`${device}_${sessionId}`);
            return {
                active: Boolean(session),
                tag_filter: session?.tagFilter ?? null,
                package_filter: session?.packageFilter ?? null,
            } as T;
        }

        case "check_ui_change": {
            const device = getStringArg(args, "device");
            const xml = await invokeWebCommand<string>("get_xml_dump", { deviceId: device });
            return { changed: true, hash: String(xml.length) } as T;
        }

        // ---- Dmesg Streaming ----
        case "start_dmesg": {
            const device = getStringArg(args, "device");
            const prev = dmesgSessions.get(device);
            if (prev) {
                await prev.stream.stop();
                dmesgSessions.delete(device);
            }

            const buffer: string[] = [];
            let batch: string[] = [];
            let flushTimer: ReturnType<typeof setTimeout> | null = null;

            const flush = () => {
                if (flushTimer) {
                    clearTimeout(flushTimer);
                    flushTimer = null;
                }
                if (batch.length === 0) return;
                emitWebEvent("dmesg-data", { device, lines: batch });
                batch = [];
            };

            const stream = await webUsbAdb.spawnLineStream(
                device,
                "dmesg -w 2>/dev/null || dmesg",
                (line) => {
                    buffer.push(line);
                    if (buffer.length > 5000) buffer.splice(0, 500);
                    batch.push(line);
                    if (batch.length >= 40) flush();
                    else if (!flushTimer) flushTimer = setTimeout(flush, 200);
                },
                () => {
                    flush();
                    dmesgSessions.delete(device);
                }
            );

            dmesgSessions.set(device, { device, buffer, stream });
            return "Dmesg started via WebUSB" as T;
        }

        case "stop_dmesg": {
            const device = getStringArg(args, "device");
            const session = dmesgSessions.get(device);
            if (session) {
                dmesgSessions.delete(device);
                await session.stream.stop();
            }
            return "Dmesg stopped" as T;
        }

        case "is_dmesg_active":
            return dmesgSessions.has(getStringArg(args, "device")) as T;

        case "fetch_dmesg_buffer": {
            const device = getStringArg(args, "device");
            const offset = getNumArg(args, 0, "offset");
            const session = dmesgSessions.get(device);
            if (!session) return [[], 0] as T;
            return [session.buffer.slice(offset), session.buffer.length] as T;
        }

        case "get_dmesg_details":
            return { active: dmesgSessions.has(getStringArg(args, "device")) } as T;

        // ---- Performance & Battery ----
        case "get_device_stats": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package") || undefined;
            return (await queryDeviceStats(device, pkg)) as T;
        }

        case "start_performance_stream": {
            const device = getStringArg(args, "device");
            const pkg = getStringArg(args, "package") || undefined;
            const prev = performanceIntervals.get(device);
            if (prev) clearInterval(prev);

            const poll = async () => {
                if (!webUsbAdb.getEntry(device)) {
                    const timer = performanceIntervals.get(device);
                    if (timer) clearInterval(timer);
                    performanceIntervals.delete(device);
                    return;
                }
                try {
                    const stats = await queryDeviceStats(device, pkg);
                    emitWebEvent("device-performance", { device, stats });
                } catch (err) {
                    console.warn("[WebUSB Performance] Poll failed:", err);
                }
            };

            void poll();
            performanceIntervals.set(device, setInterval(poll, 3000));
            return undefined as T;
        }

        case "stop_performance_stream": {
            const device = getStringArg(args, "device");
            const prev = performanceIntervals.get(device);
            if (prev) {
                clearInterval(prev);
                performanceIntervals.delete(device);
            }
            return undefined as T;
        }

        case "reset_battery_stats": {
            await webUsbAdb.shellText(getStringArg(args, "device"), "dumpsys batterystats --reset");
            return undefined as T;
        }

        case "get_battery_audit": {
            const device = getStringArg(args, "device");
            const raw = await webUsbAdb.shellText(device, "dumpsys battery");
            const battery = parseBatteryInfo(raw);
            return {
                level: battery.level,
                temperature: battery.temp,
                status: battery.status,
                power_source: battery.powerSource,
                top_consumers: [],
            } as T;
        }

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
            if (localStorage.getItem(WEB_VFS_PREFIX + path) !== null) return true as T;
            const prefix = WEB_VFS_PREFIX + path.replace(/\/+$/, "") + "/";
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.startsWith(prefix)) return true as T;
            }
            return false as T;
        }

        case "fs_mkdir":
            return undefined as T;

        case "fs_write_text_file": {
            const path = getStringArg(args, "path");
            const content = getStringArg(args, "content");
            localStorage.setItem(WEB_VFS_PREFIX + path, content);
            return undefined as T;
        }

        case "fs_read_text_file": {
            const path = getStringArg(args, "path");
            const val = localStorage.getItem(WEB_VFS_PREFIX + path);
            if (val === null) throw new Error(`File not found in browser storage: ${path}`);
            return val as T;
        }

        case "fs_remove_file": {
            const path = getStringArg(args, "path");
            localStorage.removeItem(WEB_VFS_PREFIX + path);
            return undefined as T;
        }

        case "fs_read_dir_names": {
            const dir = getStringArg(args, "path").replace(/\/+$/, "");
            const prefix = WEB_VFS_PREFIX + dir + "/";
            const names = new Set<string>();
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.startsWith(prefix)) {
                    const rest = k.slice(prefix.length);
                    const firstSegment = rest.split("/")[0];
                    if (firstSegment) names.add(firstSegment);
                }
            }
            return Array.from(names) as T;
        }

        case "save_file": {
            const path = getStringArg(args, "path") || `export_${Date.now()}.txt`;
            const content = getStringArg(args, "content");
            const filename = path.split(/[\\/]/).pop() || "export.txt";
            triggerBrowserDownload(new Blob([content], { type: "text/plain;charset=utf-8" }), filename);
            return filename as T;
        }

        case "list_app_reports": {
            try {
                const raw = localStorage.getItem(WEB_REPORTS_KEY);
                return (raw ? JSON.parse(raw) : []) as T;
            } catch {
                return [] as T;
            }
        }

        case "save_app_report": {
            const fileName = getStringArg(args, "fileName", "file_name") || `report_${Date.now()}.html`;
            const htmlContent = getStringArg(args, "content", "htmlContent");
            const path = `web-reports/${fileName}`;
            localStorage.setItem(WEB_VFS_PREFIX + path, htmlContent);
            const list = await invokeWebCommand<Array<Record<string, unknown>>>("list_app_reports");
            const updated = [
                {
                    name: fileName,
                    path,
                    size: new Blob([htmlContent]).size,
                    modified: new Date().toISOString(),
                },
                ...list.filter((r) => r.path !== path),
            ];
            localStorage.setItem(WEB_REPORTS_KEY, JSON.stringify(updated));
            return path as T;
        }

        case "delete_app_report": {
            const path = getStringArg(args, "path");
            localStorage.removeItem(WEB_VFS_PREFIX + path);
            const list = await invokeWebCommand<Array<Record<string, unknown>>>("list_app_reports");
            localStorage.setItem(WEB_REPORTS_KEY, JSON.stringify(list.filter((r) => r.path !== path)));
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
            return (await companionRequestTextWeb(device, method, endpoint, body, timeoutMs)) as T;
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
                throw new Error(
                    `Command "${cmd}" requires Robot Runner Desktop (installable or portable) or a Local Bridge.`
                );
            }
            throw new Error(`Command "${cmd}" is not available in Web Mode.`);
        }
    }
}
