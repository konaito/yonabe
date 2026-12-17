import { expect, test } from "bun:test";
import { root } from "./files";

test("履歴の見回りを、main と台 b の両方から Durable Object を通して流す（test/isolated/history-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/history-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 30_000);
