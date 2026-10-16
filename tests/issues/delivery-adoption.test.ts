import { describe, expect, test } from "bun:test";

import {
    adoptionVerdict,
    deliveryBranchFor,
    type DeliveryCommit,
} from "../../src/issues/domain/delivery-adoption.ts";

const RUN = "2026-10-16T10-00-00-run";

const ralphieCommit = (sha: string): DeliveryCommit => ({
    sha,
    parents: 1,
    message: `Implement the thing\n\nRalphie-Run: ${RUN}`,
});

describe("adoptionVerdict (ADR-0009)", () => {
    test("a delivery branch whose commits all carry the run trailer is adoptable", () => {
        expect(
            adoptionVerdict([ralphieCommit("a"), ralphieCommit("b")]),
        ).toEqual({ adoptable: true });
    });

    test("a base merge commit is adoptable without a trailer", () => {
        expect(
            adoptionVerdict([
                ralphieCommit("a"),
                {
                    sha: "m",
                    parents: 2,
                    message: "Merge main into ralphie/issue-42",
                },
            ]),
        ).toEqual({ adoptable: true });
    });

    test("any commit without the trailer that is not a merge blocks adoption and is named", () => {
        expect(
            adoptionVerdict([
                ralphieCommit("a"),
                { sha: "h", parents: 1, message: "Hand edit" },
            ]),
        ).toEqual({ adoptable: false, unowned: ["h"] });
    });

    test("a trailer must be a trailer line, not a mention in prose", () => {
        expect(
            adoptionVerdict([
                {
                    sha: "p",
                    parents: 1,
                    message: "Mention Ralphie-Run: in the prose only",
                },
            ]),
        ).toEqual({ adoptable: false, unowned: ["p"] });
    });

    test("no commits since the merge base is not adoptable", () => {
        expect(adoptionVerdict([])).toEqual({ adoptable: false, unowned: [] });
    });
});

describe("deliveryBranchFor", () => {
    test("names the issue's delivery branch", () => {
        expect(deliveryBranchFor(42)).toBe("ralphie/issue-42");
    });
});