import { isTauri } from "@tauri-apps/api/core";
import { emitWebEvent } from "./eventBus";
import { downloadBlob, getWebFile, isWebDownloadPath, isWebFilePath } from "@/lib/platform/webFiles";

const BRIDGE_STORAGE_KEY = "robot_runner_local_bridge_v1";
export const DEFAULT_LOCAL_BRIDGE_URL = "http://127.0.0.1:17890";

export interface LocalBridgeConfig {
    url: string;
    token: string;
}

export interface LocalBridgeState {
    connected: boolean;
    url: string;
    version: string | null;
}

type BridgeListener = () => void;

interface BridgeResponse<T> {
    ok: boolean;
    data?: T;
    error?: string;
    download?: { id: string; name: string };
}

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const FILE_TRANSFER = "file-transfer";

class BridgeAuthError extends Error {}

async function parseBridgeJson<T>(resp: Response): Promise<BridgeResponse<T>> {
    const text = await resp.text();
    try {
        return JSON.parse(text) as BridgeResponse<T>;
    } catch {
        return { ok: false, error: text.trim() || `Bridge request failed (HTTP ${resp.status}).` };
    }
}

class LocalBridgeClient {
    private config: LocalBridgeConfig | null = null;
    private connected = false;
    private version: string | null = null;
    private capabilities: readonly string[] = [];
    private eventSource: EventSource | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private retryDelay = RETRY_MIN_MS;
    private readonly listeners = new Set<BridgeListener>();

    constructor() {
        this.restoreSavedConfig();
    }

    private restoreSavedConfig(): void {
        if (isTauri() || typeof localStorage === "undefined") return;
        try {
            const raw = localStorage.getItem(BRIDGE_STORAGE_KEY);
            if (!raw) return;
            const parsed = JSON.parse(raw) as Partial<LocalBridgeConfig>;
            if (parsed.url && parsed.token) {
                this.config = { url: this.normalizeUrl(parsed.url), token: parsed.token.trim() };
                // Attempt silent reconnect on startup in browser mode
                void this.connect(this.config.url, this.config.token).catch((err) => {
                    if (err instanceof BridgeAuthError) {
                        // Desktop restarted with a fresh token: stop retrying stale credentials
                        this.disconnect();
                        return;
                    }
                    this.connected = false;
                    this.notify();
                    this.scheduleReconnect();
                });
            }
        } catch {
            // ignore corrupted saved bridge config
        }
    }

    private normalizeUrl(rawUrl: string): string {
        const trimmed = rawUrl.trim().replace(/\/+$/, "");
        if (!trimmed) return DEFAULT_LOCAL_BRIDGE_URL;
        if (!/^https?:\/\//i.test(trimmed)) {
            return `http://${trimmed}`;
        }
        return trimmed;
    }

