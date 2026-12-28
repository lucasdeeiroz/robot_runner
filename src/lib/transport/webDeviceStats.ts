import { shellEscape } from "./shellEscape";
import { webUsbAdb } from "./webUsbAdb";

const SEP = "---SEP---";
const PROCESS_STATES = new Set(["S", "R", "D", "Z", "I", "T"]);

export interface WebBatteryInfo {
    level: number;
    temp: number;
    status: string;
    powerSource: string;
    isCharging: boolean;
}

export interface WebAppStats {
    /** null when the device did not report the value */
    cpu_usage: number | null;
    ram_used: number | null;
    fps: number | null;
}

export interface WebProcessStat {
    pid: number;
    user: string;
    pr: string;
    ni: string;
    virt: string;
    res: string;
    shr: string;
    s: string;
    cpu: number;
    mem: number;
    time: string;
    command: string;
}

export interface WebBatteryAudit {
    capacity: number;
    computed_drain: number;
    actual_drain: number;
    apps: Array<{ uid: string; name: string; usage: number; details: string }>;
}

const linesOf = (raw: string): string[] => raw.split(/\r?\n/).map((line) => line.trim());

export function parseBatteryInfo(raw: string): WebBatteryInfo {
    const values = new Map<string, string>();
    for (const line of linesOf(raw)) {
        const colon = line.indexOf(":");
        if (colon > 0) values.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
    }
    const num = (key: string, fallback: number) => {
        const parsed = parseInt(values.get(key) ?? "", 10);
        return Number.isNaN(parsed) ? fallback : parsed;
    };
    const powered = (key: string) => values.get(`${key} powered`) === "true";

    const scale = num("scale", 100) || 100;
    const statusCode = num("status", 1);
    const statusNames: Record<number, string> = { 2: "charging", 3: "discharging", 4: "not_charging", 5: "full" };
    const powerSource = powered("ac") ? "ac" : powered("usb") ? "usb" : powered("wireless") ? "wireless" : "none";
    return {
        level: Math.max(0, Math.min(100, Math.round((num("level", 0) / scale) * 100))),
        temp: num("temperature", 0) / 10,
        status: statusNames[statusCode] ?? "unknown",
        powerSource,
        isCharging: statusCode === 2 || statusCode === 5 || powerSource !== "none",
    };
}

export function parseMemInfo(raw: string): { total: number; used: number } {
    const read = (key: string) => {
        const match = raw.match(new RegExp(`^\\s*${key}:\\s*(\\d+)`, "m"));
        return match ? parseInt(match[1], 10) : 0;
    };
    const total = read("MemTotal");
    if (total > 0) {
        const available = read("MemAvailable") || read("MemFree");
        return { total, used: total > available ? total - available : 0 };
    }
    // Fallback for restricted POS/Android devices where /proc/meminfo is denied (dumpsys meminfo)
    const readDumpsysKb = (label: string) => {
        const match = raw.match(new RegExp(`${label}:\\s*([\\d,]+)K`, "i"));
        return match ? parseInt(match[1].replace(/,/g, ""), 10) : 0;
    };
    const dumpTotal = readDumpsysKb("Total RAM");
    const dumpUsed = readDumpsysKb("Used RAM");
    const dumpFree = readDumpsysKb("Free RAM");
    return {
        total: dumpTotal,
        used: dumpUsed || (dumpTotal > dumpFree ? dumpTotal - dumpFree : 0),
    };
}

