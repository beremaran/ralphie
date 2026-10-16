import "./dom.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import type { RunControlCommand } from "../src/projection/run-status.ts";
import type { RunView } from "../../src/server/ports.ts";
import {
    emptyProjection,
    type IssueView,
    projectRecords,
    type RunProjection,
} from "../src/projection/run.ts";
import { RunScreen } from "../src/run/run-screen.tsx";

afterEach(cleanup);

const fixture = async () =>
    (
        await Bun.file(
            new URL("./fixtures/delivered-run.jsonl", import.meta.url),
        ).text()
    )
        .split("\n")
        .filter((line) => line !== "")
        .map((line, index) => ({
            index,
            record: JSON.parse(line) as unknown,
        }));

const view = (overrides: Partial<RunView> = {}): RunView => ({
    runId: "run-1",
    repository: "acme/one",
    status: "active",
    live: true,
    phase: "running",
    stopRequested: false,
    updatedAt: 1,
    ...overrides,
});

const issue = (
    number: number,
    overrides: Partial<IssueView> = {},
): IssueView => ({
    number,
    title: `Issue ${number}`,
    state: "queued",
    blockers: [],
    working: false,
    sessionIds: [],
    usage: emptyProjection().usage,
    ...overrides,
});

const projection = (
    issues: ReadonlyArray<IssueView>,
    overrides: Partial<RunProjection> = {},
): RunProjection => ({
    ...emptyProjection(),
    issues: Object.fromEntries(issues.map((entry) => [entry.number, entry])),
    issueOrder: issues.map((entry) => entry.number),
    ...overrides,
});

const stalled = (fault: string): RunProjection =>
    projection([issue(4, { state: "stalled" })], {
        stalls: {
            "4": {
                issue: 4,
                fault,
                message: `stall started for #4: ${fault} fault, the session is frozen.`,
                at: "t",
            },
        },
    });

const controls = (screen: ReturnType<typeof render>) => {
    const group = within(screen.getByRole("group", { name: "Run controls" }));
    const state = (name: string) =>
        !(group.getByRole("button", { name }) as HTMLButtonElement).disabled;
    return {
        pause: state("Pause"),
        resume: state("Resume"),
        stop: state("Stop"),
        end: state("End"),
    };
};

