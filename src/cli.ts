import { runCommand } from "./command.ts";
import { exitCodeForError } from "./workflow/exit-code.ts";
import { errorMessage } from "./shared/error.ts";

/** Start the CLI with a native AbortSignal rather than a framework context. */
export const runCli = async (
    args: ReadonlyArray<string> = Bun.argv.slice(2),
): Promise<void> => {
    const controller = new AbortController();
    const onInterrupt = () => controller.abort();
    process.once("SIGINT", onInterrupt);
    process.once("SIGTERM", onInterrupt);
    try {
        await runCommand(args, { signal: controller.signal });
    } catch (error) {
        process.exitCode = exitCodeForError(error, controller.signal);
        const message = errorMessage(error);
        process.stderr.write(`${message}\n`);
    } finally {
        process.removeListener("SIGINT", onInterrupt);
        process.removeListener("SIGTERM", onInterrupt);
    }
};