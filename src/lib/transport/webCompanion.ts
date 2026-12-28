import { shellEscape } from "./shellEscape";
import { uint8ArrayToBase64, webUsbAdb } from "./webUsbAdb";

export const COMPANION_PACKAGE = "com.lucasdeeiroz.robotrunner";
export const COMPANION_REMOTE_PORT = 9876;
const COMPANION_RECEIVER = "com.lucasdeeiroz.robotrunner/.receiver.CompanionCommandReceiver";
const ACTION_START_SERVER = "com.lucasdeeiroz.robotrunner.START_SERVER";
const ACTION_STOP_SERVER = "com.lucasdeeiroz.robotrunner.STOP_SERVER";
const ACCESSIBILITY_COMPONENT = "com.lucasdeeiroz.robotrunner/.service.CompanionAccessibilityService";
const RESTART_COOLDOWN_MS = 10_000;

interface WebCompanionSession {
    token: string;
    tokenDelivered: boolean;
    lastRestartAt: number;
}

const sessions = new Map<string, WebCompanionSession>();

// Invalidate token delivery state whenever a USB device disconnects or reboots
webUsbAdb.subscribe(() => {
    for (const [device, session] of sessions) {
        if (!webUsbAdb.getEntry(device)) {
            session.tokenDelivered = false;
            session.lastRestartAt = 0;
        }
    }
});

