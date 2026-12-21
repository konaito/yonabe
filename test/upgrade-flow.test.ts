import { expect, test } from "bun:test";
import { root } from "./files";

test("1台にまとめていた版の保存の上で動かす流れを、別のプロセスで通す（test/isolated/upgrade-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/upgrade-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 60_000);
