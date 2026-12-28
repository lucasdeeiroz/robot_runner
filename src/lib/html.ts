const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escapes text placed in HTML content or in quoted attributes */
export const escapeHtml = (value: unknown): string =>
    String(value ?? '').replace(/[&<>"']/g, char => ENTITIES[char]);
