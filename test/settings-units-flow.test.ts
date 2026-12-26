import { expect, test } from "bun:test";
import { root } from "./files";

test("設定のチャットの台に渡すもの、設定の MCP が答える相手、run が設定の台に行かないこと（test/isolated/settings-units-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/settings-units-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 60_000);
