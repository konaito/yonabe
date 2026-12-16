import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEPT, ownValues, scan } from "../scripts/private-values";
import { gitFiles, root } from "./files";

/** この repo にだけ置き、公開版には書き出さないもの。lock は導入ごとの記録、docs/01 と 02 は開発の記録 */
const NOT_PUBLISHED = /^(void\.lock\.json|docs\/0[12]-.*)$/;

test("コード、台本、テスト、スキルに、特定の人の値と秘密が無い", () => {
  // git の無い版では、gitignore した yonabe.config.json などとコードの区別がつかない。書き出した版は scripts/private-values.ts で調べる
  const all = gitFiles();
  if (!all) return;
  const files = all.filter((f) => !NOT_PUBLISHED.test(f));
  expect(files.length).toBeGreaterThan(20);
  expect(scan(root, files.filter((f) => Bun.file(join(root, f)).size > 0), ownValues(root))).toEqual([]);
});
test("検査は、入っていれば見つけ、例の値は通す", () => {
  const dir = mkdtempSync(join(tmpdir(), "yonabe-scan-"));
  const hex = "9f".repeat(16);
  const bad = [hex, hex + hex, `https://app.my-team.${"workers"}.dev`, `https://acme.${"cloudflareaccess"}.com`, `someone@${"mail"}.com`, `/${"Users"}/someone/x`, `~/${"Documents"}/x`, `sk-ant-${"api03"}-${"A".repeat(40)}`, `ghp_${"a".repeat(36)}`, "own.example"];
  writeFileSync(join(dir, "bad"), bad.join("\n"));
  expect(new Set(scan(dir, ["bad"], ["own.example"], []).map((x) => x.split(" ")[0])).size).toBe(bad.length);
  writeFileSync(join(dir, "good"), ["0".repeat(32), "0".repeat(64), "https://example.workers.dev", "https://example.cloudflareaccess.com", "me@example.com", "/home/node/work", `ARG GH_SHA256=${hex}${hex}`].join("\n"));
  expect(scan(dir, ["good"], ["own.example"], [])).toEqual([]);
});
test("名前を残すと決めた行だけを通し、行が無くなれば知らせる", () => {
  const dir = mkdtempSync(join(tmpdir(), "yonabe-kept-"));
  const kept: [string, string][] = [["LICENSE", "Copyright (c) 2026 {name}"]];
  const run = (files: Record<string, string>) => {
    for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
    return scan(dir, Object.keys(files), ["someone", "other"], kept);
  };
  expect(run({ LICENSE: "MIT\nCopyright (c) 2026 someone\n" })).toEqual([]);
  expect(run({ LICENSE: "Copyright (c) 2026 someone\nby someone" })).toEqual(["LICENSE:2 .private-values の 1 番目"]);
  expect(run({ LICENSE: "Copyright (c) 2026 someone", NOTICE: "Copyright (c) 2026 someone" })).toEqual(["NOTICE:1 .private-values の 1 番目"]);
  expect(run({ LICENSE: "Copyright (c) 2026 someone other" })).toEqual(["LICENSE:1 .private-values の 1 番目", "LICENSE:1 .private-values の 2 番目", "LICENSE 名前を残すと決めた行が無い: Copyright (c) 2026 {name}"]);
  expect(run({ LICENSE: "MIT" })).toEqual(["LICENSE 名前を残すと決めた行が無い: Copyright (c) 2026 {name}"]);
});
test("名前を残すと決めた行は、公開版の中にいまもある", () => {
  for (const [file] of KEPT) expect(scan(root, [file], [], KEPT.filter(([f]) => f === file))).toEqual([]);
});
