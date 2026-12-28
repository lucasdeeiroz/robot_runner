import {
    collection, doc, onSnapshot, runTransaction, serverTimestamp,
    type DocumentData, type Firestore, type Unsubscribe,
} from 'firebase/firestore';
import { LOGO_KEYS, type Json, type RemoteProfile, type SyncProfile } from './merge';

// Settings are stored as a JSON string: it keeps arbitrary keys valid and drops `undefined` values,
// which Firestore maps reject. Logos have their own field so that app versions unaware of them, which
// rewrite the document without it, are not mistaken for a logo removal.

export interface RemotePreferences {
    rev: string;
    values: Json;
}

/** The cloud copy changed since it was last read; the snapshot listener delivers the new one */
export class StaleRevisionError extends Error {}

/** The profile does not fit in a Firestore document */
export class ProfileTooLargeError extends Error {
    constructor(readonly profileName: string) {
        super(`Profile "${profileName}" is too large to sync`);
    }
}

// The limit is 1 MiB; the margin covers field names and metadata
const MAX_PROFILE_BYTES = 1_000_000;

const profilesPath = (uid: string) => `users/${uid}/profiles`;
const preferencesPath = (uid: string) => `users/${uid}/sync/preferences`;

function parseProfile(data: DocumentData): RemoteProfile {
    const rev = String(data.rev ?? '');
    if (data.deleted === true) return { rev, deleted: true, data: null };
    let settings: Json;
    try {
        const parsed = JSON.parse(data.settings) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Not an object');
        settings = { ...parsed as Json, ...(data.logos as Json | undefined) };
    } catch (error) {
        // One broken document must not stop the other profiles
        console.error('[CloudSync] Unreadable profile:', error);
        return { rev, deleted: false, data: null, invalid: true };
    }
    return { rev, deleted: false, data: { name: String(data.name), settings }, logosUnknown: !data.logos };
}

export function watchProfiles(
    db: Firestore,
    uid: string,
    onData: (profiles: Record<string, RemoteProfile>) => void,
    onError: (error: unknown) => void,
): Unsubscribe {
    // Metadata changes are included so a cached (offline) snapshot is followed by the server one
    return onSnapshot(collection(db, profilesPath(uid)), { includeMetadataChanges: true }, snapshot => {
        if (snapshot.metadata.fromCache) return;
        onData(Object.fromEntries(snapshot.docs.map(item => [item.id, parseProfile(item.data())])));
    }, onError);
}

export function watchPreferences(
    db: Firestore,
    uid: string,
    onData: (preferences: RemotePreferences | null) => void,
    onError: (error: unknown) => void,
): Unsubscribe {
    return onSnapshot(doc(db, preferencesPath(uid)), { includeMetadataChanges: true }, snapshot => {
        if (snapshot.metadata.fromCache) return;
        const data = snapshot.data();
        onData(data ? { rev: String(data.rev ?? ''), values: (data.values ?? {}) as Json } : null);
    }, onError);
}

/** Writes only if the cloud copy is still the one this device last saw. Returns the new revision. */
async function writeIfCurrent(db: Firestore, path: string, expectedRev: string | null, data: DocumentData): Promise<string> {
    const rev = crypto.randomUUID();
    const reference = doc(db, path);
    await runTransaction(db, async transaction => {
        const current = await transaction.get(reference);
        const currentRev = current.exists() ? String(current.data().rev ?? '') : null;
        if (currentRev !== expectedRev) throw new StaleRevisionError();
        transaction.set(reference, { ...data, rev, updatedAt: serverTimestamp() });
    });
    return rev;
}

export async function saveProfile(db: Firestore, uid: string, id: string, expectedRev: string | null, profile: SyncProfile) {
    if (new TextEncoder().encode(JSON.stringify(profile)).length > MAX_PROFILE_BYTES) {
        throw new ProfileTooLargeError(profile.name);
    }
    const settings = { ...profile.settings };
    const logos: Json = {};
    for (const key of LOGO_KEYS) {
        if (settings[key] !== undefined) logos[key] = settings[key];
        delete settings[key];
    }
    return writeIfCurrent(db, `${profilesPath(uid)}/${id}`, expectedRev, {
        name: profile.name,
        settings: JSON.stringify(settings),
        logos,
        deleted: false,
    });
}

/** Leaves a tombstone so other devices can tell a deletion from a profile not uploaded yet */
export const deleteProfile = (db: Firestore, uid: string, id: string, expectedRev: string | null) =>
    writeIfCurrent(db, `${profilesPath(uid)}/${id}`, expectedRev, { deleted: true });

export const savePreferences = (db: Firestore, uid: string, expectedRev: string | null, values: Json) =>
    writeIfCurrent(db, preferencesPath(uid), expectedRev, { values });
