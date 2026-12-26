// 特定の人の値と秘密が、ファイルに入っていないかを調べる。
//   bun scripts/private-values.ts <ディレクトリ>   全部のファイルを調べる（書き出した公開版に使う）。この repo の issue の番号も見る
// repo の中は test/no-private-values.test.ts が毎回調べる。例外は、下の KEPT に書いた行だけ
//
// 形で分かるもの（ID、トークン、メール、手元のパス）は下の表で見る。形で分からないもの（自分のドメインなど）は、
// gitignore した .private-values か環境変数 PRIVATE_VALUES に1行1つ書くと一緒に見る
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { leftIssueRefs } from "./issue-refs";

const SHAPES: [string, RegExp][] = [
  // Dockerfile の SHA256= は、公開されている配布物の照合の値
  ["32 桁か 64 桁の ID", /(?<!SHA256=)(?<![0-9a-f])(?!0+(?![0-9a-f]))(?:[0-9a-f]{64}|[0-9a-f]{32})(?![0-9a-f])/g],
  ["UUID", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g],
  ["workers.dev の名前", /(?<![a-z0-9-])(?!example\.)[a-z0-9-]+\.workers\.dev/g],
  ["Access のチーム名", /(?<![a-z0-9-])(?!example\.|evil\.)[a-z0-9-]+\.cloudflareaccess\.com/g],
  ["メールアドレス", /[A-Za-z0-9._%+-]+@(?!example\.|notify\.cloudflare\.com)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|net|org|jp|dev|io|ac|me)\b/g],
  ["手元のパス", /\/Users\/[A-Za-z0-9._-]+|\/home\/(?!node\b)[a-z0-9._-]+|~\/Documents/g],
  ["秘密の値", /sk-ant-[a-z]+\d*-[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
];

export const ownValues = (root: string): string[] =>
  [process.env.PRIVATE_VALUES ?? "", existsSync(join(root, ".private-values")) ? readFileSync(join(root, ".private-values"), "utf8") : ""]
    .join("\n").split("\n").map((x) => x.trim()).filter((x) => x && !x.startsWith("#"));

/**
 * 持ち主の名前を残すと決めた行。MIT の著作権者と、公開する repo の clone の URL。
 * この表も検査されるので名前は書かず、{name} の位置を空ける。.private-values の照合から外すのは {name} の語だけ
 */
export const KEPT: [file: string, line: string][] = [
  ["LICENSE", "Copyright (c) 2026 {name}"],
  ["README.md", "git clone https://github.com/{name}/{repo}.git"],
  ["README.ja.md", "git clone https://github.com/{name}/{repo}.git"],
];
// repo の名前は、製品の名前を変えた後も、repo を改名するまで前のままである（#113、lib/legacy-names.ts）
const REPO = "(?:action|yonabe)";

const keptPattern = (line: string) =>
  new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("\\{name\\}", "[A-Za-z0-9-]+").replace("\\{repo\\}", REPO)}$`);

/** 見つけた値そのものは返さない（CI のログに出さないため） */
export function scan(root: string, files: string[], own: string[], kept = KEPT): string[] {
  const found: string[] = [];
  const patterns = kept.map(([file, line]) => ({ file, rest: line.replace("{name}", "").replace("{repo}", ""), re: keptPattern(line) }));
  const seen = new Set<number>();
  for (const f of files) {
    readFileSync(join(root, f), "utf8").split("\n").forEach((line, i) => {
      for (const [what, re] of SHAPES) if (line.search(re) >= 0) found.push(`${f}:${i + 1} ${what}`);
      const k = patterns.findIndex((p) => p.file === f && p.re.test(line));
      if (k >= 0) seen.add(k);
      const checked = (k >= 0 ? patterns[k].rest : line).toLowerCase();
      own.forEach((v, n) => checked.includes(v.toLowerCase()) && found.push(`${f}:${i + 1} .private-values の ${n + 1} 番目`));
    });
    for (const v of own) if (f.toLowerCase().includes(v.toLowerCase())) found.push(`${f} ファイル名`);
  }
  kept.forEach(([file, line], k) => seen.has(k) || found.push(`${file} 名前を残すと決めた行が無い: ${line}`));
  return found;
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("ディレクトリを渡す");
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => relative(root, join(d.parentPath, d.name))).filter((f) => !/^(node_modules|\.git)\//.test(f));
  const own = ownValues(join(import.meta.dir, ".."));
  const found = [...scan(root, files, own), ...files.flatMap((f) => leftIssueRefs(f, readFileSync(join(root, f), "utf8")))];
  for (const x of found) console.error(`NG ${x}`);
  console.log(`${files.length} files, ${own.length} own values, ${found.length} found`);
  process.exit(found.length ? 1 : 0);
}
