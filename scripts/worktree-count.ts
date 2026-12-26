// main の worktree のうち、片付けで消える数を先に数える（#5）。何も消さず、名前もパスも出さない。
// 会話の状態は台帳に、変更と push はコンテナにあるので、履歴の JSON から、コンテナの中で流す sh を作る。
//   scripts/cloud.sh history > <JSON>
//   bun scripts/worktree-count.ts <JSON> > <sh>
//   AC_TERM_WAIT=60 scripts/cloud.sh term <sh> <png>    main の会話の画面を開いてから流す
// 会話を分けるのは lib/history.ts の本物の条件、変更を見るのはコンテナの repo-git.mjs。無視されたファイルの条件だけは、
// それより前の版のコンテナでも数えられるよう、state.mjs の prune と同じものをここに書く。
// 最後の2行は、worktree と、clone の .git にあるその管理のファイルを tar にまとめ、退避と同じ zstd の水準3で縮めた大きさである。
// 同じ repo の小さい worktree は、隣の worktree と重なる分がほとんど縮むので、退避が減る量は展開後の MiB より小さい
import { IDLE_WORKTREE_MS, idleSince, idleWorktrees, inMain, prunable, type Session } from "../lib/history";

const ROOT = "/home/node/.t3/worktrees/";
const file = process.argv[2];
if (!file) throw new Error("履歴の JSON のファイルを渡す");
const { sessions, total } = JSON.parse(await Bun.file(file).text()) as { sessions: Session[]; total: number };
if (!Array.isArray(sessions) || sessions.length !== total) throw new Error(`履歴が全部そろっていない（${sessions?.length} / ${total}件）。検索の語を付けずに取り直す`);

const now = Date.now();
const idle = new Set(idleWorktrees(sessions, new Set(), now).map((s) => s.threadId));
/** 前の版が付けた worktreeKept は、この版では会話が動くまで試さない印になるが、理由はコンテナの中で見直すので外して分ける */
const kindOf = (s: Session) => {
  if (s.worktreeRemoved) return "marked";
  if (prunable({ ...s, worktreeKept: undefined }, new Set())) return "closed";
  if (idle.has(s.threadId)) return "idle";
  if (s.pr?.state === "open") return "open";
  return now - idleSince(s) < IDLE_WORKTREE_MS ? "young" : "busy";
};
const ORDER = ["closed", "busy", "open", "young", "idle", "marked"];
const hash = (path: string) => new Bun.CryptoHasher("sha256").update(path.slice(ROOT.length)).digest("hex").slice(0, 12);
const table: Record<string, string> = {};
for (const s of sessions) {
  if (s.gone || !inMain(s) || !s.worktreePath?.startsWith(ROOT)) continue;
  const h = hash(s.worktreePath);
  const k = kindOf(s);
  if (!table[h] || ORDER.indexOf(k) < ORDER.indexOf(table[h])) table[h] = k;
}

const inside = String.raw`
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import * as zlib from "node:zlib";
const started = Date.now();
const { hasChanges, repoGit } = await import((process.env.AGENT_CLOUD_TOOLS ?? "/opt/agent-cloud") + "/repo-git.mjs");
const root = (process.env.AGENT_CLOUD_HOME ?? "/home/node") + "/.t3/worktrees/";
const found = [];
const seek = (rel, depth) => {
  if (existsSync(root + rel + "/.git")) return found.push(rel);
  if (depth) for (const d of readdirSync(root + rel, { withFileTypes: true })) if (d.isDirectory()) seek(rel ? rel + "/" + d.name : d.name, depth - 1);
};
if (existsSync(root)) seek("", 4);
const size = (path) => {
  const st = lstatSync(path);
  return st.isDirectory() ? readdirSync(path).reduce((n, x) => n + size(path + "/" + x), 0) : st.size;
};
const look = (path) => {
  try {
    const git = repoGit(["-C", path]);
    if (hasChanges(path, git)) return "dirty";
    if (!git(["branch", "-r", "--contains", "HEAD"])) return "unpushed";
    if (git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).split("\0").some((x) => x && !/(^|\/)node_modules\/$/.test(x))) return "ignored";
    return "clean";
  } catch {
    return "failed";
  }
};
const LABEL = {
  closed: "消える: PRが閉じた(#107)", idle: "消える: 14日(#109で足す)",
  dirty: "残る: 変更あり", unpushed: "残る: 未push", ignored: "残る: 無視されたファイル", open: "残る: PRが開いている", young: "残る: 14日たっていない",
  busy: "残る: 動いている、返事待ち", marked: "残る: 片付け済みの印", none: "残る: 履歴に無い(戻した会話など)", failed: "残る: 調べられない", late: "時間切れで見ていない",
};
const sum = Object.fromEntries(Object.keys(LABEL).map((k) => [k, [0, 0]]));
const all = [0, 0];
const leaving = new Set();
const adminOf = (rel) => {
  try {
    const dir = readFileSync(root + rel + "/.git", "utf8").match(/^gitdir: (.+)$/m)?.[1];
    return dir && existsSync(dir) ? [dir] : [];
  } catch {
    return [];
  }
};
const packed = (rels) =>
  new Promise((ok) => {
    if (!rels.length) return ok(0);
    const tar = spawn("tar", ["-cf", "-", "-C", root, ...rels.map((rel) => "./" + rel), ...rels.flatMap(adminOf)], { stdio: ["ignore", "pipe", "ignore"] });
    let n = 0;
    tar.on("error", () => ok(0));
    tar.stdout.pipe(zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } })).on("data", (b) => { n += b.length; }).on("end", () => ok(n));
  });
for (const rel of found) {
  let kind = table[createHash("sha256").update(rel).digest("hex").slice(0, 12)] ?? "none";
  let bytes = 0;
  if (Date.now() - started > 45_000) kind = "late";
  else {
    try { bytes = size(root + rel); } catch { kind = "failed"; }
    if (kind === "closed" || kind === "idle") { const why = look(root + rel); if (why !== "clean") kind = why; else leaving.add(rel); }
  }
  for (const x of [sum[kind], all]) { x[0]++; x[1] += bytes; }
}
const line = (name, [n, bytes]) => console.log(String(n).padStart(4) + "件 " + (bytes / 1048576).toFixed(1).padStart(7) + "MiB  " + name);
line("全部", all);
for (const k of Object.keys(LABEL)) if (sum[k][0] || k === "closed" || k === "idle") line(LABEL[k], sum[k]);
if (zlib.createZstdCompress && !sum.late[0] && all[1] < 512 * 1048576 && Date.now() - started < 30_000) {
  line("退避と同じ圧縮(zstd -3)で: 全部", [all[0], await packed(found)]);
  line("退避と同じ圧縮(zstd -3)で: 消える分を除く", [all[0] - leaving.size, await packed(found.filter((rel) => !leaving.has(rel)))]);
}
console.log("終わり " + ((Date.now() - started) / 1000).toFixed(1) + "秒");
`;
console.log(`export GIT_OPTIONAL_LOCKS=0\nnode --input-type=module - <<'YONABE_COUNT'\nconst table = ${JSON.stringify(table)};${inside}YONABE_COUNT`);
