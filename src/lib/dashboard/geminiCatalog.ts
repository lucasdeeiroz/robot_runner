import { fetch } from '@/lib/platform/http';
import { getRemoteString } from '@/lib/remoteConfig';

export type GeminiTaskTier = 'fast' | 'balanced' | 'deep';

interface GeminiModelEntry {
    name?: string;
    displayName?: string;
    supportedGenerationMethods?: string[];
}

interface GeminiModelsListResponse {
    models?: GeminiModelEntry[];
    nextPageToken?: string;
}

const CATALOG_TTL_MS = 6 * 3600 * 1000;
const MAX_CATALOG_PAGES = 10;

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const DEFAULT_GEMINI_FALLBACK_MODELS: readonly string[] = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-helium',
];

/**
 * Maps shut-down or deprecated Gemini models to their recommended active replacement.
 */
export const DEPRECATED_GEMINI_MODELS: Readonly<Record<string, string>> = {
    'gemini-1.5-flash': 'gemini-3.5-flash-lite',
    'gemini-1.5-flash-latest': 'gemini-3.5-flash-lite',
    'gemini-1.5-pro': 'gemini-3.8-flash',
    'gemini-1.5-pro-latest': 'gemini-3.8-flash',
    'gemini-2.0-flash': 'gemini-3.6-flash',
    'gemini-2.0-flash-001': 'gemini-3.6-flash',
    'gemini-2.0-flash-lite': 'gemini-3.1-flash-lite',
    'gemini-2.0-flash-lite-001': 'gemini-3.1-flash-lite',
    'gemini-2.0-pro': 'gemini-3.8-flash',
    'gemini-2.5-flash': 'gemini-3.5-flash-lite',
    'gemini-2.5-pro': 'gemini-3.8-flash',
    'gemini-3.5-flash': 'gemini-3.6-flash',
    'gemini-3.7-flash': 'gemini-3.8-flash',
    'gemini-3-pro-preview': 'gemini-3.1-pro-preview',
    'gemini-3.1-flash-lite-preview': 'gemini-3.1-flash-lite',
};

const EXCLUDED_MODEL_TOKENS: readonly string[] = [
    'tts',
    'image',
    'imagen',
    'veo',
    'audio',
    'embedding',
    'robotics',
    'computer-use',
    'customtools',
    'aqa',
    'learnlm',
    'live',
    'transcribe',
    'lyria',
    'genie',
    'omni',
    'decision',
    'nano-banana',
    '-001',
    '-002',
    '-exp',
    '-latest',
];

const NAMED_GEMINI_SCORES: Readonly<Record<string, number>> = {
    'gemini-helium': 7_200,
    'gemini-4-hydrogen': 6_800,
    'gemini-4-neon': 6_600,
    'gemini-4-carbon': 6_400,
    'gemini-4-argon': 6_200,
};

const VERSION_REGEX = /^gemini-(\d+)(?:\.(\d+))?-(.+)$/;

let discoveredModelsCache: string[] = [];
let discoveredGenerateCapableSet: Set<string> = new Set();
let lastCatalogFetchMs = 0;