function generateToken(): string {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function getOrCreateSession(device: string): WebCompanionSession {
    let session = sessions.get(device);
    if (!session) {
        session = {
            token: generateToken(),
            tokenDelivered: false,
            lastRestartAt: 0,
        };
        sessions.set(device, session);
    }
    return session;
}

function findHeaderEnd(buf: Uint8Array): number {
    for (let i = 0; i <= buf.length - 4; i++) {
        if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
            return i;
        }
    }
    return -1;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

function decodeChunkedBody(body: Uint8Array): Uint8Array {
    const chunks: Uint8Array[] = [];
    let pos = 0;
    const decoder = new TextDecoder("ascii");

    while (pos < body.length) {
        let crlf = -1;
        for (let i = pos; i < body.length - 1; i++) {
            if (body[i] === 13 && body[i + 1] === 10) {
                crlf = i;
                break;
            }
        }
        if (crlf === -1) break;
        const sizeHex = decoder.decode(body.subarray(pos, crlf)).split(";")[0].trim();
        const chunkSize = parseInt(sizeHex, 16);
        if (Number.isNaN(chunkSize) || chunkSize <= 0) break;

        const dataStart = crlf + 2;
        const dataEnd = Math.min(dataStart + chunkSize, body.length);
        chunks.push(body.subarray(dataStart, dataEnd));
        pos = dataEnd + 2;
    }
    return concatChunks(chunks);
}

interface RawHttpResponse {
    status: number;
    headers: Record<string, string>;
    bodyBytes: Uint8Array;
}

/** The server did not receive the request, so sending it again cannot repeat an action. */
class CompanionUnreachableError extends Error {
    constructor(cause: unknown) {
        super(`Companion is not reachable: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
}

async function rawHttpOverWebUsbSocket(
    device: string,
    method: string,
    endpoint: string,
    body: string | undefined,
    token: string | undefined,
    timeoutMs: number
): Promise<RawHttpResponse> {
    const socket = await webUsbAdb.createSocket(device, `tcp:${COMPANION_REMOTE_PORT}`).catch((error: unknown) => {
        throw new CompanionUnreachableError(error);
    });
    const encoder = new TextEncoder();
    const bodyBytesToSend = body !== undefined ? encoder.encode(body) : null;

    const headerLines = [
        `${method.toUpperCase()} ${endpoint} HTTP/1.1`,
        `Host: 127.0.0.1:${COMPANION_REMOTE_PORT}`,
        "Connection: close",
    ];
    if (token) {
        headerLines.push(`X-RR-Token: ${token}`);
    }
    if (bodyBytesToSend) {
        headerLines.push("Content-Type: application/json; charset=utf-8");
        headerLines.push(`Content-Length: ${bodyBytesToSend.byteLength}`);
    }
    headerLines.push("", "");

    const headerBytes = encoder.encode(headerLines.join("\r\n"));
    const requestPayload = bodyBytesToSend ? concatChunks([headerBytes, bodyBytesToSend]) : headerBytes;

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            void socket.close();
            reject(new Error(`Companion WebUSB HTTP timeout (${timeoutMs}ms) on ${endpoint}`));
        }, timeoutMs);
    });

    try {
        const writer = socket.writable.getWriter();
        try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await writer.write(requestPayload as any);
        } finally {
            writer.releaseLock();
        }

        const readAll = async (): Promise<Uint8Array> => {
            const reader = (socket.readable as unknown as ReadableStream<Uint8Array>).getReader();
            const chunks: Uint8Array[] = [];
            try {
                while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (value) chunks.push(value);
                }
            } finally {
                reader.releaseLock();
            }
            return concatChunks(chunks);
        };

        const readAllPromise = readAll();
        // Avoid unhandled rejection if timeoutPromise settles first and closing the socket rejects readAll
        readAllPromise.catch(() => undefined);
        const rawBytes = await Promise.race([readAllPromise, timeoutPromise]);
        const headerEnd = findHeaderEnd(rawBytes);
        if (headerEnd === -1) {
            throw new Error("Companion returned incomplete HTTP response over WebUSB socket");
        }

        const headerText = new TextDecoder("utf-8").decode(rawBytes.subarray(0, headerEnd));
        const lines = headerText.split("\r\n");
        const statusMatch = (lines[0] || "").match(/^HTTP\/\d\.\d\s+(\d+)/);
        const status = statusMatch ? parseInt(statusMatch[1], 10) : 500;

        const headers: Record<string, string> = {};
        for (let i = 1; i < lines.length; i++) {
            const idx = lines[i].indexOf(":");
            if (idx > 0) {
                headers[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
            }
        }

        let responseBody = rawBytes.subarray(headerEnd + 4);
        if ((headers["transfer-encoding"] || "").toLowerCase().includes("chunked")) {
            responseBody = decodeChunkedBody(responseBody);
        }

        return { status, headers, bodyBytes: responseBody };
    } finally {
        if (timer) clearTimeout(timer);
        try {
            await socket.close();
        } catch {
            // ignore
        }
    }
}

export async function startCompanionServerWeb(device: string, timeoutSeconds = 300): Promise<void> {
    const session = getOrCreateSession(device);
    const idle = Math.max(60, Math.min(3600, Math.round(timeoutSeconds)));
    await webUsbAdb.shellText(
        device,
        `am broadcast -a ${ACTION_START_SERVER} -n ${COMPANION_RECEIVER} --es AUTH_TOKEN ${session.token} --ei IDLE_TIMEOUT_SECONDS ${idle}`
    );
    session.tokenDelivered = true;
    session.lastRestartAt = Date.now();
}

export async function stopCompanionServerWeb(device: string): Promise<void> {
    await webUsbAdb.shellText(
        device,
        `am broadcast -a ${ACTION_STOP_SERVER} -n ${COMPANION_RECEIVER}`
    );
    const session = sessions.get(device);
    if (session) {
        session.tokenDelivered = false;
    }
}

export async function companionRequestBytesWeb(
    device: string,
    method: string,
    endpoint: string,
    body?: string,
    timeoutMs = 5000
): Promise<{ status: number; bodyBytes: Uint8Array }> {
    const session = getOrCreateSession(device);
    const needsToken = endpoint.split("?")[0] !== "/ping";

    if (needsToken && !session.tokenDelivered) {
        await startCompanionServerWeb(device, 300);
        await new Promise((r) => setTimeout(r, 600));
    }

    try {
        const res = await rawHttpOverWebUsbSocket(
            device,
            method,
            endpoint,
            body,
            needsToken ? session.token : undefined,
            timeoutMs
        );
        // A rejected token means the request was not executed
        if (res.status === 401 && needsToken && Date.now() - session.lastRestartAt > RESTART_COOLDOWN_MS) {
            await startCompanionServerWeb(device, 300);
            await new Promise((r) => setTimeout(r, 600));
            return await rawHttpOverWebUsbSocket(device, method, endpoint, body, session.token, timeoutMs);
        }
        return res;
    } catch (err) {
        const canResend = method.toUpperCase() === "GET" || err instanceof CompanionUnreachableError;
        if (canResend && Date.now() - session.lastRestartAt > RESTART_COOLDOWN_MS) {
            await startCompanionServerWeb(device, 300);
            await new Promise((r) => setTimeout(r, 900));
            return await rawHttpOverWebUsbSocket(
                device,
                method,
                endpoint,
                body,
                needsToken ? session.token : undefined,
                timeoutMs
            );
        }
        throw err;
    }
}

export async function companionRequestTextWeb(
    device: string,
    method: string,
    endpoint: string,
    body?: string,
    timeoutMs = 5000
): Promise<string> {
    const res = await companionRequestBytesWeb(device, method, endpoint, body, timeoutMs);
    const text = new TextDecoder("utf-8").decode(res.bodyBytes);
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`Companion HTTP ${res.status} on ${endpoint}: ${text.slice(0, 200)}`);
    }
    return text;
}

export async function fetchCompanionScreenshotWeb(device: string, fast: boolean): Promise<string> {
    const endpoint = fast ? "/screenshot/fast" : "/screenshot";
    try {
        const res = await companionRequestBytesWeb(device, "GET", endpoint, undefined, 10_000);
        if (res.status >= 200 && res.status < 300 && res.bodyBytes.byteLength > 100) {
            return `data:image/jpeg;base64,${uint8ArrayToBase64(res.bodyBytes)}`;
        }
    } catch {
        // Fallback silently to standard WebUSB screencap
    }
    const pngB64 = await webUsbAdb.captureScreenshotBase64(device);
    return `data:image/png;base64,${pngB64}`;
}

export async function enableCompanionAccessibilityWeb(device: string): Promise<void> {
    const existing = (await webUsbAdb.shellText(device, "settings get secure enabled_accessibility_services")).trim();
    const cleaned = existing === "null" || existing === "" ? "" : existing;
    const services = cleaned
        .split(":")
        .map((s) => s.trim())
        .filter(Boolean);
    if (!services.includes(ACCESSIBILITY_COMPONENT)) {
        services.push(ACCESSIBILITY_COMPONENT);
    }
    const joined = services.join(":");
    await webUsbAdb.shellText(
        device,
        `settings put secure enabled_accessibility_services ${shellEscape(joined)} && settings put secure accessibility_enabled 1`
    );
}

export async function grantCompanionPermissionsWeb(device: string): Promise<void> {
    const perms = [
        "android.permission.READ_LOGS",
        "android.permission.DUMP",
        "android.permission.PACKAGE_USAGE_STATS",
        "android.permission.POST_NOTIFICATIONS",
    ];
    const grantCmds = perms.map((p) => `pm grant ${COMPANION_PACKAGE} ${p} 2>/dev/null`).join("; ");
    await webUsbAdb.shellText(
        device,
        `${grantCmds}; appops set ${COMPANION_PACKAGE} SYSTEM_ALERT_WINDOW allow 2>/dev/null || true`
    );
}

export async function checkCompanionInstalledWeb(device: string): Promise<boolean> {
    const out = await webUsbAdb.shellText(device, `pm list packages ${COMPANION_PACKAGE}`);
    return out.includes(COMPANION_PACKAGE);
}

export async function launchCompanionAppWeb(device: string): Promise<void> {
    await webUsbAdb.shellText(device, `am start -n ${COMPANION_PACKAGE}/.MainActivity`);
}
