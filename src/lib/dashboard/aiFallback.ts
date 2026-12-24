import { DEFAULT_GEMINI_FALLBACK_MODELS } from './geminiCatalog';

export const modelsByProvider: Record<string, string[]> = {
    gemini: [...DEFAULT_GEMINI_FALLBACK_MODELS],
    claude: [
        'claude-haiku-4-5-20251001',
        'claude-sonnet-4-6',
        'claude-opus-4-8',
        'claude-fable',
    ],
    openai: [
        'gpt-5.4-nano',
        'gpt-5.4-mini',
        'gpt-5.4',
        'gpt-5.5-pro',
    ],
};

export interface ModelRotationOptions {
    /** Explicit ordered list of models to try (overrides modelsByProvider lookup). */
    modelsOverride?: string[];
    /** Abort signal to stop rotation immediately when cancelled by the user. */
    signal?: AbortSignal;
    /** Optional per-attempt timeout in milliseconds. */
    perModelTimeoutMs?: number;
    /** Optional max number of models to attempt per request. */
    maxAttempts?: number;
    /** Callback invoked whenever a model fails before rotating. */
    onModelFailure?: (model: string, errorMessage: string) => void;
}

const COOLDOWN_STORAGE_KEY = 'robot_runner_ai_model_cooldowns_v1';
const memoryCooldowns = new Map<string, number>();
let storageLoaded = false;

function loadCooldownsFromStorage(): void {
    if (storageLoaded) return;
    storageLoaded = true;
    try {
        if (typeof localStorage === 'undefined') return;
        const raw = localStorage.getItem(COOLDOWN_STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as Record<string, number>;
        const now = Date.now();
        for (const [key, until] of Object.entries(parsed)) {
            if (typeof until === 'number' && until > now) {
                memoryCooldowns.set(key, until);
            }
        }
    } catch {
        // Ignore corrupted or unavailable storage.
    }
}

function persistCooldownsToStorage(): void {
    try {
        if (typeof localStorage === 'undefined') return;
        const now = Date.now();
        const obj: Record<string, number> = {};
        for (const [key, until] of memoryCooldowns.entries()) {
            if (until > now) {
                obj[key] = until;
            } else {
                memoryCooldowns.delete(key);
            }
        }
        localStorage.setItem(COOLDOWN_STORAGE_KEY, JSON.stringify(obj));
    } catch {
        // Ignore storage quota/availability errors.
    }
}

function cooldownKey(provider: string, model: string): string {
    return `${provider}:${model.trim().toLowerCase()}`;
}

export function isModelInCooldown(provider: string, model: string): boolean {
    loadCooldownsFromStorage();
    const key = cooldownKey(provider, model);
    const until = memoryCooldowns.get(key) ?? 0;
    if (until <= Date.now()) {
        if (until > 0) {
            memoryCooldowns.delete(key);
            persistCooldownsToStorage();
        }
        return false;
    }
    return true;
}

export function setModelCooldown(provider: string, model: string, durationMs: number): void {
    if (durationMs <= 0) return;
    loadCooldownsFromStorage();
    memoryCooldowns.set(cooldownKey(provider, model), Date.now() + durationMs);
    persistCooldownsToStorage();
}

export function clearModelCooldowns(): void {
    memoryCooldowns.clear();
    storageLoaded = true;
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem(COOLDOWN_STORAGE_KEY);
        }
    } catch {
        // Ignore storage errors.
    }
}

/**
 * Computes cooldown duration from an API error message.
 * - Removed/unavailable models (404, no longer available, limit: 0): 24h
 * - Timeouts: 2m
 * - Rate limit / quota exhaustion (429, RESOURCE_EXHAUSTED): parsed "retry in ..." or 60s
 */
export function computeCooldownMs(errorMessage: string): number | null {
    if (!errorMessage) return null;
    if (
        errorMessage.includes('HTTP 404') ||
        /no longer available/i.test(errorMessage) ||
        /limit:\s*0\b/i.test(errorMessage)
    ) {
        return 24 * 3600 * 1000;
    }
    if (/^timeout\b/i.test(errorMessage) || /timed out/i.test(errorMessage)) {
        return 120_000;
    }
    if (
        !errorMessage.includes('HTTP 429') &&
        !errorMessage.includes('429') &&
        !/RESOURCE_EXHAUSTED/i.test(errorMessage)
    ) {
        return null;
    }
    const retryMatch = /retry in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec(errorMessage);
    if (retryMatch) {
        const hours = Number.parseInt(retryMatch[1] || '0', 10);
        const minutes = Number.parseInt(retryMatch[2] || '0', 10);
        const seconds = Number.parseFloat(retryMatch[3] || '0');
        const totalMs = Math.ceil((hours * 3600 + minutes * 60 + seconds) * 1000);
        if (totalMs > 0) return totalMs;
    }
    return 60_000;
}

