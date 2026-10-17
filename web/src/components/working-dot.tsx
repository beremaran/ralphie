/**
 * The working session's dot: a pulsing emerald dot, pinging in the tree row
 * where it must stand out from its neighbors.
 */
export const WorkingDot = ({ ping = false }: { ping?: boolean }) => (
    <span
        role="img"
        aria-label="Working"
        title="Working"
        className={`shrink-0 rounded-full bg-emerald-400 ${ping ? "size-1.5 animate-ping" : "size-2 animate-pulse"}`}
    />
);