export function normalizeModelId(modelId: string): string {
    return modelId.trim().replace(/^models\//, '').toLowerCase();
}

export function getDefaultGeminiModel(): string {
    const remote = getRemoteString('default_gemini_model')?.trim();
    if (remote) {
        const normalized = normalizeModelId(remote);
        return DEPRECATED_GEMINI_MODELS[normalized] || normalized;
    }
    return DEFAULT_GEMINI_MODEL;
}

export function isDeprecatedGeminiModel(modelId: string): boolean {
    return normalizeModelId(modelId) in DEPRECATED_GEMINI_MODELS;
}

export function resolveActiveGeminiModel(modelId: string | undefined): string {
    if (!modelId || !modelId.trim()) {
        return getDefaultGeminiModel();
    }
    const normalized = normalizeModelId(modelId);
    return DEPRECATED_GEMINI_MODELS[normalized] || normalized;
}

export function isExcludedNonTextModel(modelId: string): boolean {
    const clean = normalizeModelId(modelId);
    if (!clean.startsWith('gemini-')) return true;
    return EXCLUDED_MODEL_TOKENS.some((token) => clean.includes(token));
}

/**
 * Scores a Gemini model ID for general text generation, favoring active Flash-Lite
 * models for high quota and low latency, followed by modern Flash and Gemini 4 / Helium families.
 * Returns 0 for excluded, deprecated, or legacy (<= 2.0) models.
 */
export function scoreGeminiModel(modelId: string): number {
    const clean = normalizeModelId(modelId);
    if (isExcludedNonTextModel(clean)) return 0;
    if (clean in DEPRECATED_GEMINI_MODELS) return 0;

    if (clean in NAMED_GEMINI_SCORES) {
        return NAMED_GEMINI_SCORES[clean];
    }

    const match = VERSION_REGEX.exec(clean);
    if (!match) return 0;

    const major = Number.parseInt(match[1], 10);
    const minor = match[2] ? Number.parseInt(match[2], 10) : 0;
    const versionNumber = major * 10 + minor;

    // Gemini 2.0 and older are shut down or lack active quotas.
    if (versionNumber < 25) return 0;

    const isLite = clean.includes('flash-lite');
    const isFlash = clean.includes('flash');
    const isPro = clean.includes('pro');
    const isStable = !clean.includes('preview');
    const stabilityBonus = isStable ? 5 : 0;

    if (versionNumber >= 30 && isLite) return 10_000 + versionNumber * 10 + stabilityBonus;
    if (versionNumber >= 25 && isLite) return 8_000 + versionNumber * 10 + stabilityBonus;
    if (versionNumber >= 40) return 6_000 + versionNumber * 10 + stabilityBonus;
    if (versionNumber >= 30 && isFlash && !isLite) return 5_000 + versionNumber * 10 + stabilityBonus;
    if (versionNumber >= 30 && isPro) return 4_000 + versionNumber * 10 + stabilityBonus;
    return 2_000 + versionNumber * 10 + stabilityBonus;
}

export function rankGeminiModels(candidateModels: string[]): string[] {
    const seen = new Set<string>();
    const scored: Array<{ id: string; score: number }> = [];

    for (const raw of candidateModels) {
        const id = normalizeModelId(raw);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const score = scoreGeminiModel(id);
        if (score > 0) {
            scored.push({ id, score });
        }
    }

    return scored
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
        .map((entry) => entry.id);
}

/**
 * Fetches all pages of GET /v1beta/models using pageSize=1000 and nextPageToken,
 * filters for generateContent-capable text models, and caches the ranked catalog for 6 hours.
 */
export async function refreshGeminiModelsCatalog(
    apiKey: string,
    force = false
): Promise<string[]> {
    if (!apiKey) return [...DEFAULT_GEMINI_FALLBACK_MODELS];

    const now = Date.now();
    if (!force && discoveredModelsCache.length > 0 && now - lastCatalogFetchMs < CATALOG_TTL_MS) {
        return [...discoveredModelsCache];
    }

    const generateCapable: string[] = [];
    let pageToken: string | undefined;

    try {
        for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
            const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
            url.searchParams.set('pageSize', '1000');
            if (pageToken) {
                url.searchParams.set('pageToken', pageToken);
            }

            const response = await fetch(url.toString(), {
                method: 'GET',
                headers: {
                    'x-goog-api-key': apiKey,
                },
            });

            if (!response.ok) {
                throw new Error(`Failed to list Gemini models: HTTP ${response.status} ${response.statusText}`);
            }

            const data = (await response.json()) as GeminiModelsListResponse;
            for (const entry of data.models || []) {
                const name = entry.name ? normalizeModelId(entry.name) : '';
                const supportsGenerate =
                    Array.isArray(entry.supportedGenerationMethods) &&
                    entry.supportedGenerationMethods.includes('generateContent');
                if (name && supportsGenerate) {
                    generateCapable.push(name);
                }
            }

            pageToken = data.nextPageToken;
            if (!pageToken) break;
        }

        const ranked = rankGeminiModels(generateCapable);
        if (ranked.length > 0) {
            discoveredGenerateCapableSet = new Set(generateCapable);
            discoveredModelsCache = ranked;
            lastCatalogFetchMs = now;
            return [...ranked];
        }
    } catch (e) {
        console.warn('[GeminiCatalog] Failed to refresh model catalog, using cached/default list:', e);
        if (discoveredModelsCache.length > 0) {
            return [...discoveredModelsCache];
        }
        throw e;
    }

    return [...DEFAULT_GEMINI_FALLBACK_MODELS];
}

export function getGeminiFallbackChain(
    primaryModel?: string,
    tier: GeminiTaskTier = 'balanced'
): string[] {
    const activeCatalog =
        discoveredModelsCache.length > 0
            ? discoveredModelsCache
            : [...DEFAULT_GEMINI_FALLBACK_MODELS];

    const normalizedPrimary = primaryModel ? normalizeModelId(primaryModel) : '';
    const resolvedPrimary = normalizedPrimary
        ? DEPRECATED_GEMINI_MODELS[normalizedPrimary] || normalizedPrimary
        : getDefaultGeminiModel();

    const preferredByTier: readonly string[] =
        tier === 'fast'
            ? ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite']
            : tier === 'deep'
              ? [
                    'gemini-4-hydrogen',
                    'gemini-3.8-flash',
                    'gemini-4-neon',
                    'gemini-4-carbon',
                    'gemini-helium',
                    'gemini-3.6-flash',
                ]
              : activeCatalog;

    const chain: string[] = [];
    const pushUnique = (modelId: string) => {
        if (!modelId || chain.includes(modelId)) return;
        if (discoveredGenerateCapableSet.size > 0 && !discoveredGenerateCapableSet.has(modelId)) {
            return;
        }
        chain.push(modelId);
    };

    if (resolvedPrimary && !isExcludedNonTextModel(resolvedPrimary)) {
        pushUnique(resolvedPrimary);
    }

    for (const model of preferredByTier) pushUnique(model);
    for (const model of activeCatalog) pushUnique(model);
    for (const model of DEFAULT_GEMINI_FALLBACK_MODELS) pushUnique(model);

    return chain.length > 0 ? chain : [...DEFAULT_GEMINI_FALLBACK_MODELS];
}

export function formatGeminiModelDisplayName(modelId: string): string {
    const clean = normalizeModelId(modelId);
    const known: Record<string, string> = {
        'gemini-helium': 'Gemini Helium',
        'gemini-4-neon': 'Gemini 4 Neon',
        'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
        'gemini-4-carbon': 'Gemini 4 Carbon',
        'gemini-4-argon': 'Gemini 4 Argon',
        'gemini-3.8-flash': 'Gemini 3.8 Flash',
        'gemini-3.6-flash': 'Gemini 3.6 Flash',
        'gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite',
        'gemini-3.1-flash-lite': 'Gemini 3.1 Flash Lite',
        'gemini-3.1-pro-preview': 'Gemini 3.1 Pro',
        'gemini-3-flash-preview': 'Gemini 3 Flash',
        'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
    };
    if (known[clean]) return known[clean];

    return clean
        .split('-')
        .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
        .join(' ');
}

export function clearGeminiCatalogCache(): void {
    discoveredModelsCache = [];
    discoveredGenerateCapableSet = new Set();
    lastCatalogFetchMs = 0;
}
