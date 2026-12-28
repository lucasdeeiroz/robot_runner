import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import { AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";

export interface WebUsbDeviceEntry {
    serial: string;
    name: string;
    adb: Adb;
    rawDevice: AdbDaemonWebUsbDevice;
}

export interface WebUsbStreamHandle {
    stop: () => Promise<void>;
    /** Resolves when the output ends, for any reason */
    exited: Promise<void>;
}

export interface WebUsbShellResult {
    stdout: string;
    stderr: string;
    /** null when the device's shell does not report exit codes */
    exitCode: number | null;
}

const AUTH_TIMEOUT_MS = 45_000;
const RECONNECT_WAIT_MS = 3_000;

type ConnectionListener = () => void;

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const slice = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
}

class WebUsbAdbManager {
    private readonly devices = new Map<string, WebUsbDeviceEntry>();
    private readonly connecting = new Map<string, Promise<WebUsbDeviceEntry>>();
    /** Devices the user released; they stay released until selected or plugged in again */
    private readonly released = new Set<string>();
    private readonly listeners = new Set<ConnectionListener>();
    private credentialStore: AdbWebCredentialStore | null = null;

    constructor() {
        if (!this.isSupported()) return;
        const usb = (navigator as Navigator & { usb: EventTarget }).usb;
        usb.addEventListener("connect", (event) => {
            const serial = (event as Event & { device?: { serialNumber?: string } }).device?.serialNumber;
            if (serial) this.released.delete(serial);
            // Subscribers reload the device list, which reconnects authorized devices
            this.notify();
        });
    }

    isSupported(): boolean {
        return typeof window !== "undefined" && Boolean(AdbDaemonWebUsbDeviceManager.BROWSER);
    }

    private getManager(): AdbDaemonWebUsbDeviceManager {
        const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
        if (!manager) {
            throw new Error(
                "WebUSB is not supported in this browser. Use a Chromium-based browser (Chrome, Edge, Brave) over HTTPS or localhost."
            );
        }
        return manager;
    }

    private getCredentialStore(): AdbWebCredentialStore {
        if (!this.credentialStore) {
            this.credentialStore = new AdbWebCredentialStore("Robot Runner Web");
        }
        return this.credentialStore;
    }

