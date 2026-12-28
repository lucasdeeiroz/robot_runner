import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useAuth } from '@/lib/authStore';
import { db } from '@/lib/firebase';
import { getDefaultSettings, useSettings, type Profile } from '@/lib/settings';
import {
    applySyncedSettings, isLocalStoreReset, isSame, mergePreferences, normalizeBase, planPush, pullProfiles, toSyncableSettings,
    type BaseProfile, type RemoteProfile, type SyncProfile,
} from './merge';
import { HISTORY_SINCE_KEY } from '@/lib/testHistorySync';
import { readPreferences, writePreferences } from './preferences';
import {
    deleteProfile, ProfileTooLargeError, savePreferences, saveProfile, StaleRevisionError, watchPreferences, watchProfiles,
    type RemotePreferences,
} from './remote';

export type CloudSyncStatus =
    | 'signed_out'
    | 'disabled'
    | 'syncing'
    | 'synced'
    | 'error'
    /** This device holds data synced with another account; the user must choose what to do */
    | 'account_changed';

interface CloudSyncContextType {
    status: CloudSyncStatus;
    enabled: boolean;
    lastSyncedAt: Date | null;
    /** Name of the profile that does not fit in the cloud, when that is the error */
    oversizedProfile: string | null;
    setEnabled: (enabled: boolean) => void;
    retry: () => void;
    resolveAccountChange: (choice: 'merge' | 'replace') => void;
}

/** State shared with the cloud at the last successful sync */
interface SyncMetadata {
    uid: string;
    profiles: Record<string, BaseProfile>;
    preferences: RemotePreferences | null;
}

const METADATA_KEY = 'cloud_sync_metadata';
const ENABLED_KEY = 'cloud_sync_enabled';
const PUSH_DELAY_MS = 1500;
const PREFERENCES_POLL_MS = 10000;
const RECONNECT_MIN_MS = 15000;
const RECONNECT_MAX_MS = 300000;

/**
 * The portable and installed apps may share localStorage but never settings. With shared metadata, one
 * of them would read the other's profiles as deleted, so each settings file has its own.
 */
const metadataKey = (storeId: string) => `${METADATA_KEY}:${storeId}`;

function loadMetadata(storeId: string): SyncMetadata | null {
    try {
        const key = metadataKey(storeId);
        const legacy = localStorage.getItem(METADATA_KEY);
        if (legacy !== null) {
            if (localStorage.getItem(key) === null) localStorage.setItem(key, legacy);
            localStorage.removeItem(METADATA_KEY);
        }
        const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as SyncMetadata | null;
        return parsed?.uid && parsed.profiles ? { ...parsed, profiles: normalizeBase(parsed.profiles) } : null;
    } catch {
        return null;
    }
}

/** Follows this device's own writes from the revision in a snapshot to the newest one */
function latest<T extends { rev: string }>(replaced: Map<string, T>, value: T): T {
    let current = value;
    for (let next = replaced.get(current.rev); next; next = replaced.get(current.rev)) current = next;
    return current;
}

const toSyncProfile = (profile: Profile): SyncProfile => ({
    name: profile.name,
    settings: toSyncableSettings(profile.settings),
});

const toSyncProfiles = (profiles: Profile[]): Record<string, SyncProfile> =>
    Object.fromEntries(profiles.map(profile => [profile.id, toSyncProfile(profile)]));

const createPristineProfile = (): Profile => ({ id: 'default', name: 'Default', settings: getDefaultSettings() });

const CloudSyncContext = createContext<CloudSyncContextType | undefined>(undefined);

