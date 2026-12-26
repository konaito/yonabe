import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "./files";
import { functionSource } from "./shell";

const SCRIPT = readFileSync(join(root, "scripts/mcp-oauth-check.sh"), "utf8");

function notShown(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "action-mcp-oauth-check-"));
  copyFileSync(join(root, "test/fixtures/fake-curl.sh"), join(dir, "curl"));
  const defs = ["api", "check", "not_shown"].map((n) => functionSource(SCRIPT, n)).join("\n");
  writeFileSync(join(dir, "t.sh"), `set -euo pipefail\nURL=http://action.invalid\nbad=0\n${defs}\nnot_shown "値が出ない" "$(printf '%s\\n' access-tok refresh-tok)"\necho "bad=$bad"\n`);
  const env = { PATH: `${dir}:${process.env.PATH}`, FAKE_CURL: mode };
  const found = Bun.spawnSync(["/bin/bash", "-c", "command -v curl"], { cwd: dir, env }).stdout.toString().trim();
  if (found !== join(dir, "curl")) throw new Error(`偽の curl が先頭に無い: ${found}`);
  const r = Bun.spawnSync(["/bin/bash", join(dir, "t.sh")], { cwd: dir, env });
  return { code: r.exitCode, out: r.stdout.toString() };
}

describe("mcp-oauth-check.sh の not_shown は、読めない回を「値が無い」と読まない（#78）", () => {
  test("API の応答とページに値が無ければ通す", () => {
    expect(notShown("ok")).toEqual({ code: 0, out: "ok: 値が出ない\nbad=0\n" });
  });
  test("値が出ていれば FAIL にする", () => {
    expect(notShown("leak").out).toStartWith("FAIL: 値が出ない\n    実際: 1\n");
  });
  const unread: [string, string][] = [
    ["API につながらない", "down"],
    ["API がエラーの本文を返す", "error"],
    ["ページが 500 を返す", "page500"],
  ];
  for (const [name, mode] of unread) {
    test(`${name}と FAIL にする`, () => {
      expect(notShown(mode)).toEqual({ code: 0, out: "FAIL: 値が出ない\n    API の応答かページが読めない\nbad=1\n" });
    });
  }
});
