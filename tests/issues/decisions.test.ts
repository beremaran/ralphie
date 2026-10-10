import { describe, expect, test } from "bun:test";

import {
    HandOffDisposition,
    handOffVerificationSchema,
} from "../../src/issues/domain/decisions.ts";

describe("grounding decision schema", () => {
    test("accepts an actionable result", () => {
        const parsed = handOffVerificationSchema.safeParse({
            disposition: HandOffDisposition.Actionable,
        });
        expect(parsed.success).toBe(true);
        expect(parsed.data).toEqual({
            disposition: HandOffDisposition.Actionable,
        });
    });

    test("accepts an already-resolved result", () => {
        const parsed = handOffVerificationSchema.safeParse({
            disposition: HandOffDisposition.AlreadyResolved,
        });
        expect(parsed.success).toBe(true);
        expect(parsed.data).toEqual({
            disposition: HandOffDisposition.AlreadyResolved,
        });
    });

    test("still enforces hand-off branch requirements", () => {
        const parsed = handOffVerificationSchema.safeParse({
            disposition: HandOffDisposition.HandOff,
            reason: "missing_information",
            summary: "A prerequisite is still open.",
            evidence: [],
            questions: ["Complete the prerequisite, then retry."],
        });
        expect(parsed.success).toBe(false);
    });
});