describe("run controls", () => {
    test("follow the run-control rules for each phase", () => {
        const run = projection([issue(1)]);
        const screen = render(<RunScreen run={run} live={view()} />);
        expect(controls(screen)).toEqual({
            pause: true,
            resume: false,
            stop: true,
            end: true,
        });
        screen.rerender(
            <RunScreen run={run} live={view({ phase: "paused" })} />,
        );
        expect(controls(screen)).toEqual({
            pause: false,
            resume: true,
            stop: true,
            end: true,
        });
        screen.rerender(
            <RunScreen run={run} live={view({ phase: "stopping" })} />,
        );
        expect(controls(screen)).toEqual({
            pause: false,
            resume: false,
            stop: false,
            end: true,
        });
        screen.rerender(
            <RunScreen
                run={run}
                live={view({ status: "interrupted", live: false })}
            />,
        );
        expect(controls(screen)).toEqual({
            pause: false,
            resume: true,
            stop: false,
            end: true,
        });
    });

    test("Resume is enabled while the run is stalled", () => {
        const screen = render(
            <RunScreen run={stalled("auth")} live={view()} />,
        );
        expect(controls(screen).resume).toBe(true);
    });

    test("send the clicked command and disable every control while one is pending", () => {
        const sent: RunControlCommand[] = [];
        const run = projection([issue(1)]);
        const screen = render(
            <RunScreen
                run={run}
                live={view()}
                onCommand={(command) => sent.push(command)}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Pause" }));
        expect(sent).toEqual(["pause"]);
        screen.rerender(
            <RunScreen run={run} live={view()} pendingCommand="pause" />,
        );
        expect(controls(screen)).toEqual({
            pause: false,
            resume: false,
            stop: false,
            end: false,
        });
    });

    test("show a refused command", () => {
        const screen = render(
            <RunScreen
                run={projection([])}
                live={view()}
                commandError="Run run-1 is stopping."
            />,
        );
        expect(screen.getByRole("alert").textContent).toBe(
            "Run run-1 is stopping.",
        );
    });

    test("are hidden when the screen is read-only", () => {
        const screen = render(
            <RunScreen run={projection([issue(1)])} readOnly />,
        );
        expect(
            screen.queryByRole("group", { name: "Run controls" }),
        ).toBeNull();
        expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
    });
});

describe("run header", () => {
    test("shows the status, the issue counts and the effective concurrency cap", () => {
        const run = projection([
            issue(1, { state: "running", working: true }),
            issue(2, { state: "running" }),
            issue(3, { state: "queued" }),
        ]);
        const screen = render(<RunScreen run={run} live={view()} cap={2} />);
        const header = within(
            screen.getByRole("group", { name: "Run summary" }),
        );
        expect(header.getByText("Running")).toBeTruthy();
        expect(header.getByText("1 queued · 2 running")).toBeTruthy();
        expect(header.getByText("Concurrency cap 2")).toBeTruthy();
    });

    test("names a finished run when read-only", () => {
        const run = { ...projection([issue(1)]), status: "succeeded" as const };
        const screen = render(<RunScreen run={run} readOnly />);
        expect(screen.getByText("Finished")).toBeTruthy();
    });
});

describe("run banner", () => {
    test("names the fault kind of a stall", () => {
        const screen = render(
            <RunScreen run={stalled("auth")} live={view()} />,
        );
        const banner = screen.getByRole("status");
        expect(banner.textContent).toContain("Stalled (auth fault)");
        expect(banner.textContent).toContain("stall started for #4");
    });

    test("shows paused, stopping and interrupted runs", () => {
        const run = projection([issue(1)]);
        const screen = render(
            <RunScreen run={run} live={view({ phase: "paused" })} />,
        );
        expect(screen.getByRole("status").textContent).toContain("Paused");
        screen.rerender(
            <RunScreen run={run} live={view({ phase: "stopping" })} />,
        );
        expect(screen.getByRole("status").textContent).toContain("Stopping");
        screen.rerender(
            <RunScreen
                run={run}
                live={view({ status: "interrupted", live: false })}
            />,
        );
        expect(screen.getByRole("status").textContent).toContain("interrupted");
        screen.rerender(<RunScreen run={run} live={view()} />);
        expect(screen.queryByRole("status")).toBeNull();
    });
});

describe("issue tree", () => {
    test("nests issues under their first blocker with also-blocked-by chips", async () => {
        const run = projectRecords(await fixture());
        const screen = render(<RunScreen run={run} readOnly />);
        const tree = within(screen.getByRole("tree", { name: "Issues" }));
        const ten = tree.getByRole("treeitem", { name: /^#10\b/ });
        expect(ten.textContent).toContain("Add the widget API");
        expect(ten.textContent).toContain("awaiting merge");
        const eleven = within(ten).getByRole("treeitem", { name: /^#11\b/ });
        expect(eleven.textContent).toContain("blocked");
        expect(within(eleven).getByText("also blocked by #12")).toBeTruthy();
    });

    test("without a selection callback, rows and chips are plain text", async () => {
        const run = projectRecords(await fixture());
        const screen = render(<RunScreen run={run} readOnly />);
        expect(screen.queryAllByRole("button")).toHaveLength(0);
    });

    test("a hand-off badge shows the label and reason", async () => {
        const run = projectRecords(await fixture());
        const screen = render(<RunScreen run={run} readOnly />);
        const twelve = screen.getByRole("treeitem", { name: /^#12\b/ });
        expect(twelve.textContent).toContain(
            "needs-info · missing_information",
        );
    });

    test("a working issue shows a working dot", () => {
        const run = projection([
            issue(1, { state: "running", working: true }),
            issue(2),
        ]);
        const screen = render(<RunScreen run={run} readOnly />);
        expect(
            within(screen.getByRole("treeitem", { name: /^#1\b/ })).getByRole(
                "img",
                { name: "Working" },
            ),
        ).toBeTruthy();
        expect(
            within(screen.getByRole("treeitem", { name: /^#2\b/ })).queryByRole(
                "img",
                { name: "Working" },
            ),
        ).toBeNull();
    });

    test("selecting a row or a chip reports the issue, and a chip jumps to it", async () => {
        const selected: number[] = [];
        const run = projectRecords(await fixture());
        const screen = render(
            <RunScreen
                run={run}
                readOnly
                selectedIssue={10}
                onSelectIssue={(n) => selected.push(n)}
            />,
        );
        expect(
            screen
                .getByRole("treeitem", { name: /^#10\b/ })
                .getAttribute("aria-selected"),
        ).toBe("true");
        fireEvent.click(screen.getByRole("button", { name: /^#11/ }));
        fireEvent.click(
            screen.getByRole("button", { name: "also blocked by #12" }),
        );
        expect(selected).toEqual([11, 12]);
        expect(document.activeElement).toBe(
            screen.getByRole("button", { name: /^#12/ }),
        );
    });

    test("renders the detail slot beside the tree", () => {
        const screen = render(
            <RunScreen
                run={projection([issue(1)])}
                readOnly
                detail={<p>Transcript here</p>}
            />,
        );
        expect(screen.getByText("Transcript here")).toBeTruthy();
    });
});