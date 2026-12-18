import { expect, test } from "bun:test";
import { root } from "./files";

test("No project の会話から始める repo の会話を、専用の台で動かす流れを通す（test/isolated/link-units-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/link-units-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 120_000);
