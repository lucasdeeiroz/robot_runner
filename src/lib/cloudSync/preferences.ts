import { type Json } from './merge';

/** Tool preferences kept in localStorage (outside profiles) that follow the account */
const SYNCED_KEYS = [
    'saved_commands',
    'exploration_config_mode',
    'exploration_config_limits',
    'exploration_config_avoid',
    'exploration_config_escape',
    'exploration_config_priority',
    'exploration_config_targetPackage',
    'exploration_config_allowedPackages',
    'exploration_config_useAi',
    'exploration_config_aiPrompt',
    'checkup_customFirmwareRecipe',
    'checkup_packageFilterMode',
    'checkup_packageFilterPrefixes',
    'checkup_propsFilterMode',
    'checkup_propsFilterPrefixes',
    'checkup_basePropsPrefixes',
];

export function readPreferences(): Json {
    const preferences: Json = {};
    for (const key of SYNCED_KEYS) {
        const value = localStorage.getItem(key);
        if (value !== null) preferences[key] = value;
    }
    return preferences;
}

const APPLIED_EVENT = 'cloud-preferences-applied';

export function writePreferences(preferences: Json): void {
    let changed = false;
    for (const key of SYNCED_KEYS) {
        const value = preferences[key];
        const next = typeof value === 'string' ? value : null;
        if (localStorage.getItem(key) === next) continue;
        changed = true;
        if (next === null) localStorage.removeItem(key);
        else localStorage.setItem(key, next);
    }
    if (changed) window.dispatchEvent(new Event(APPLIED_EVENT));
}

/** Screens keep these values in state: without reloading them they would save the old ones back */
export function onPreferencesApplied(listener: () => void): () => void {
    window.addEventListener(APPLIED_EVENT, listener);
    return () => window.removeEventListener(APPLIED_EVENT, listener);
}
