import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";

test("plugin actions use the shared Button component", async () => {
  const directory = join(import.meta.dirname, "../src/ui");
  const files = await readdir(directory, { recursive: true });
  for (const file of files) {
    if (!/\.[jt]sx$/.test(file) || file === "action-controls.tsx") continue;
    const source = await readFile(join(directory, file), "utf8");
    expect(source, file).not.toMatch(/<button\b|\brole=["']button["']|<input\b[^>]*\btype=["'](?:button|submit|reset)["']/);
  }
});
