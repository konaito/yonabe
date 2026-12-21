import { expect, test } from "bun:test";
import { root } from "./files";

test("画面から開く repo を、専用の台で開く流れを通す（test/isolated/repo-units-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/repo-units-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 120_000);
