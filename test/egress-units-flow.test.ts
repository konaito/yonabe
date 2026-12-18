import { expect, test } from "bun:test";
import { root } from "./files";

test("GitHub への要求に値を付ける範囲を、台帳が台の repo で決める（test/isolated/egress-units-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/egress-units-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 60_000);
