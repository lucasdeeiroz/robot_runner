import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useAuth } from '@/lib/authStore';
import { db } from '@/lib/firebase';
import { getDefaultSettings, useSettings, type Profile } from '@/lib/settings';
import {
    applySyncedSettings, isLocalStoreReset, isSame, mergeThreeWay, planPush, pullProfiles, toSyncableSettings,
    type BaseProfile, type Json, type RemoteProfile, type SyncProfile,
} from './merge';
import { readPreferences, writePreferences } from './preferences';
import {
    deleteProfile, savePreferences, saveProfile, StaleRevisionError, watchPreferences, watchProfiles,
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

function loadMetadata(): SyncMetadata | null {
    try {
        const parsed = JSON.parse(localStorage.getItem(METADATA_KEY) ?? 'null') as SyncMetadata | null;
        return parsed?.uid && parsed.profiles ? parsed : null;
    } catch {
        return null;
    }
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
    const { profiles, hasHydrated, replaceProfiles } = useSettings();
    const uid = user?.uid ?? null;

    const [enabled, setEnabledState] = useState(() => localStorage.getItem(ENABLED_KEY) !== 'false');
    const [activity, setActivity] = useState<'syncing' | 'synced' | 'error' | 'account_changed'>('syncing');
    const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
    const [session, setSession] = useState(0); // Bumped to restart the listeners

    const profilesRef = useRef(profiles);
    const replaceProfilesRef = useRef(replaceProfiles);
    useLayoutEffect(() => {
        profilesRef.current = profiles;
        replaceProfilesRef.current = replaceProfiles;
    });

    const requestSyncRef = useRef<() => void>(() => undefined);

    useEffect(() => {
        if (!uid || !db || !enabled || !hasHydrated) return;
        const firestore = db;

        const pristine = toSyncProfile(createPristineProfile());
        let metadata: SyncMetadata = loadMetadata() ?? { uid, profiles: {}, preferences: null };
        if (metadata.uid !== uid) {
            setActivity('account_changed');
            return;
        }
        if (isLocalStoreReset(toSyncProfiles(profilesRef.current), metadata.profiles, pristine)) {
            metadata = { uid, profiles: {}, preferences: null };
        }

        let active = true;
        let running = false;
        let rerun = false;
        // Undefined until the first server snapshot arrives
        let remoteProfiles: Record<string, RemoteProfile> | undefined;
        let remotePreferences: RemotePreferences | null | undefined;
        setActivity('syncing');

        const persistMetadata = () => localStorage.setItem(METADATA_KEY, JSON.stringify(metadata));

        const fail = (error: unknown) => {
            if (!active) return;
            console.error('[CloudSync] Sync failed:', error);
            setActivity('error');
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
                await replaceProfilesRef.current(next);
            }

            if (cloudPreferences && cloudPreferences.rev !== metadata.preferences?.rev) {
                const mine = readPreferences();
                const base = metadata.preferences?.values;
                // On the first sync the cloud wins, and keys that only exist here are kept
                writePreferences(base
                    ? mergeThreeWay(base, mine, cloudPreferences.values) as Json
                    : { ...mine, ...cloudPreferences.values });
            }

            // Saved last: if the app closes midway, the merge simply runs again
            metadata = { uid, profiles: result.base, preferences: cloudPreferences ?? metadata.preferences };
            if (active) persistMetadata();
        };

        const push = async (cloud: Record<string, RemoteProfile>, cloudPreferences: RemotePreferences | null) => {
            for (const operation of planPush(toSyncProfiles(profilesRef.current), metadata.profiles)) {
                if (!active) return;
                const expectedRev = cloud[operation.id]?.rev ?? null;
                if (operation.type === 'save') {
                    const rev = await saveProfile(firestore, uid, operation.id, expectedRev, operation.data);
                    metadata.profiles[operation.id] = { rev, data: operation.data };
                    cloud[operation.id] = { rev, deleted: false, data: operation.data };
                } else {
                    const rev = await deleteProfile(firestore, uid, operation.id, expectedRev);
                    delete metadata.profiles[operation.id];
                    cloud[operation.id] = { rev, deleted: true, data: null };
                }
                if (active) persistMetadata();
            }

            const values = readPreferences();
            if (active && !isSame(values, metadata.preferences?.values ?? {})) {
                const rev = await savePreferences(firestore, uid, cloudPreferences?.rev ?? null, values);
                metadata.preferences = { rev, values };
                remotePreferences = metadata.preferences;
                if (active) persistMetadata();
            }
        };

        const sync = async () => {
            if (!active || !remoteProfiles || remotePreferences === undefined) return;
            if (running) {
                rerun = true;
                return;
            }
            running = true;
            rerun = false;
            try {
                setActivity('syncing');
                const cloud = remoteProfiles;
                const cloudPreferences = remotePreferences;
                await pull(cloud, cloudPreferences);
                await push(cloud, cloudPreferences);
                if (active) {
                    setActivity('synced');
                    setLastSyncedAt(new Date());
                }
            } catch (error) {
                // Another device wrote first: its snapshot is on the way and triggers a new merge
                if (!(error instanceof StaleRevisionError)) fail(error);
            } finally {
                running = false;
                if (rerun) void sync();
            }
        };

        let pushTimer: ReturnType<typeof setTimeout> | undefined;
        requestSyncRef.current = () => {
            clearTimeout(pushTimer);
            pushTimer = setTimeout(() => void sync(), PUSH_DELAY_MS);
        };

        const stopProfiles = watchProfiles(firestore, uid, data => { remoteProfiles = data; void sync(); }, fail);
        const stopPreferences = watchPreferences(firestore, uid, data => { remotePreferences = data; void sync(); }, fail);

        // Tool preferences are written straight to localStorage, which has no same-tab change event
        const preferencesTimer = setInterval(() => {
            if (!isSame(readPreferences(), metadata.preferences?.values ?? {})) void sync();
        }, PREFERENCES_POLL_MS);
        const handleOnline = () => void sync();
        window.addEventListener('online', handleOnline);

        return () => {
            active = false;
            clearTimeout(pushTimer);
            clearInterval(preferencesTimer);
            window.removeEventListener('online', handleOnline);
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
                await replaceProfilesRef.current(pristineProfiles);
                writePreferences({});
            }
            localStorage.removeItem(METADATA_KEY);
            setSession(current => current + 1);
        })();
    }, []);

    const status: CloudSyncStatus = !uid || !db ? 'signed_out' : !enabled ? 'disabled' : activity;

    const value = useMemo(
        () => ({ status, enabled, lastSyncedAt, setEnabled, retry, resolveAccountChange }),
        [status, enabled, lastSyncedAt, setEnabled, retry, resolveAccountChange],
    );
    return <CloudSyncContext.Provider value={value}>{children}</CloudSyncContext.Provider>;
}

export function useCloudSync(): CloudSyncContextType {
    const context = useContext(CloudSyncContext);
    if (!context) throw new Error('useCloudSync must be used within a CloudSyncProvider');
    return context;
}
