import { expect, test } from "bun:test";
import { root } from "./files";

test("worktree の片付けを、Durable Object の見回りを通して流す（test/isolated/prune-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/prune-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 30_000);