function isNonRetryableError(err: unknown): boolean {
    if (err instanceof Error && err.name === 'AbortError') return true;
    const msg = err instanceof Error ? err.message : String(err ?? '');
    if ((err as { isTruncated?: boolean } | null)?.isTruncated) return true;

    return (
        msg.includes('API Key') ||
        msg.includes('API_KEY_INVALID') ||
        msg.includes('HTTP 401') ||
        msg.includes('HTTP 403') ||
        /\b401\b/.test(msg) ||
        /\b403\b/.test(msg) ||
        /Unauthorized/i.test(msg) ||
        /Forbidden/i.test(msg) ||
        /SAFETY/i.test(msg) ||
        /MAX_TOKENS/i.test(msg) ||
        /not valid/i.test(msg)
    );
}

function isTransientError(msg: string): boolean {
    return (
        msg.includes('429') ||
        msg.includes('503') ||
        msg.includes('500') ||
        /RESOURCE_EXHAUSTED/i.test(msg) ||
        /overload/i.test(msg) ||
        /timeout/i.test(msg)
    );
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
        }
        const timer = setTimeout(() => {
            cleanup();
            resolve();
        }, ms);
        const onAbort = () => {
            cleanup();
            reject(new DOMException('Aborted', 'AbortError'));
        };
        const cleanup = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

async function runWithTimeout<T>(
    fn: (attemptSignal?: AbortSignal) => Promise<T>,
    timeoutMs: number | undefined,
    parentSignal: AbortSignal | undefined,
    modelName: string
): Promise<T> {
    if (!timeoutMs && !parentSignal) {
        return fn(undefined);
    }

    const controller = new AbortController();
    let timedOut = false;

    const onParentAbort = () => {
        controller.abort();
    };
    if (parentSignal) {
        if (parentSignal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    const timer = timeoutMs
        ? setTimeout(() => {
              timedOut = true;
              controller.abort();
          }, timeoutMs)
        : undefined;

    try {
        return await fn(controller.signal);
    } catch (err) {
        if (timedOut) {
            throw new Error(`Timeout (${Math.round((timeoutMs || 0) / 1000)}s) on model ${modelName}`);
        }
        throw err;
    } finally {
        if (timer) clearTimeout(timer);
        parentSignal?.removeEventListener('abort', onParentAbort);
    }
}

/**
 * Higher-Order Function to execute an AI call with automatic model rotation,
 * persistent quota cooldowns, per-attempt timeouts, and fast-fail on non-retryable errors.
 */
export async function withModelRotation<T>(
    provider: 'openai' | 'gemini' | 'claude',
    baseModel: string,
    executeFn: (currentModel: string, attemptSignal?: AbortSignal) => Promise<T>,
    logCallback?: (msg: string) => void,
    options?: ModelRotationOptions
): Promise<T> {
    const fallbackList = options?.modelsOverride ?? modelsByProvider[provider] ?? [];

    const orderedCandidates: string[] = [];
    const pushUnique = (model: string) => {
        const trimmed = model.trim();
        if (trimmed && !orderedCandidates.includes(trimmed)) {
            orderedCandidates.push(trimmed);
        }
    };

    if (baseModel) pushUnique(baseModel);
    for (const fb of fallbackList) pushUnique(fb);

    const availableCandidates = orderedCandidates.filter((m) => !isModelInCooldown(provider, m));
    const maxAttempts = options?.maxAttempts ?? 5;
    const modelsToTry =
        availableCandidates.length > 0
            ? availableCandidates.slice(0, maxAttempts)
            : orderedCandidates.slice(0, 1);

    let lastError: unknown;

    for (let i = 0; i < modelsToTry.length; i++) {
        if (options?.signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        const currentModel = modelsToTry[i];
        try {
            if (i > 0 && logCallback) {
                logCallback(`[Fallback] Switching to ${currentModel}...`);
            }
            return await runWithTimeout(
                (attemptSignal) => executeFn(currentModel, attemptSignal),
                options?.perModelTimeoutMs,
                options?.signal,
                currentModel
            );
        } catch (e: unknown) {
            lastError = e;
            const errMsg = e instanceof Error ? e.message : String(e ?? '');

            options?.onModelFailure?.(currentModel, errMsg);

            if (isNonRetryableError(e)) {
                throw e;
            }

            const cooldownMs = computeCooldownMs(errMsg);
            if (cooldownMs !== null) {
                setModelCooldown(provider, currentModel, cooldownMs);
                if (logCallback) {
                    logCallback(`[Fallback] Cooldown set for ${currentModel} (${Math.round(cooldownMs / 1000)}s).`);
                }
            }

            if (i < modelsToTry.length - 1) {
                const backoffMs = isTransientError(errMsg) ? 600 : 1200;
                if (logCallback) {
                    logCallback(`[Fallback] Failed with ${currentModel} (${errMsg}). Retrying in ${backoffMs}ms...`);
                }
                await delayWithSignal(backoffMs, options?.signal);
            }
        }
    }

    throw lastError instanceof Error
        ? lastError
        : new Error(String(lastError ?? `All ${provider} models failed.`));
}
