export interface TransportEvent<T> {
    event: string;
    payload: T;
}

export type TransportEventHandler<T> = (event: TransportEvent<T>) => void;
export type UnlistenFn = () => void;

const listeners = new Map<string, Set<TransportEventHandler<unknown>>>();

export function emitWebEvent<T>(event: string, payload: T): void {
    const handlers = listeners.get(event);
    if (!handlers || handlers.size === 0) return;

    const envelope: TransportEvent<T> = { event, payload };
    handlers.forEach((handler) => {
        try {
            (handler as TransportEventHandler<T>)(envelope);
        } catch (err) {
            console.error(`[WebEventBus] Listener failed for "${event}":`, err);
        }
    });
}

export async function listenWebEvent<T>(
    event: string,
    handler: TransportEventHandler<T>
): Promise<UnlistenFn> {
    let set = listeners.get(event);
    if (!set) {
        set = new Set();
        listeners.set(event, set);
    }
    const typed = handler as TransportEventHandler<unknown>;
    set.add(typed);

    return () => {
        const current = listeners.get(event);
        if (!current) return;
        current.delete(typed);
        if (current.size === 0) {
            listeners.delete(event);
        }
    };
}