/** Host CPU usage from `top` or `dumpsys cpuinfo`, as a percentage of all cores. */
export function parseCpuUsage(raw: string): number | null {
    let usage: number | null = null;
    for (const line of linesOf(raw)) {
        const total = line.match(/([\d.]+)%cpu/);
        const idle = line.match(/([\d.]+)%idle/);
        if (total && idle && parseFloat(total[1]) > 0) {
            // Modern toybox top reports 100% per core, e.g. "800%cpu ... 700%idle"
            usage = (1 - parseFloat(idle[1]) / parseFloat(total[1])) * 100;
        } else if (/^User \d+%, System \d+%/.test(line)) {
            usage = Array.from(line.matchAll(/(?:User|System|IOW|IRQ) (\d+)%/g)).reduce((sum, match) => sum + parseInt(match[1], 10), 0);
        } else if (line.includes("TOTAL:")) {
            const percent = parseFloat(line);
            if (!Number.isNaN(percent)) usage = percent;
        }
    }
    return usage === null ? null : Math.max(0, Math.min(100, usage));
}

/** CPU column of one process in `top` output: the value after the process state letter. */
export function parseProcessCpu(topOutput: string, pid: string): number | null {
    if (!pid) return null;
    for (const line of linesOf(topOutput)) {
        const parts = line.split(/\s+/);
        if (parts[0] !== pid) continue;
        const state = parts.findIndex((part, index) => index > 3 && PROCESS_STATES.has(part));
        const cpu = state === -1 ? NaN : parseFloat(parts[state + 1]);
        return Number.isNaN(cpu) ? null : cpu;
    }
    return null;
}

export function parseProcesses(topOutput: string): WebProcessStat[] {
    const lines = linesOf(topOutput);
    const header = lines.findIndex((line) => line.startsWith("PID"));
    if (header === -1) return [];
    const processes: WebProcessStat[] = [];
    for (const line of lines.slice(header + 1)) {
        const parts = line.split(/\s+/);
        const pid = parseInt(parts[0], 10);
        const command = parts.slice(11).join(" ");
        if (parts.length < 12 || Number.isNaN(pid) || /^top\b/.test(command)) continue;
        processes.push({
            pid,
            user: parts[1],
            pr: parts[2],
            ni: parts[3],
            virt: parts[4],
            res: parts[5],
            shr: parts[6],
            s: parts[7],
            cpu: parseFloat(parts[8]) || 0,
            mem: parseFloat(parts[9]) || 0,
            time: parts[10],
            command,
        });
    }
    return processes;
}

export function parseBatteryAudit(packagesOutput: string, statsOutput: string): WebBatteryAudit {
    const names = new Map<string, string>([
        ["0", "Android System (root)"],
        ["1000", "Android System"],
        ["1001", "Radio/Telephony"],
    ]);
    for (const line of linesOf(packagesOutput)) {
        const match = line.match(/^package:(\S+) uid:(\d+)/);
        if (match && !names.has(match[2])) names.set(match[2], match[1]);
    }

    const audit: WebBatteryAudit = { capacity: 0, computed_drain: 0, actual_drain: 0, apps: [] };
    const lines = linesOf(statsOutput);
    const start = lines.findIndex((line) => line.startsWith("Estimated power use"));
    if (start === -1) return audit;
    for (const line of lines.slice(start + 1)) {
        if (!line && audit.apps.length > 0) break;
        if (line.startsWith("Capacity:")) {
            const read = (key: string) => parseFloat(line.match(new RegExp(`${key}: *([\\d.]+)`))?.[1] ?? "0") || 0;
            audit.capacity = read("Capacity");
            audit.computed_drain = read("Computed drain");
            audit.actual_drain = read("actual drain");
            continue;
        }
        const app = line.match(/^UID (\S+): ([\d.]+)\s*(.*)$/);
        if (!app) continue;
        const appId = app[1].match(/^u0a(\d+)$/);
        const uid = appId ? String(10_000 + parseInt(appId[1], 10)) : app[1];
        audit.apps.push({ uid: app[1], name: names.get(uid) ?? app[1], usage: parseFloat(app[2]) || 0, details: app[3] });
    }
    audit.apps.sort((a, b) => b.usage - a.usage);
    return audit;
}

const lastFrameCounts = new Map<string, { frames: number; at: number }>();

