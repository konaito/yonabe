import { expect, test } from "bun:test";
import { root } from "./files";

test("画面の要求を、台帳と台の Durable Object を通して振り分ける（test/isolated/route-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/route-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 60_000);
