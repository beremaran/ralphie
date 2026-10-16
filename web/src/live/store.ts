import { useCallback, useSyncExternalStore } from "react";

/**
 * A minimal external store with the `zustand/vanilla` `createStore` and
 * `zustand` `useStore` shapes (`getState`, `setState`, `subscribe`). The UI
 * stack decision names Zustand; this keeps its API so the dependency can
 * replace this module without touching callers.
 */
export type StoreApi<T> = {
    readonly getState: () => T;
    readonly setState: (update: T | ((state: T) => T)) => void;
    readonly subscribe: (
        listener: (state: T, previous: T) => void,
    ) => () => void;
};

export const createStore = <T>(initial: T): StoreApi<T> => {
    let state = initial;
    const listeners = new Set<(state: T, previous: T) => void>();
    return {
        getState: () => state,
        setState: (update) => {
            const next =
                typeof update === "function"
                    ? (update as (state: T) => T)(state)
                    : update;
            if (Object.is(next, state)) return;
            const previous = state;
            state = next;
            for (const listener of listeners) listener(state, previous);
        },
        subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
};

/** Subscribes a component to the slice `select` picks; it rerenders when that slice changes. */
export const useStore = <T, U>(
    store: StoreApi<T>,
    select: (state: T) => U,
): U => {
    const snapshot = useCallback(
        () => select(store.getState()),
        [store, select],
    );
    return useSyncExternalStore(store.subscribe, snapshot, snapshot);
};