    subscribe(listener: ConnectionListener): () => void {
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
                console.error("[WebUSB ADB] Subscriber error:", err);
            }
        });
    }

    getConnectedSerials(): string[] {
        return Array.from(this.devices.keys());
    }

    getEntry(serial: string): WebUsbDeviceEntry | undefined {
        return this.devices.get(serial);
    }

    hasDevices(): boolean {
        return this.devices.size > 0;
    }

    async requestDevice(): Promise<WebUsbDeviceEntry | null> {
        const manager = this.getManager();
        const rawDevice = await manager.requestDevice();
        if (!rawDevice) return null;
        this.released.delete(rawDevice.serial);
        return this.connectRawDevice(rawDevice);
    }

    /**
     * Connects devices the user already authorized. Waits only briefly: a device showing the USB
     * debugging prompt keeps connecting in the background and notifies subscribers when ready.
     */
    async reconnectAuthorizedDevices(): Promise<void> {
        if (!this.isSupported()) return;
        const rawDevices = await this.getManager().getDevices();
        const attempts = rawDevices
            .filter((rawDevice) => !this.released.has(rawDevice.serial))
            .map((rawDevice) =>
                this.connectRawDevice(rawDevice).catch((err: unknown) => {
                    console.warn("[WebUSB ADB] Skipping device reconnect:", err);
                })
            );
        await Promise.race([Promise.all(attempts), new Promise((resolve) => setTimeout(resolve, RECONNECT_WAIT_MS))]);
    }

    /** Makes released devices available again (used when the user restarts the ADB connection). */
    clearReleased(): void {
        this.released.clear();
    }

    private async authenticate(rawDevice: AdbDaemonWebUsbDevice): Promise<AdbDaemonTransport> {
        const connection = await rawDevice.connect();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
                () => reject(new Error("The device did not authorize this browser. Accept the USB debugging prompt on its screen and try again.")),
                AUTH_TIMEOUT_MS
            );
        });
        const authentication = AdbDaemonTransport.authenticate({
            serial: rawDevice.serial,
            connection,
            credentialStore: this.getCredentialStore(),
        });
        try {
            return await Promise.race([authentication, timeout]);
        } catch (err) {
            authentication.catch(() => undefined);
            await rawDevice.raw.close().catch(() => undefined);
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    private async connectRawDevice(rawDevice: AdbDaemonWebUsbDevice): Promise<WebUsbDeviceEntry> {
        const serial = rawDevice.serial;
        const existing = this.devices.get(serial);
        if (existing) return existing;

        const inflight = this.connecting.get(serial);
        if (inflight) return inflight;

        const connectPromise = (async () => {
            try {
                const transport = await this.authenticate(rawDevice);
                const adb = new Adb(transport);
                const entry: WebUsbDeviceEntry = {
                    serial,
                    name: rawDevice.name || serial,
                    adb,
                    rawDevice,
                };
                this.devices.set(serial, entry);

                void adb.disconnected.then(() => {
                    if (this.devices.get(serial)?.adb === adb) {
                        this.devices.delete(serial);
                        this.notify();
                    }
                });

                this.notify();
                return entry;
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                if (
                    err instanceof AdbDaemonWebUsbDevice.DeviceBusyError ||
                    message.includes("Unable to claim interface") ||
                    message.includes("claimed") ||
                    message.includes("Access denied")
                ) {
                    throw new Error(
                        "USB interface is busy. Stop local ADB first (`adb kill-server`) so the browser can claim the device."
                    );
                }
                throw err;
            } finally {
                this.connecting.delete(serial);
            }
        })();

        this.connecting.set(serial, connectPromise);
        return connectPromise;
    }

    async disconnectDevice(serial: string): Promise<void> {
        const entry = this.devices.get(serial);
        if (!entry) return;
        this.devices.delete(serial);
        this.released.add(serial);
        try {
            await entry.adb.close();
        } catch (err) {
            console.warn(`[WebUSB ADB] Error closing ${serial}:`, err);
        }
        this.notify();
    }

    async disconnectAll(): Promise<void> {
        const serials = this.getConnectedSerials();
        await Promise.all(serials.map((serial) => this.disconnectDevice(serial)));
    }

    private requireAdb(serial: string): Adb {
        const entry = this.devices.get(serial);
        if (!entry) {
            throw new Error(`WebUSB device "${serial}" is not connected. Connect it via WebUSB first.`);
        }
        return entry.adb;
    }

    async createSocket(serial: string, service: string) {
        const adb = this.requireAdb(serial);
        return adb.createSocket(service);
    }

    async shell(serial: string, command: string): Promise<WebUsbShellResult> {
        const adb = this.requireAdb(serial);
        const shellProtocol = adb.subprocess.shellProtocol;
        if (shellProtocol) {
            return await shellProtocol.spawnWaitText(command);
        }
        return { stdout: await adb.subprocess.noneProtocol.spawnWaitText(command), stderr: "", exitCode: null };
    }

    /** Output of a command whose failure is not an error (probes and best-effort reads). */
    async shellText(serial: string, command: string): Promise<string> {
        const result = await this.shell(serial, command);
        return result.stdout || result.stderr;
    }

    /**
     * Output of a command that must succeed. Throws the device's own message otherwise.
     * `failurePattern` covers tools such as `pm` and `am`, which report some failures only as text.
     */
    async shellChecked(serial: string, command: string, failurePattern?: RegExp): Promise<string> {
        const result = await this.shell(serial, command);
        const output = `${result.stdout}\n${result.stderr}`.trim();
        if ((result.exitCode ?? 0) !== 0 || failurePattern?.test(output)) {
            throw new Error(result.stderr.trim() || output || `Command failed with exit code ${result.exitCode}.`);
        }
        return result.stdout.trim();
    }

    async shellBytes(serial: string, command: string): Promise<Uint8Array> {
        const adb = this.requireAdb(serial);
        const shellProtocol = adb.subprocess.shellProtocol;
        if (shellProtocol) {
            const result = await shellProtocol.spawnWait(command);
            return result.stdout;
        }
        return await adb.subprocess.noneProtocol.spawnWait(command);
    }

    async spawnLineStream(
        serial: string,
        command: string,
        onLine: (line: string) => void,
        onClose?: () => void
    ): Promise<WebUsbStreamHandle> {
        const adb = this.requireAdb(serial);
        const shellProtocol = adb.subprocess.shellProtocol;

        let stopped = false;
        let killFn: () => Promise<void>;
        let readable: ReadableStream<Uint8Array>;

        if (shellProtocol) {
            const proc = await shellProtocol.spawn(command);
            readable = proc.stdout as unknown as ReadableStream<Uint8Array>;
            // An unread stderr fills the socket window and stalls the whole command
            void (proc.stderr as unknown as ReadableStream<Uint8Array>).pipeTo(new WritableStream()).catch(() => undefined);
            killFn = async () => {
                await proc.kill();
            };
        } else {
            const proc = await adb.subprocess.noneProtocol.spawn(command);
            readable = proc.output as unknown as ReadableStream<Uint8Array>;
            killFn = async () => {
                await proc.kill();
            };
        }

        const reader = readable.getReader();
        const decoder = new TextDecoder("utf-8");

        const exited = (async () => {
            let pending = "";
            try {
                while (!stopped) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (value) {
                        pending += decoder.decode(value, { stream: true });
                        const lines = pending.split(/\r?\n/);
                        pending = lines.pop() ?? "";
                        for (const line of lines) {
                            if (stopped) break;
                            onLine(line);
                        }
                    }
                }
                pending += decoder.decode();
                if (!stopped && pending.length > 0) {
                    onLine(pending);
                }
            } catch (err) {
                if (!stopped) {
                    console.warn(`[WebUSB ADB] Stream ended for "${command}":`, err);
                }
            } finally {
                try {
                    reader.releaseLock();
                } catch {
                    // ignore
                }
                onClose?.();
            }
        })();

        return {
            exited,
            stop: async () => {
                if (stopped) return;
                stopped = true;
                try {
                    await reader.cancel();
                } catch {
                    // ignore
                }
                try {
                    await killFn();
                } catch {
                    // ignore
                }
            },
        };
    }

    async captureScreenshotBase64(serial: string): Promise<string> {
        return uint8ArrayToBase64(await this.captureScreenshotBytes(serial));
    }

    async captureScreenshotBytes(serial: string): Promise<Uint8Array> {
        const bytes = await this.shellBytes(serial, "screencap -p");
        // Verify PNG signature (89 50 4E 47)
        if (bytes.length > 100 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
            return bytes;
        }
        // Fallback via base64 pipe for devices where raw binary shell is corrupted
        const b64Raw = await this.shellText(serial, "screencap -p | base64");
        const clean = b64Raw.replace(/\s+/g, "");
        if (clean.length > 100) {
            return Uint8Array.from(atob(clean), (char) => char.charCodeAt(0));
        }
        throw new Error("WebUSB screencap returned invalid PNG data.");
    }

    async installApkFile(
        serial: string,
        file: File,
        options?: {
            reinstall?: boolean;
            downgrade?: boolean;
            grantPermissions?: boolean;
            allowTest?: boolean;
            installSdcard?: boolean;
        }
    ): Promise<string> {
        const adb = this.requireAdb(serial);
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_") || "app.apk";
        const remotePath = `/data/local/tmp/rr_web_${Date.now()}_${safeName}`;
        const sync = await adb.sync();

        try {
            await sync.write({
                filename: remotePath,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                file: file.stream() as any,
            });
        } catch (err) {
            await this.shellText(serial, `rm -f "${remotePath}"`).catch(() => undefined);
            throw err;
        } finally {
            await sync.dispose();
        }

        const flags: string[] = [];
        if (options?.reinstall !== false) flags.push("-r");
        if (options?.downgrade) flags.push("-d");
        if (options?.grantPermissions) flags.push("-g");
        if (options?.allowTest) flags.push("-t");
        if (options?.installSdcard) flags.push("-s");

        try {
            const { stdout, stderr } = await this.shell(serial, `pm install ${flags.join(" ")} "${remotePath}"`);
            if (!/^Success\b/m.test(stdout)) {
                throw new Error(stderr.trim() || stdout.trim() || "The device did not confirm the installation.");
            }
            return stdout.trim();
        } finally {
            await this.shellText(serial, `rm -f "${remotePath}"`).catch(() => undefined);
        }
    }

    async pullFileBytes(serial: string, remotePath: string): Promise<Uint8Array> {
        const adb = this.requireAdb(serial);
        const sync = await adb.sync();
        try {
            const readable = sync.read(remotePath) as unknown as ReadableStream<Uint8Array>;
            const reader = readable.getReader();
            const chunks: Uint8Array[] = [];
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value) chunks.push(value);
            }
            return concatUint8Arrays(chunks);
        } finally {
            await sync.dispose();
        }
    }
}

export const webUsbAdb = new WebUsbAdbManager();
