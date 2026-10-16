/**
 * The live store, on Zustand (the locked stack decision): `zustand/vanilla`'s
 * `createStore` for the store the SSE stream feeds outside React, and
 * `zustand`'s `useStore` for components. Re-exported here so the UI imports
 * the live store from one module.
 */
export { useStore } from "zustand";
export { createStore, type StoreApi } from "zustand/vanilla";