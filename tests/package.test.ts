import { expect, test } from "bun:test";

test("the published file list includes the browser shell and hashed assets", async () => {
    const root = new URL("../", import.meta.url).pathname;
    await Bun.$`bun run scripts/build.ts`.cwd(root).quiet();
    const packed = await Bun.$`bun pm pack --dry-run --ignore-scripts`
        .cwd(root)
        .quiet()
        .text();
    expect(packed).toContain("dist/ui/index.html");
    expect(packed).toMatch(/dist\/ui\/[^\s]+-[a-z0-9]{8,}\.js/i);
});