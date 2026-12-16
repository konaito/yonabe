import { expect, test } from "bun:test";
import { join } from "node:path";
import { root } from "./files";

test("run の受け付けから終わりまでを、Durable Object と routes を通して流す（test/isolated/runs-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/runs-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 30_000);
