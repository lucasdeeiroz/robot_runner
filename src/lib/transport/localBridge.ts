import { emitWebEvent } from "./eventBus";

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

class LocalBridgeClient {
    private config: LocalBridgeConfig | null = null;
    private connected = false;
    private version: string | null = null;
    private eventSource: EventSource | null = null;
    private readonly listeners = new Set<BridgeListener>();

    constructor() {
        this.restoreSavedConfig();
    }

    private restoreSavedConfig(): void {
        if (typeof localStorage === "undefined") return;
        try {
            const raw = localStorage.getItem(BRIDGE_STORAGE_KEY);
            if (!raw) return;
            const parsed = JSON.parse(raw) as Partial<LocalBridgeConfig>;
            if (parsed.url && parsed.token) {
                this.config = { url: this.normalizeUrl(parsed.url), token: parsed.token.trim() };
                // Attempt silent reconnect on startup in browser mode
                void this.connect(this.config.url, this.config.token).catch(() => {
                    this.connected = false;
                    this.notify();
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
        const healthData = (await healthResp.json()) as { status?: string; version?: string };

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
            throw new Error("Invalid bridge pairing token.");
        }
        if (!verifyResp.ok) {
            throw new Error(`Bridge authentication failed (HTTP ${verifyResp.status}).`);
        }

        this.config = { url: normalizedUrl, token: cleanToken };
        this.connected = true;
        this.version = healthData.version || null;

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
            // EventSource auto-retries; if bridge permanently died, invoke() will surface error
        };
        this.eventSource = es;
    }

    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        if (!this.config || !this.connected) {
            throw new Error("Local Bridge is not connected.");
        }

        let resp: Response;
        try {
            resp = await fetch(`${this.config.url}/api/invoke`, {
                method: "POST",
                mode: "cors",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${this.config.token}`,
                },
                body: JSON.stringify({ cmd, args: args ?? {} }),
            });
        } catch (err) {
            // Network drop -> mark disconnected so UI reflects offline state
            this.connected = false;
            if (this.eventSource) {
                this.eventSource.close();
                this.eventSource = null;
            }
            this.notify();
            throw new Error(
                `Local Bridge unreachable at ${this.config.url}: ${err instanceof Error ? err.message : String(err)}`
            );
        }

        if (resp.status === 401) {
            this.disconnect();
            throw new Error("Local Bridge rejected token (401 Unauthorized).");
        }

        const payload = (await resp.json()) as { ok: boolean; data?: T; error?: string };
        if (!payload.ok) {
            throw new Error(payload.error || `Bridge command "${cmd}" failed.`);
        }
        return payload.data as T;
    }
}

export const localBridge = new LocalBridgeClient();
