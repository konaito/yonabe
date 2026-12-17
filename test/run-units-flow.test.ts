import { expect, test } from "bun:test";
import { root } from "./files";

test("run を専用の台で動かす流れを、台帳と台の Durable Object を分けて通す（test/isolated/run-units-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/run-units-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 60_000);