export function CloudSyncProvider({ children }: { children: ReactNode }) {
    const { user } = useAuth();
    const { profiles, hasHydrated, replaceProfiles, ensureSaved, getStoreId } = useSettings();
    const uid = user?.uid ?? null;

    const [enabled, setEnabledState] = useState(() => localStorage.getItem(ENABLED_KEY) !== 'false');
    const [activity, setActivity] = useState<'syncing' | 'synced' | 'error' | 'account_changed'>('syncing');
    const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
    const [oversizedProfile, setOversizedProfile] = useState<string | null>(null);
    const [session, setSession] = useState(0); // Bumped to restart the listeners
    const reconnectDelayRef = useRef(RECONNECT_MIN_MS);

    const profilesRef = useRef(profiles);
    const storeRef = useRef({ replaceProfiles, ensureSaved, getStoreId });
    useLayoutEffect(() => {
        profilesRef.current = profiles;
        storeRef.current = { replaceProfiles, ensureSaved, getStoreId };
    });

    const requestSyncRef = useRef<() => void>(() => undefined);

    useEffect(() => {
        if (!uid || !db || !enabled || !hasHydrated) return;
        const firestore = db;

        const pristine = toSyncProfile(createPristineProfile());
        const storeId = storeRef.current.getStoreId();
        const emptyMetadata = (): SyncMetadata => ({ uid, profiles: {}, preferences: null });
        let metadata: SyncMetadata = loadMetadata(storeId) ?? emptyMetadata();
        if (metadata.uid !== uid) {
            setActivity('account_changed');
            return;
        }
        if (isLocalStoreReset(toSyncProfiles(profilesRef.current), metadata.profiles, pristine)) {
            metadata = emptyMetadata();
        }

        let active = true;
        let running = false;
        let rerun = false;
        // Undefined until the first server snapshot arrives
        let remoteProfiles: Record<string, RemoteProfile> | undefined;
        let remotePreferences: RemotePreferences | null | undefined;
        let disconnected = false;
        let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
        // What this device wrote, by the revision it replaced: a snapshot taken before the write may
        // arrive after it and must not undo it
        const replacedProfiles = new Map<string, RemoteProfile>();
        const replacedPreferences = new Map<string, RemotePreferences>();
        setActivity('syncing');

        const persistMetadata = () => localStorage.setItem(metadataKey(storeId), JSON.stringify(metadata));

        const fail = (error: unknown) => {
            if (!active) return;
            console.error('[CloudSync] Sync failed:', error);
            setOversizedProfile(error instanceof ProfileTooLargeError ? error.profileName : null);
            setActivity('error');
        };

        // Firestore never revives a listener after an error, so all of them are created again
        const handleListenerError = (error: unknown) => {
            if (!active || disconnected) return;
            disconnected = true;
            fail(error);
            reconnectTimer = setTimeout(() => setSession(current => current + 1), reconnectDelayRef.current);
            reconnectDelayRef.current = Math.min(reconnectDelayRef.current * 2, RECONNECT_MAX_MS);
        };

        const pull = async (cloud: Record<string, RemoteProfile>, cloudPreferences: RemotePreferences | null) => {
            const current = profilesRef.current;
            const local = toSyncProfiles(current);
            const result = pullProfiles(local, cloud, metadata.profiles, pristine, uuidv4);

            // The app always needs one profile, even when all of them were deleted elsewhere
            if (Object.keys(result.profiles).length === 0) result.profiles.default = pristine;

            if (!isSame(result.profiles, local)) {
                const currentById = new Map(current.map(profile => [profile.id, profile]));
                const next = Object.entries(result.profiles).map(([id, synced]): Profile => {
                    // A conflict copy keeps the paths and secrets of the profile it came from
                    const source = currentById.get(result.copies[id] ?? id);
                    return {
                        id,
                        name: synced.name,
                        settings: applySyncedSettings(source?.settings ?? getDefaultSettings(), synced.settings),
                    };
                });
                // The next render only comes later; the push below must already see what was applied
                profilesRef.current = next;
                await storeRef.current.replaceProfiles(next);
            }

            if (cloudPreferences && cloudPreferences.rev !== metadata.preferences?.rev) {
                writePreferences(mergePreferences(metadata.preferences?.values, readPreferences(), cloudPreferences.values));
            }

            // Saved last, and only once the profiles are on disk: metadata ahead of them would make the
            // next start upload old values and delete cloud profiles that were never saved here
            await storeRef.current.ensureSaved();
            metadata = { uid, profiles: result.base, preferences: cloudPreferences ?? metadata.preferences };
            if (active) persistMetadata();
        };

        const push = async (cloud: Record<string, RemoteProfile>, cloudPreferences: RemotePreferences | null) => {
            const local = toSyncProfiles(profilesRef.current);
            await storeRef.current.ensureSaved();

            const errors: unknown[] = [];
            for (const operation of planPush(local, metadata.profiles)) {
                if (!active) return;
                const expectedRev = cloud[operation.id]?.rev ?? null;
                try {
                    if (operation.type === 'save') {
                        const rev = await saveProfile(firestore, uid, operation.id, expectedRev, operation.data);
                        metadata.profiles[operation.id] = { rev, data: operation.data };
                        cloud[operation.id] = { rev, deleted: false, data: operation.data };
                    } else {
                        const rev = await deleteProfile(firestore, uid, operation.id, expectedRev);
                        delete metadata.profiles[operation.id];
                        cloud[operation.id] = { rev, deleted: true, data: null };
                    }
                } catch (error) {
                    errors.push(error); // One rejected profile must not hold back the others
                    continue;
                }
                if (expectedRev !== null) replacedProfiles.set(expectedRev, cloud[operation.id]);
                else if (remoteProfiles) remoteProfiles[operation.id] = cloud[operation.id];
                if (active) persistMetadata();
            }

            const values = readPreferences();
            if (active && !isSame(values, metadata.preferences?.values ?? {})) {
                const expectedRev = cloudPreferences?.rev ?? null;
                const rev = await savePreferences(firestore, uid, expectedRev, values);
                metadata.preferences = { rev, values };
                if (expectedRev !== null) replacedPreferences.set(expectedRev, metadata.preferences);
                else remotePreferences ??= metadata.preferences;
                if (active) persistMetadata();
            }

            if (errors.length > 0) throw errors.find(error => !(error instanceof StaleRevisionError)) ?? errors[0];
        };

        const sync = async () => {
            if (!active || disconnected || !remoteProfiles || remotePreferences === undefined) return;
            if (running) {
                rerun = true;
                return;
            }
            running = true;
            rerun = false;
            try {
                setActivity('syncing');
                const cloud = Object.fromEntries(Object.entries(remoteProfiles)
                    .map(([id, profile]) => [id, latest(replacedProfiles, profile)]));
                const cloudPreferences = remotePreferences && latest(replacedPreferences, remotePreferences);
                await pull(cloud, cloudPreferences);
                await push(cloud, cloudPreferences);
                if (active && !disconnected) {
                    reconnectDelayRef.current = RECONNECT_MIN_MS;
                    setOversizedProfile(null);
                    setActivity('synced');
                    setLastSyncedAt(new Date());
                }
            } catch (error) {
                // Another device wrote first: its snapshot is on the way and triggers a new merge.
                // Schedule a fallback sync in case the snapshot already passed or does not re-fire.
                if (error instanceof StaleRevisionError) {
                    if (active && !disconnected && !rerun) {
                        clearTimeout(staleRetryTimer);
                        staleRetryTimer = setTimeout(() => void sync(), 5000);
                    }
                } else {
                    fail(error);
                }
            } finally {
                running = false;
                if (rerun) void sync();
            }
        };

        let pushTimer: ReturnType<typeof setTimeout> | undefined;
        let staleRetryTimer: ReturnType<typeof setTimeout> | undefined;
        requestSyncRef.current = () => {
            clearTimeout(pushTimer);
            pushTimer = setTimeout(() => void sync(), PUSH_DELAY_MS);
        };

        const stopProfiles = watchProfiles(firestore, uid, data => {
            remoteProfiles = data;
            void sync();
        }, handleListenerError);
        const stopPreferences = watchPreferences(firestore, uid, data => {
            remotePreferences = data;
            void sync();
        }, handleListenerError);

        // Tool preferences are written straight to localStorage, which has no same-tab change event
        const preferencesTimer = setInterval(() => {
            if (!isSame(readPreferences(), metadata.preferences?.values ?? {})) void sync();
        }, PREFERENCES_POLL_MS);
        const handleOnline = () => void sync();
        const handleStorage = (event: StorageEvent) => {
            if (event.key !== metadataKey(storeId) || !event.newValue) return;
            const reloaded = loadMetadata(storeId);
            if (!reloaded) return;
            if (reloaded.uid !== uid) {
                setSession(current => current + 1);
                return;
            }
            metadata = reloaded;
        };
        window.addEventListener('online', handleOnline);
        window.addEventListener('storage', handleStorage);

        return () => {
            active = false;
            clearTimeout(pushTimer);
            clearTimeout(staleRetryTimer);
            clearTimeout(reconnectTimer);
            clearInterval(preferencesTimer);
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('storage', handleStorage);
            requestSyncRef.current = () => undefined;
            stopProfiles();
            stopPreferences();
        };
    }, [uid, enabled, hasHydrated, session]);

    useEffect(() => {
        requestSyncRef.current();
    }, [profiles]);

    const setEnabled = useCallback((next: boolean) => {
        localStorage.setItem(ENABLED_KEY, String(next));
        setEnabledState(next);
    }, []);

    const retry = useCallback(() => setSession(current => current + 1), []);

    const resolveAccountChange = useCallback((choice: 'merge' | 'replace') => {
        void (async () => {
            if (choice === 'replace') {
                const pristineProfiles = [createPristineProfile()];
                profilesRef.current = pristineProfiles;
                await storeRef.current.replaceProfiles(pristineProfiles);
                writePreferences({});
                // Logs on this device belong to the previous account
                localStorage.setItem(HISTORY_SINCE_KEY, new Date().toISOString());
            }
            localStorage.removeItem(metadataKey(storeRef.current.getStoreId()));
            setSession(current => current + 1);
        })().catch(error => console.error('[CloudSync] Could not switch accounts:', error));
    }, []);

    const status: CloudSyncStatus = !uid || !db ? 'signed_out' : !enabled ? 'disabled' : activity;

    const value = useMemo(
        () => ({ status, enabled, lastSyncedAt, oversizedProfile, setEnabled, retry, resolveAccountChange }),
        [status, enabled, lastSyncedAt, oversizedProfile, setEnabled, retry, resolveAccountChange],
    );
    return <CloudSyncContext.Provider value={value}>{children}</CloudSyncContext.Provider>;
}

export function useCloudSync(): CloudSyncContextType {
    const context = useContext(CloudSyncContext);
    if (!context) throw new Error('useCloudSync must be used within a CloudSyncProvider');
    return context;
}
