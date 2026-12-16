import { expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { root, sourceFiles } from "./files";

const calls: { id: string; options: unknown; argv: string[] }[] = [];
mock.module("void/sandbox", () => ({
  VoidPlatformSandbox: class {
    async beforeStart() {}
  },
  getSandbox: async (id: string, options: unknown) => ({
    running: async () => id === "b",
    run: async (argv: string[]) => {
      calls.push({ id, options, argv });
      await Bun.sleep(id === "a" ? 5 : 1);
      return { exitCode: 0, stdout: new TextEncoder().encode(`${id}\n`).buffer, stderr: new ArrayBuffer(0) };
    },
  }),
}));
const { containerOf, MAIN_CONTAINER } = await import("../lib/container");

test("コンテナの操作は、渡した id の1台だけに届く。同時に動かしても混ざらない", async () => {
  const [a, b] = [containerOf("a"), containerOf("b")];
  expect(await Promise.all([a.issueBearer(), b.issueBearer(), a.running(), b.running()])).toEqual(["a", "b", false, true]);
  expect(calls.map((c) => c.id).sort()).toEqual(["a", "b"]);
});
test("どの id でも、外への通信と止め忘れの保険の設定を渡す", async () => {
  calls.length = 0;
  for (const id of [MAIN_CONTAINER, "other"]) await containerOf(id).stopT3();
  expect(calls.map((c) => [c.id, c.options])).toEqual(["main", "other"].map((id) => [id, { enableInternet: true, inactivityTimeoutMs: 300_000 }]));
});
test("main 以外の id でコンテナを開くのは、台帳が許した id を通す lib/units.ts の1か所だけ", () => {
  const uses = sourceFiles("lib", "routes", "middleware", "durable-objects").flatMap((f) => [...readFileSync(join(root, f), "utf8").matchAll(/(?<!function )\bcontainerOf\((.*?)\)/g)].map((m) => `${f}: ${m[1]}`));
  expect(uses.filter((u) => u.endsWith(": MAIN_CONTAINER")).sort()).toEqual(["durable-objects/workspace.ts: MAIN_CONTAINER", "routes/[...path].ts: MAIN_CONTAINER"]);
  const others = uses.filter((u) => !u.endsWith(": MAIN_CONTAINER"));
  expect(others.length).toBeLessThanOrEqual(1);
  expect(others.filter((u) => u !== "lib/units.ts: id")).toEqual([]);
});
