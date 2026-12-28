import { isSame } from './cloudSync/merge';

interface ImportableProfile {
    id: string;
    name: string;
    settings: object;
}

interface ProfileStore<P extends ImportableProfile> {
    activeProfileId: string;
    profiles: Record<string, P>;
}

function uniqueName(name: string, taken: Set<string>): string {
    let candidate = name;
    for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${name} (${suffix})`;
    return candidate;
}

/**
 * Adds the imported profiles to the current ones and activates the imported selection.
 * Nothing is overwritten: an id or name already in use gets a new one, and identical profiles are reused.
 */
export function addImportedProfiles<P extends ImportableProfile, S extends ProfileStore<P>>(
    current: S,
    imported: ProfileStore<P>,
    createId: () => string,
): S {
    const profiles = { ...current.profiles };
    const names = new Set(Object.values(profiles).map(profile => profile.name));
    let activeProfileId = current.activeProfileId;

    for (const [importedId, profile] of Object.entries(imported.profiles)) {
        let id = importedId;
        if (!profiles[id] || !isSame(profiles[id], profile)) {
            if (profiles[id]) id = createId();
            const name = uniqueName(profile.name, names);
            names.add(name);
            profiles[id] = { ...profile, id, name };
        }
        if (importedId === imported.activeProfileId) activeProfileId = id;
    }
    return { ...current, activeProfileId, profiles };
}
