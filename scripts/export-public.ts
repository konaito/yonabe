// bun run export <空のディレクトリ>   公開版に入れるファイルだけを書き出し、特定の人の値、秘密、この repo の issue の番号が無いことを調べる。公開はしない
// 載せるのは git が追跡しているファイルから DROP を除いたもの。新しいファイルは自動で入るので、載せたくないものは DROP に足す
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { codeOf, leftIssueRefs, stripIssueRefs } from "./issue-refs";
import { ownValues, scan } from "./private-values";

const root = join(import.meta.dir, "..");
const DROP: [RegExp, string][] = [
  [/^void\.lock\.json$/, "導入ごとの記録。公開版では gitignore"],
  [/^CLAUDE\.md$/, "持ち主の本番と、この repo の進め方"],
  [/^docs\/0[12]-/, "開発の記録。要る数字は README に写した"],
  [/^\.github\/(workflows\/void-deploy\.yml|pull_request_template\.md)$/, "持ち主の本番のデプロイ"],
  [/^scripts\/(e2e\.sh|concurrency\.sh|measure-start\.sh|cost\.py|proxy\.ts)$/, "docs/01 の試作だけで使う台本"],
  [/^scripts\/gen-history\.mjs$/, "docs/02 の計測で使う合成データの台本"],
];

const to = process.argv[2] && resolve(process.argv[2]);
if (!to) throw new Error("書き出す先のディレクトリを渡す");
if (existsSync(to) && readdirSync(to).length) throw new Error(`${to} が空でない`);
const dirty = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: root }).stdout.toString().trim();
if (dirty) console.warn("コミットしていない変更も、そのまま書き出す");
const files = Bun.spawnSync(["git", "ls-files"], { cwd: root }).stdout.toString().trim().split("\n").filter((f) => existsSync(join(root, f)));
if (files.length < 20) throw new Error("ファイルの一覧が読めない");
const kept = files.filter((f) => !DROP.some(([re]) => re.test(f)));
for (const [re, why] of DROP) for (const f of files.filter((x) => re.test(x))) console.log(`除く ${f}（${why}）`);
const found: string[] = [];
const stripped: string[] = [];
for (const f of kept) {
  mkdirSync(dirname(join(to, f)), { recursive: true });
  copyFileSync(join(root, f), join(to, f));
  const before = readFileSync(join(root, f), "utf8");
  const after = stripIssueRefs(before);
  if (after !== before) {
    writeFileSync(join(to, f), after);
    stripped.push(f);
    if (codeOf(f, after) !== codeOf(f, before)) found.push(`${f} 番号を外すと、コメントと試験の名前のほかも変わる`);
  }
  found.push(...leftIssueRefs(f, after));
}
const own = ownValues(root);
if (!own.length) throw new Error(".private-values が無い。自分のドメインなど、形で分からない値を1行に1つ書いてから流す");
found.push(...scan(to, kept, own));
for (const x of found) console.error(`NG ${x}`);
if (found.length) process.exit(1);
console.log(`${kept.length} ファイルを ${to} に書き出した。issue の番号は ${stripped.length} ファイルから外した。特定の人の値、秘密、残った番号は見つからなかった`);
