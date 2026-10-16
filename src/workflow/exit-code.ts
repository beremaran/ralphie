export enum RalphieExitCode {
    Success = 0,
    Failure = 1,
    Cancelled = 130,
}

/**
 * Environmental faults stall the run instead of exiting (ADR-0007), so every
 * error that reaches the boundary is a failure, and End or Ctrl-C is a cancel.
 */
export const exitCodeForError = (
    _error: unknown,
    signal: AbortSignal,
): RalphieExitCode =>
    signal.aborted ? RalphieExitCode.Cancelled : RalphieExitCode.Failure;