/** FPS from the rendered-frame counter. The first reading has nothing to compare with, so it is unknown. */
function measureFps(key: string, gfxinfo: string): number | null {
    const match = gfxinfo.match(/Total frames rendered\s*:\s*(\d+)/);
    if (!match) return null;
    const frames = parseInt(match[1], 10);
    const now = performance.now();
    const last = lastFrameCounts.get(key);
    if (lastFrameCounts.size > 64 && !last) lastFrameCounts.clear();
    lastFrameCounts.set(key, { frames, at: now });
    if (!last || frames < last.frames || now <= last.at) return null;
    return Math.round((frames - last.frames) / ((now - last.at) / 1000));
}

export async function queryDeviceStats(serial: string, packageName?: string) {
    const pkg = packageName ? shellEscape(packageName) : null;
    const script = [
        "dumpsys battery",
        "cat /proc/meminfo 2>/dev/null || dumpsys meminfo | grep -E 'Total RAM:|Free RAM:|Used RAM:'",
        "top -b -n 1 2>/dev/null || dumpsys cpuinfo | tail -n 1",
        "dumpsys window displays | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2",
        "dumpsys power | grep -E 'mHoldingDisplaySuspendBlocker=|Display Power: state='",
        ...(pkg ? [`dumpsys meminfo ${pkg} | grep -E 'TOTAL' | head -n 1`, `dumpsys gfxinfo ${pkg} | grep 'Total frames rendered'`, `pidof -s ${pkg}`] : []),
    ].join(`; echo '${SEP}'; `);
    const parts = (await webUsbAdb.shellText(serial, script)).split(SEP);
    const [batteryRaw = "", memRaw = "", topRaw = "", focusRaw = "", powerRaw = "", appMemRaw = "", gfxRaw = "", pidRaw = ""] = parts;

    const battery = parseBatteryInfo(batteryRaw);
    const mem = parseMemInfo(memRaw);
    const cpu = parseCpuUsage(topRaw);
    const appRam = appMemRaw.match(/TOTAL(?:\s+PSS)?\s*:?\s+(\d+)/);
    const appStats: WebAppStats | null = pkg
        ? {
              cpu_usage: parseProcessCpu(topRaw, pidRaw.trim()),
              ram_used: appRam ? parseInt(appRam[1], 10) : null,
              fps: measureFps(`${serial}|${pkg}`, gfxRaw),
          }
        : null;

    return {
        cpu_usage: Number((cpu ?? 0).toFixed(1)),
        ram_used: mem.used,
        ram_total: mem.total,
        battery_level: battery.level,
        temperature: battery.temp,
        battery_status: battery.status,
        battery_power_source: battery.powerSource,
        app_stats: appStats,
        foreground_activity: focusRaw.match(/([a-zA-Z0-9_.]+\/[a-zA-Z0-9_.$-]+)/)?.[1] ?? null,
        screen_state: powerRaw.trim() ? (/=true|state=ON/.test(powerRaw) ? "ON" : "OFF") : null,
        telemetry_source: "adb",
    };
}

export async function queryProcesses(serial: string): Promise<WebProcessStat[]> {
    return parseProcesses(await webUsbAdb.shellText(serial, "top -b -n 1"));
}

export async function queryBatteryAudit(serial: string): Promise<WebBatteryAudit> {
    const packages = await webUsbAdb.shellText(serial, "pm list packages -U");
    return parseBatteryAudit(packages, await webUsbAdb.shellText(serial, "dumpsys batterystats"));
}

/** Runs a poll repeatedly without overlapping calls, until stopped or the device disconnects. */
export function startPolling(serial: string, intervalMs: number, poll: () => Promise<void>): () => void {
    let stopped = false;
    void (async () => {
        while (!stopped && webUsbAdb.getEntry(serial)) {
            await poll().catch((error: unknown) => console.warn("[WebUSB Monitor] Poll failed:", error));
            await new Promise((resolve) => setTimeout(resolve, Math.max(1_000, intervalMs)));
        }
    })();
    return () => { stopped = true; };
}