    subscribe(listener: BridgeListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private notify(): void {
        this.listeners.forEach((listener) => {
            try {
                listener();
            } catch (err) {
                console.error("[LocalBridge] Subscriber error:", err);
            }
        });
    }

    isConnected(): boolean {
        return this.connected && this.config !== null;
    }

    getState(): LocalBridgeState {
        return {
            connected: this.isConnected(),
            url: this.config?.url || DEFAULT_LOCAL_BRIDGE_URL,
            version: this.version,
        };
    }

    getSavedConfig(): LocalBridgeConfig | null {
        return this.config;
    }

    /** Retries a saved connection until it works or the user disconnects. */
    private scheduleReconnect(): void {
        if (this.retryTimer || !this.config) return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            const config = this.config;
            if (!config || this.connected) return;
            this.connect(config.url, config.token).catch((err) => {
                if (err instanceof BridgeAuthError) {
                    this.disconnect();
                    return;
                }
                this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
                this.scheduleReconnect();
            });
        }, this.retryDelay);
    }

    private markOffline(): void {
        this.connected = false;
        this.eventSource?.close();
        this.eventSource = null;
        this.notify();
        this.scheduleReconnect();
    }

    private async isReachable(): Promise<boolean> {
        if (!this.config) return false;
        try {
            return (await fetch(`${this.config.url}/health`, { mode: "cors" })).ok;
        } catch {
            return false;
        }
    }

    async connect(url: string, token: string): Promise<LocalBridgeState> {
        const normalizedUrl = this.normalizeUrl(url);
        const cleanToken = token.trim();
        if (!cleanToken) {
            throw new Error("Bridge pairing token is required.");
        }

        // 1. Check /health reachability
        const healthResp = await fetch(`${normalizedUrl}/health`, {
            method: "GET",
            mode: "cors",
        });
        if (!healthResp.ok) {
            throw new Error(`Bridge health check failed (HTTP ${healthResp.status}).`);
        }
        const healthData = (await healthResp.json()) as { status?: string; version?: string; capabilities?: string[] };

        // 2. Verify token with an authenticated call (`is_adb_server_running`)
        const verifyResp = await fetch(`${normalizedUrl}/api/invoke`, {
            method: "POST",
            mode: "cors",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${cleanToken}`,
            },
            body: JSON.stringify({ cmd: "is_adb_server_running", args: {} }),
        });
        if (verifyResp.status === 401) {
            throw new BridgeAuthError("Invalid bridge pairing token.");
        }
        if (!verifyResp.ok) {
            throw new Error(`Bridge authentication failed (HTTP ${verifyResp.status}).`);
        }

        this.config = { url: normalizedUrl, token: cleanToken };
        this.connected = true;
        this.version = healthData.version || null;
        this.capabilities = healthData.capabilities ?? [];
        this.retryDelay = RETRY_MIN_MS;
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }

        if (typeof localStorage !== "undefined") {
            localStorage.setItem(BRIDGE_STORAGE_KEY, JSON.stringify(this.config));
        }

        this.openEventStream();
        this.notify();
        return this.getState();
    }

    disconnect(): void {
        this.connected = false;
        this.version = null;
        this.config = null;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        if (this.eventSource) {
            this.eventSource.close();
            this.eventSource = null;
        }
        if (typeof localStorage !== "undefined") {
            localStorage.removeItem(BRIDGE_STORAGE_KEY);
        }
        this.notify();
    }

    private openEventStream(): void {
        if (this.eventSource) {
            this.eventSource.close();
            this.eventSource = null;
        }
        if (!this.config || typeof EventSource === "undefined") return;

        const sseUrl = `${this.config.url}/api/events?token=${encodeURIComponent(this.config.token)}`;
        const es = new EventSource(sseUrl);
        es.onmessage = (evt) => {
            try {
                const parsed = JSON.parse(evt.data) as { event?: string; payload?: unknown };
                if (parsed.event) {
                    emitWebEvent(parsed.event, parsed.payload);
                }
            } catch {
                // ignore keepalives / malformed lines
            }
        };
        es.onerror = () => {
            // EventSource retries dropped connections itself, but gives up when the server refuses it
            if (es.readyState === EventSource.CLOSED && this.eventSource === es) this.markOffline();
        };
        this.eventSource = es;
    }

    private async request(path: string, init: RequestInit): Promise<Response> {
        if (!this.config || !this.connected) {
            throw new Error("Local Bridge is not connected.");
        }
        const { url, token } = this.config;
        let resp: Response;
        try {
            resp = await fetch(`${url}${path}`, {
                ...init,
                mode: "cors",
                headers: { ...init.headers, Authorization: `Bearer ${token}` },
            });
        } catch (err) {
            // One failed request does not mean the bridge is gone
            if (!(await this.isReachable())) this.markOffline();
            throw new Error(`Local Bridge unreachable at ${url}: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (resp.status === 401) {
            this.disconnect();
            throw new Error("Local Bridge rejected token (401 Unauthorized).");
        }
        return resp;
    }

    /** Sends picked browser files to the bridge and swaps them for their path on the computer. */
    private async prepareFileArgs(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        const values = Object.values(args);
        if (!values.some((value) => isWebFilePath(value) || isWebDownloadPath(value))) return args;
        if (!this.capabilities.includes(FILE_TRANSFER)) {
            throw new Error("Update Robot Runner Desktop to exchange files with the browser.");
        }
        const prepared = { ...args };
        for (const [key, value] of Object.entries(args)) {
            if (!isWebFilePath(value)) continue;
            const file = getWebFile(value);
            const resp = await this.request(`/api/upload?name=${encodeURIComponent(file.name)}`, {
                method: "POST",
                headers: { "Content-Type": "application/octet-stream" },
                body: file,
            });
            const payload = await parseBridgeJson<string>(resp);
            if (!payload.ok) throw new Error(payload.error || "File upload failed.");
            prepared[key] = payload.data;
        }
        return prepared;
    }

    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        const body = JSON.stringify({ cmd, args: await this.prepareFileArgs(args ?? {}) });
        const resp = await this.request("/api/invoke", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
        });
        const payload = await parseBridgeJson<T>(resp);
        if (!payload.ok) {
            throw new Error(payload.error || `Bridge command "${cmd}" failed.`);
        }
        if (payload.download) {
            const { id, name } = payload.download;
            const file = await this.request(`/api/download/${id}`, { method: "GET" });
            if (!file.ok) throw new Error(`Could not download ${name} from the Local Bridge.`);
            downloadBlob(await file.blob(), name);
        }
        return payload.data as T;
    }
}

export const localBridge = new LocalBridgeClient();
