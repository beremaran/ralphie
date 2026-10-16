import type { ServerChange } from "../ports.ts";

/** Fan-out of server-level changes to every open stream. */
export type ServerChangeHub = {
    readonly publish: (change: ServerChange) => void;
    /** Returns the unsubscribe. */
    readonly subscribe: (
        listener: (change: ServerChange) => void,
    ) => () => void;
};

export const makeServerChangeHub = (): ServerChangeHub => {
    const listeners = new Set<(change: ServerChange) => void>();
    return {
        publish: (change) => {
            for (const listener of [...listeners]) {
                try {
                    listener(change);
                } catch {
                    // A stream that fails must not stop the other streams hearing the change.
                }
            }
        },
        subscribe: (listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
};