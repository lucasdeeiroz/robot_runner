/**
 * Pure three-way merge logic for account sync. Has no Firebase/React dependency.
 *
 * `base` is the last state known to be identical on this device and in the cloud. Comparing both
 * sides against it tells who changed what, so concurrent edits to different settings are all kept.
 */
export type Json = Record<string, unknown>;

export interface SyncProfile {
    name: string;
    settings: Json;
}

export interface RemoteProfile {
    rev: string;
    deleted: boolean;
    /** Null only for deleted profiles */
    data: SyncProfile | null;
    /** Written by an app version that does not sync logos: their absence does not mean removal */
    logosUnknown?: boolean;
}

export interface BaseProfile {
    rev: string;
    data: SyncProfile;
}

/** Fields that only make sense on one device or in one session */
const LOCAL_ONLY_PATHS: string[][] = [
    ['paths'],
    ['customAdbPath'],
    ['zoomFactor'],
    ['aiSessionId'],
    ['aiChatEnabled'],
    ['aiTestModeEnabled'],
];

/** Credentials never leave the device: Firestore would hold them in plain text */
export const SECRET_PATHS: string[][] = [
    ['geminiApiKey'],
    ['claudeApiKey'],
    ['openaiApiKey'],
    ['antigravityApiKey'],
    ['claudeCodeToken'],
    ['tools', 'ngrokToken'],
    ['azureDevOps', 'pat'],
    ['jira', 'apiToken'],
    ['testLink', 'devKey'],
    ['webhooks', 'slackUrl'],
    ['webhooks', 'teamsUrl'],
];

/** Not encrypted locally, but may carry credentials (auth headers, tokens in the URL) */
const SENSITIVE_PATHS: string[][] = [
    ['telemetryWebhooks', 'headers'],
    ['telemetryWebhooks', 'endpointUrl'],
];

const EXCLUDED_PATHS = [...LOCAL_ONLY_PATHS, ...SECRET_PATHS, ...SENSITIVE_PATHS];

export const LOGO_KEYS = ['customLogoLight', 'customLogoDark'] as const;

/** Firestore documents hold up to 1 MiB, shared by both logos and the settings */
const MAX_LOGO_LENGTH = 300_000;

/** Choices made during onboarding: a profile that only differs in these was not really customized */
const ONBOARDING_KEYS = [
    'language', 'theme', 'primaryColor', 'usageMode', 'explorerPlatform', 'automationFramework',
];

/** Legacy logos are file paths, which mean nothing on another device */
const isSyncableLogo = (value: unknown): boolean =>
    typeof value === 'string' && value.startsWith('data:image/') && value.length <= MAX_LOGO_LENGTH;

const isObject = (value: unknown): value is Json =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

function getParent(root: Json, path: string[]): Json | null {
    let node: unknown = root;
    for (const key of path.slice(0, -1)) {
        if (!isObject(node)) return null;
        node = node[key];
    }
    return isObject(node) ? node : null;
}

/** JSON with sorted keys, so equal content always yields the same string */
function stableStringify(value: unknown): string {
    return JSON.stringify(value, (_key, val: unknown) =>
        isObject(val)
            ? Object.keys(val).sort().reduce<Json>((acc, key) => { acc[key] = val[key]; return acc; }, {})
            : val
    ) ?? 'undefined';
}

export const isSame = (a: unknown, b: unknown): boolean => stableStringify(a) === stableStringify(b);

/** Returns a plain-JSON copy of the settings holding only what may be uploaded */
export function toSyncableSettings(settings: object): Json {
    const copy = JSON.parse(JSON.stringify(settings)) as Json;
    for (const path of EXCLUDED_PATHS) {
        const parent = getParent(copy, path);
        if (parent) delete parent[path[path.length - 1]];
    }
    for (const key of LOGO_KEYS) {
        if (!isSyncableLogo(copy[key])) delete copy[key];
    }
    return copy;
}

function pickLogos(settings: Json): Json {
    return Object.fromEntries(LOGO_KEYS.filter(key => settings[key] !== undefined).map(key => [key, settings[key]]));
}

/** True when the profile holds nothing worth keeping over another version of it */
function isUntouched(profile: SyncProfile, pristine: SyncProfile): boolean {
    const settings = { ...profile.settings };
    for (const key of ONBOARDING_KEYS) settings[key] = pristine.settings[key];
    return isSame({ ...profile, settings }, pristine);
}

