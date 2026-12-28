import { isTauri } from "@tauri-apps/api/core";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";

function hostOf(input: RequestInfo | URL): string {
    const url = input instanceof Request ? input.url : String(input);
    return new URL(url, window.location.href).host;
}

/** HTTP client for every runtime: Tauri's (no CORS limits) on Desktop, the browser's on Web. */
export async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (isTauri()) return tauriFetch(input instanceof Request ? input : String(input), init);

    const host = hostOf(input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (host === "api.anthropic.com") {
        // Anthropic only accepts browser calls that declare the user supplies their own key
        headers.set("anthropic-dangerous-direct-browser-access", "true");
    }
    try {
        return await globalThis.fetch(input, { ...init, headers });
    } catch (error) {
        // Browsers report blocked cross-origin calls and network failures as the same TypeError
        if (error instanceof TypeError) {
            throw new Error(
                `Could not reach ${host} from the browser. The service may not accept requests from web pages; use Robot Runner Desktop for this integration.`
            );
        }
        throw error;
    }
}
