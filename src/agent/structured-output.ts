import { z } from "zod";

import type { HarnessRole, SessionAccess } from "../harness/ports.ts";
import { RalphieError, errorMessage } from "../shared/error.ts";
import {
    type AgentSessions,
    sessionFailure,
    sessionIdFor,
    sessionRequest,
} from "./sessions.ts";
import {
    type AgentRepositoryInvariant,
    HAND_OFF_MESSAGE_LIMIT,
    handOffRequestSchema,
    reportAgentFailure,
    type HandOffRequest,
} from "./task-session.ts";
import {
    type ProgressStage,
    type ProgressIssue,
    type ProgressReporterService,
} from "../progress/ports.ts";

export type StructuredOutputRequest<Output> = {
    readonly role: HarnessRole;
    readonly issue: number;
    readonly access?: SessionAccess;
    readonly directory: string;
    readonly title: string;
    readonly prompt: string;
    readonly schema: z.ZodType<Output>;
    readonly signal?: AbortSignal;
    readonly repositoryInvariant?: AgentRepositoryInvariant;
    readonly verifyRepositoryInvariant?: (
        repositoryPath: string,
        expected: AgentRepositoryInvariant,
        signal?: AbortSignal,
    ) => Promise<void>;
    readonly verifyAfter?: (signal?: AbortSignal) => Promise<void>;
    readonly progress?: ProgressReporterService;
    readonly progressStage?: ProgressStage;
    readonly progressIssue?: ProgressIssue;
};

export type StructuredOutputResult<Output> = {
    readonly sessionID: string;
    readonly output: Output;
    readonly handOff?: HandOffRequest;
};

/**
 * A session's report that it could not read the checkout at all. It is not a
 * hand-off: nothing is wrong with the issue, so Ralphie halts the run instead.
 */
const checkoutUnreadableSchema = z
    .object({
        message: z
            .string()
            .min(1)
            .max(HAND_OFF_MESSAGE_LIMIT)
            .refine((value) => value.trim().length > 0, {
                message: "Expected a non-blank message.",
            }),
    })
    .strict();

/**
 * The result contract every structured session returns: the task's own result
 * plus an optional bounded request to defer the work, and an optional report
 * that the checkout could not be read.
 */
export const envelopeSchema = <Output>(schema: z.ZodType<Output>) =>
    z.object({
        result: schema,
        handOff: handOffRequestSchema.optional(),
        checkoutUnreadable: checkoutUnreadableSchema.optional(),
    });

const RESULT_INSTRUCTIONS = `Put the task result in the \`result\` field of your structured result.

If you cannot read the files of the checkout at all, do not guess and do not
hand off: set \`checkoutUnreadable.message\` to what you tried and what failed,
and fill \`result\` with any valid value (it is discarded). Your own tools or
access are never evidence for a hand-off.`;

const verifyStructuredOutputRequest = async <Output>(
    request: StructuredOutputRequest<Output>,
): Promise<void> => {
    if (
        request.repositoryInvariant !== undefined &&
        request.verifyRepositoryInvariant !== undefined
    ) {
        await request.verifyRepositoryInvariant(
            request.directory,
            request.repositoryInvariant,
            request.signal,
        );
    }
    if (request.verifyAfter !== undefined) {
        await request.verifyAfter(request.signal);
    }
};

const runStructuredSession = async <Output>(
    sessions: AgentSessions,
    request: StructuredOutputRequest<Output>,
): Promise<StructuredOutputResult<Output>> => {
    request.signal?.throwIfAborted();
    const outcome = await sessions.harness.run({
        ...sessionRequest(sessions, {
            ...request,
            prompt: `${request.prompt}\n\n${RESULT_INSTRUCTIONS}`,
        }),
        resultSchema: envelopeSchema(request.schema),
    });
    if (!outcome.ok) throw sessionFailure(request.role, outcome.failure);
    await verifyStructuredOutputRequest(request);
    const { result, handOff, checkoutUnreadable } = outcome.value;
    if (checkoutUnreadable !== undefined) {
        throw sessionFailure(request.role, {
            kind: "checkout_unreadable",
            message: `the session could not read the checkout: ${checkoutUnreadable.message}`,
            ...(outcome.harnessSessionID === undefined
                ? {}
                : { harnessSessionID: outcome.harnessSessionID }),
        });
    }
    return {
        sessionID: sessionIdFor(outcome.harnessSessionID),
        output: result,
        ...(handOff === undefined ? {} : { handOff }),
    };
};

export const requestStructuredOutput = async <Output>(
    sessions: AgentSessions,
    request: StructuredOutputRequest<Output>,
): Promise<StructuredOutputResult<Output>> => {
    try {
        return await runStructuredSession(sessions, request);
    } catch (cause) {
        const error =
            cause instanceof RalphieError
                ? cause
                : new RalphieError({
                      message: `Failed to get structured output from the ${request.role} session. Cause: ${errorMessage(cause)}`,
                      cause,
                  });
        await reportAgentFailure(request, error);
        throw error;
    }
};