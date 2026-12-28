import { emitWebEvent } from "./eventBus";
import { shellEscape } from "./shellEscape";
import { webUsbAdb, type WebUsbStreamHandle } from "./webUsbAdb";

const MAX_BUFFER_LINES = 10_000;
const BUFFER_TRIM = 1_000;
const APP_POLL_MS = 1_500;
const LEVELS = new Set(["V", "D", "I", "W", "E", "F", "S"]);

export interface WebLogcatOptions {
    device: string;
    sessionId: string;
    packageName?: string;
    level?: string;
    extraTags?: string;
}

interface LogStreamSession {
    stopped: boolean;
    buffer: string[];
    dropped: number;
    stream: WebUsbStreamHandle | null;
}

const logcatSessions = new Map<string, LogStreamSession>();
const dmesgSessions = new Map<string, LogStreamSession>();

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Keeps the replay buffer and groups lines into batched events. */
function createLineSink(session: LogStreamSession, emit: (lines: string[]) => void) {
    let batch: string[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (batch.length === 0) return;
        const lines = batch;
        batch = [];
        emit(lines);
    };
    const push = (line: string) => {
        session.buffer.push(line);
        if (session.buffer.length > MAX_BUFFER_LINES) {
            session.buffer.splice(0, BUFFER_TRIM);
            session.dropped += BUFFER_TRIM;
        }
        batch.push(line);
        if (batch.length >= 50) flush();
        else if (!timer) timer = setTimeout(flush, 150);
    };
    return { push, flush };
}

async function stopSession(sessions: Map<string, LogStreamSession>, key: string): Promise<void> {
    const session = sessions.get(key);
    if (!session) return;
    session.stopped = true;
    sessions.delete(key);
    await session.stream?.stop();
}

const logcatKey = (device: string, sessionId: string) => `${device}_${sessionId}`;

async function getAppPid(device: string, packageName: string): Promise<string | null> {
    const pid = (await webUsbAdb.shellText(device, `pidof -s ${shellEscape(packageName)}`)).trim();
    return /^\d+$/.test(pid) ? pid : null;
}

export function buildLogcatCommand(options: WebLogcatOptions, pid: string | null, isRestart: boolean): string {
    const level = options.level && LEVELS.has(options.level) ? options.level : "V";
    const tags = (options.extraTags ?? "").split(/\s+/).filter(Boolean).map(shellEscape);
    return [
        "logcat",
        ...(pid ? ["--pid", pid] : []),
        // A restarted stream without a new process would replay the whole device buffer
        ...(isRestart && !pid ? ["-T", "1"] : []),
        "-v",
        "threadtime",
        `'*:${level}'`,
        ...tags,
    ].join(" ");
}

/** Streams until stopped, following the app through restarts when a package is selected. */
async function superviseLogcat(options: WebLogcatOptions, session: LogStreamSession, push: (line: string) => void): Promise<void> {
    const { device, packageName } = options;
    let isRestart = false;
    while (!session.stopped && webUsbAdb.getEntry(device)) {
        const pid = packageName ? await getAppPid(device, packageName) : null;
        if (packageName && !pid) {
            await wait(APP_POLL_MS);
            continue;
        }
        const stream = await webUsbAdb.spawnLineStream(device, buildLogcatCommand(options, pid, isRestart), push);
        isRestart = true;
        session.stream = stream;
        if (session.stopped) {
            await stream.stop();
            return;
        }

        let running = true;
        void stream.exited.finally(() => { running = false; });
        while (running && !session.stopped) {
            await Promise.race([stream.exited, wait(APP_POLL_MS)]);
            if (running && !session.stopped && packageName && (await getAppPid(device, packageName)) !== pid) break;
        }
        await stream.stop();
        if (!session.stopped && !packageName) await wait(1_000);
    }
}

export async function startWebLogcat(options: WebLogcatOptions): Promise<void> {
    const { device, sessionId } = options;
    const key = logcatKey(device, sessionId);
    await stopSession(logcatSessions, key);

    const session: LogStreamSession = { stopped: false, buffer: [], dropped: 0, stream: null };
    logcatSessions.set(key, session);
    const sink = createLineSink(session, (lines) => emitWebEvent("logcat-data", { device, session_id: sessionId, lines }));

    void superviseLogcat(options, session, sink.push)
        .catch((error: unknown) => console.warn("[WebUSB Logcat] Stream ended:", error))
        .finally(() => {
            sink.flush();
            if (logcatSessions.get(key) === session) logcatSessions.delete(key);
        });
}

export const stopWebLogcat = (device: string, sessionId: string) => stopSession(logcatSessions, logcatKey(device, sessionId));
export const isWebLogcatActive = (device: string, sessionId: string) => logcatSessions.has(logcatKey(device, sessionId));

function readBuffer(session: LogStreamSession | undefined, offset: number): [string[], number] {
    if (!session) return [[], 0];
    const startIndex = Math.max(0, offset - session.dropped);
    return [session.buffer.slice(startIndex), session.dropped + session.buffer.length];
}

export const readWebLogcatBuffer = (device: string, sessionId: string, offset: number) =>
    readBuffer(logcatSessions.get(logcatKey(device, sessionId)), offset);

export async function startWebDmesg(device: string): Promise<void> {
    await stopSession(dmesgSessions, device);
    const session: LogStreamSession = { stopped: false, buffer: [], dropped: 0, stream: null };
    const sink = createLineSink(session, (lines) => emitWebEvent("dmesg-data", { device, lines }));
    session.stream = await webUsbAdb.spawnLineStream(device, "dmesg -w || dmesg", sink.push);
    dmesgSessions.set(device, session);
    void session.stream.exited.finally(() => {
        sink.flush();
        if (dmesgSessions.get(device) === session) dmesgSessions.delete(device);
    });
}

export const stopWebDmesg = (device: string) => stopSession(dmesgSessions, device);
export const isWebDmesgActive = (device: string) => dmesgSessions.has(device);
export const readWebDmesgBuffer = (device: string, offset: number) => readBuffer(dmesgSessions.get(device), offset);
