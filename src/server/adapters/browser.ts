import type { CommandRunnerService } from "../../process/ports.ts";

/** Open only the launch URL produced by the command, without a shell. */
export const openBrowser = async (
    url: string,
    runner: CommandRunnerService,
): Promise<void> => {
    const command =
        process.platform === "darwin"
            ? "open"
            : process.platform === "win32"
              ? "rundll32"
              : "xdg-open";
    const args =
        process.platform === "win32"
            ? ["url.dll,FileProtocolHandler", url]
            : [url];
    const result = await runner.run(command, args, { timeoutMs: 10_000 });
    if (result.exitCode !== 0) throw new Error("Could not open browser.");
};