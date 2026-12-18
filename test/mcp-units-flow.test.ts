import { expect, test } from "bun:test";
import { root } from "./files";

test("外部の MCP の中継が run の間に断るのは、run の台と id の読めない要求だけ（test/isolated/mcp-units-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/mcp-units-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 60_000);
