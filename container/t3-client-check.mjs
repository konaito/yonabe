// イメージに入った t3 の画面のファイルが、Worker の Assets に入れるもの（container/t3-client.json）と同じかを確かめる（GHSA-78gf）。
// 違えばイメージを組めない。Worker の画面とコンテナの t3 のサーバの版がずれないようにする
//   node t3-client-check.mjs <t3 の client の dir> <t3-client.json>
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const [dir, lockFile] = process.argv.slice(2);
const lock = JSON.parse(readFileSync(lockFile, "utf8"));
const want = new Map(lock.files.map(([path, hash]) => [path, hash]));
const have = readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((d) => d.isFile())
  .map((d) => relative(dir, join(d.parentPath, d.name)));
const wrong = [];
for (const path of have) {
  const hash = `sha256-${createHash("sha256").update(readFileSync(join(dir, path))).digest("base64")}`;
  if (want.get(path) !== hash) wrong.push(want.has(path) ? `changed ${path}` : `unexpected ${path}`);
}
for (const path of want.keys()) if (!have.includes(path)) wrong.push(`missing ${path}`);
if (wrong.length) {
  console.error(`t3-client-check: ${dir} does not match t3 ${lock.version} in t3-client.json (${wrong.length}): ${wrong.slice(0, 10).join(", ")}`);
  console.error("Run bun scripts/t3-client.ts update after changing T3_VERSION in container/Dockerfile.");
  process.exit(1);
}
console.log(`t3-client-check: ${have.length} files match t3 ${lock.version}`);
