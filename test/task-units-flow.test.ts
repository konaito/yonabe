import { expect, test } from "bun:test";
import { root } from "./files";

test("決まった命令の run を、台帳と台の Durable Object を分けて通す（test/isolated/task-units-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/task-units-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 60_000);
