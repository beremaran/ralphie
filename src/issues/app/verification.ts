import { z } from "zod";

import { type CommandRunnerService } from "../../process/ports.ts";
import { RalphieError } from "../../shared/error.ts";

const OUTPUT_LIMIT = 8_000;

/**
 * Deadline for user-configured verification commands. These run the repository's
 * own gate, so they are deliberately more generous than the generic process
 * timeout, but still bounded: a hung verification command fails the run instead
 * of stalling it forever.
 */
export const VERIFICATION_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;

const bounded = (value: string): string =>
    value.length <= OUTPUT_LIMIT
        ? value
        : `${value.slice(0, OUTPUT_LIMIT)}\n...[verification output truncated]...`;

const assertTreeUnchanged = async (
    stagedTreeSha: (
        repositoryPath: string,
        signal?: AbortSignal,
    ) => Promise<string>,
    repositoryPath: string,
    expectedTree: string,
    signal?: AbortSignal,
): Promise<void> => {
    const after = await stagedTreeSha(repositoryPath, signal);
    if (after.toLowerCase() !== expectedTree.toLowerCase()) {
        throw new RalphieError({
            message:
                "Verification changed the staged tree; refusing to continue.",
        });
    }
};

const failVerificationWithoutTreeDrift = async (
    stagedTreeSha: (
        repositoryPath: string,
        signal?: AbortSignal,
    ) => Promise<string>,
    repositoryPath: string,
    expectedTree: string,
    evidence: VerificationEvidence,
    signal?: AbortSignal,
): Promise<never> => {
    await assertTreeUnchanged(
        stagedTreeSha,
        repositoryPath,
        expectedTree,
        signal,
    );
    throw new VerificationCommandError(evidence);
};

export const verificationCommandResultSchema = z.object({
    command: z.string().min(1),
    exitCode: z.number().int(),
    stdout: z.string(),
    stderr: z.string(),
});

export const verificationEvidenceSchema = z.object({
    stagedTreeSha: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i),
    commands: z.array(verificationCommandResultSchema),
});

export type VerificationEvidence = z.infer<typeof verificationEvidenceSchema>;

/** A deterministic command rejected an otherwise intact staged tree. */
export class VerificationCommandError extends RalphieError {
    readonly verification: VerificationEvidence;

    constructor(verification: VerificationEvidence) {
        const failed = verification.commands.findLast(
            ({ exitCode }) => exitCode !== 0,
        );
        super({
            message:
                failed === undefined
                    ? "Deterministic verification failed without a failing command."
                    : `Verification command failed (${failed.exitCode}): ${failed.command}\n${failed.stderr || failed.stdout}`,
        });
        this.name = "VerificationCommandError";
        this.verification = verification;
    }
}

/** How the repository's own pre-commit hook appears in verification evidence. */
export const PRE_COMMIT_HOOK_COMMAND = "git hook run pre-commit";

/**
 * Exit 0 when the checkout has an executable pre-commit hook, honouring
 * `core.hooksPath`; Git itself skips a non-executable hook.
 */
const PRE_COMMIT_HOOK_PRESENT =
    'test -x "$(git rev-parse --git-path hooks/pre-commit)"';

export type IssueVerificationService = {
    readonly verify: (
        repositoryPath: string,
        commands: ReadonlyArray<string>,
        signal?: AbortSignal,
    ) => Promise<VerificationEvidence>;
    readonly stagedTreeSha: (
        repositoryPath: string,
        signal?: AbortSignal,
    ) => Promise<string>;
};

export const makeIssueVerificationService = (
    runner: CommandRunnerService,
): IssueVerificationService => {
    const stagedTreeSha = async (
        repositoryPath: string,
        signal?: AbortSignal,
    ): Promise<string> => {
        const result = await runner.run("git", ["write-tree"], {
            cwd: repositoryPath,
            ...(signal === undefined ? {} : { signal }),
        });
        if (
            result.exitCode !== 0 ||
            !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(result.stdout)
        ) {
            throw new RalphieError({
                message: `Failed to capture the staged tree before verification: ${result.stderr || result.stdout}`,
            });
        }
        return result.stdout;
    };

    const runCommand = async (
        repositoryPath: string,
        command: string,
        args: ReadonlyArray<string>,
        label: string,
        signal?: AbortSignal,
    ) => {
        signal?.throwIfAborted();
        const result = await runner.run(command, [...args], {
            cwd: repositoryPath,
            trimStdout: false,
            timeoutMs: VERIFICATION_COMMAND_TIMEOUT_MS,
            ...(signal === undefined ? {} : { signal }),
        });
        return {
            command: label,
            exitCode: result.exitCode,
            stdout: bounded(result.stdout),
            stderr: bounded(result.stderr),
        };
    };

    /**
     * Run the repository's pre-commit hook as the first gate command, since
     * Ralphie's commits skip it. A hook may restage what it formats, so the
     * tree it leaves behind is the tree the rest of the gate verifies; a
     * failing hook goes to the fixer like any failing command.
     */
    const runPreCommitHook = async (
        repositoryPath: string,
        signal?: AbortSignal,
    ): Promise<VerificationEvidence | undefined> => {
        const present = await runner.run(
            "/bin/sh",
            ["-c", PRE_COMMIT_HOOK_PRESENT],
            {
                cwd: repositoryPath,
                ...(signal === undefined ? {} : { signal }),
            },
        );
        if (present.exitCode !== 0) return undefined;
        const evidence = await runCommand(
            repositoryPath,
            "git",
            ["hook", "run", "pre-commit"],
            PRE_COMMIT_HOOK_COMMAND,
            signal,
        );
        const tree = await stagedTreeSha(repositoryPath, signal);
        const result = { stagedTreeSha: tree, commands: [evidence] };
        if (evidence.exitCode !== 0) throw new VerificationCommandError(result);
        return result;
    };

    return {
        stagedTreeSha,
        verify: async (repositoryPath, commands, signal) => {
            const hook = await runPreCommitHook(repositoryPath, signal);
            const tree =
                hook?.stagedTreeSha ??
                (await stagedTreeSha(repositoryPath, signal));
            const results = [...(hook?.commands ?? [])];
            for (const command of commands) {
                const evidence = await runCommand(
                    repositoryPath,
                    "/bin/sh",
                    ["-c", command],
                    command,
                    signal,
                );
                results.push(evidence);
                if (evidence.exitCode !== 0) {
                    await failVerificationWithoutTreeDrift(
                        stagedTreeSha,
                        repositoryPath,
                        tree,
                        { stagedTreeSha: tree, commands: results },
                        signal,
                    );
                }
            }
            await assertTreeUnchanged(
                stagedTreeSha,
                repositoryPath,
                tree,
                signal,
            );
            return { stagedTreeSha: tree, commands: results };
        },
    };
};