/** Applies synced settings over the full local ones, keeping this device's excluded fields */
export function applySyncedSettings<T extends object>(local: T, synced: Json): T {
    // Remote content is filtered as well, so it can never overwrite secrets or local paths
    const incoming = toSyncableSettings(synced);
    const result: Json = { ...(local as Json), ...incoming };
    for (const key of LOGO_KEYS) {
        // A logo missing from the synced data was removed, unless this one could never be uploaded
        if (incoming[key] === undefined && isSyncableLogo(result[key])) delete result[key];
    }
    for (const path of EXCLUDED_PATHS) {
        const source = getParent(local as Json, path);
        const target = getParent(result, path);
        const key = path[path.length - 1];
        if (source && target && source[key] !== undefined) target[key] = source[key];
    }
    return result as T;
}

/** Field-level three-way merge. Arrays are atomic; a field changed on both sides keeps the local value. */
export function mergeThreeWay(base: unknown, local: unknown, remote: unknown): unknown {
    if (isSame(local, base)) return remote;
    if (isSame(remote, base) || isSame(local, remote)) return local;
    if (!isObject(local) || !isObject(remote)) return local;

    const baseObject = isObject(base) ? base : {};
    const merged: Json = {};
    for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
        const value = mergeThreeWay(baseObject[key], local[key], remote[key]);
        if (value !== undefined) merged[key] = value;
    }
    return merged;
}

export interface PullResult {
    profiles: Record<string, SyncProfile>;
    base: Record<string, BaseProfile>;
    /** First sync conflicts: maps the id of the kept local copy to the profile it came from */
    copies: Record<string, string>;
}

/** Brings remote changes into the local profiles. Never uploads anything. */
export function pullProfiles(
    local: Record<string, SyncProfile>,
    remote: Record<string, RemoteProfile>,
    base: Record<string, BaseProfile>,
    pristine: SyncProfile,
    createId: () => string,
): PullResult {
    const profiles = { ...local };
    const nextBase = { ...base };
    const copies: PullResult['copies'] = {};

    for (const [id, cloud] of Object.entries(remote)) {
        const mine = local[id];
        const known = base[id];

        if (cloud.deleted || !cloud.data) {
            // Deleted elsewhere: follow it, unless it was edited here meanwhile
            if (mine && known && isSame(mine, known.data)) delete profiles[id];
            delete nextBase[id];
            continue;
        }

        // An app version unaware of logos may have recorded this same revision without them
        const missedLogos = known !== undefined && !cloud.logosUnknown
            && !isSame(pickLogos(known.data.settings), pickLogos(cloud.data.settings));
        if (known?.rev === cloud.rev && !missedLogos) continue; // Local edits/deletions are pushed later

        const logoSource = known?.data ?? mine;
        const incoming = cloud.logosUnknown && logoSource
            ? { ...cloud.data, settings: { ...cloud.data.settings, ...pickLogos(logoSource.settings) } }
            : cloud.data;

        if (!mine) {
            profiles[id] = incoming;
        } else if (known) {
            profiles[id] = mergeThreeWay(known.data, mine, incoming) as SyncProfile;
        } else if (isSame(mine, incoming) || isUntouched(mine, pristine)) {
            profiles[id] = incoming;
        } else if (!isUntouched(cloud.data, pristine)) {
            // Both sides were customized before ever syncing: keep the two versions
            const copyId = createId();
            copies[copyId] = id;
            profiles[copyId] = { ...mine, name: `${mine.name} (local)` };
            profiles[id] = incoming;
        }
        // Logos filled in above stay out of the base, so they are uploaded again
        nextBase[id] = { rev: cloud.rev, data: cloud.data };
    }

    return { profiles, base: nextBase, copies };
}

export type PushOperation =
    | { id: string; type: 'save'; data: SyncProfile }
    | { id: string; type: 'delete' };

/** Lists what must be uploaded for the cloud to match the local profiles */
export function planPush(
    local: Record<string, SyncProfile>,
    base: Record<string, BaseProfile>,
): PushOperation[] {
    const operations: PushOperation[] = [];
    for (const [id, data] of Object.entries(local)) {
        if (!base[id] || !isSame(data, base[id].data)) operations.push({ id, type: 'save', data });
    }
    for (const id of Object.keys(base)) {
        if (!local[id]) operations.push({ id, type: 'delete' });
    }
    return operations;
}

/**
 * Detects that local settings were lost (cleared storage, failed load) while sync metadata survived.
 * Trusting the metadata would then upload defaults and delete every cloud profile.
 */
export function isLocalStoreReset(
    local: Record<string, SyncProfile>,
    base: Record<string, BaseProfile>,
    pristine: SyncProfile,
): boolean {
    const profiles = Object.values(local);
    if (profiles.length !== 1 || !isUntouched(profiles[0], pristine)) return false;
    return Object.values(base).some(known => !isUntouched(known.data, pristine));
}
