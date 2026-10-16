import { expect, test } from "bun:test";

test("the build ships a browser entry with available JavaScript and theme assets", async () => {
    const root = new URL("../../", import.meta.url).pathname;
    const result = await Bun.$`bun run scripts/build.ts`.cwd(root).quiet();
    expect(result.exitCode).toBe(0);
    const html = await Bun.file(`${root}dist/ui/index.html`).text();
    const assets = [...html.matchAll(/(?:src|href)="([^"#]+)"/g)].map(
        (match) => match[1]!,
    );
    expect(assets.some((asset) => asset.endsWith(".js"))).toBe(true);
    expect(assets.some((asset) => asset.endsWith(".css"))).toBe(true);
    for (const asset of assets) {
        expect(asset.startsWith("/")).toBe(true);
        expect(
            await Bun.file(
                `${root}dist/ui/${asset.replace(/^\//, "")}`,
            ).exists(),
        ).toBe(true);
    }
});