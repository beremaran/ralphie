import type { IssueCheckpoint } from "../git/ports.ts";

export type IssuePreparationInput = {
    readonly issueNumber: number;
    readonly repositoryPath: string;
    readonly branch: string;
    readonly signal?: AbortSignal;
};

export type GitIssuePreparationService = {
    /** Capture and persist the clean issue base before agent work starts. */
    readonly prepare: (
        input: IssuePreparationInput,
    ) => Promise<IssueCheckpoint>;
};