// 退避の大きさと起動の時間を測るために、コンテナの中に合成した会話の記録を置く（#3 の計測用。本番では使わない）。
//   node gen-history.mjs <件数> [1件の大きさ KB（既定 1000）] [worktree として写すディレクトリ]
// 1件ごとに ~/.claude/projects/-home-node-synthetic-<i>/<uuid>.jsonl を作る。中身は Claude Code の記録に似せた JSON の行で、
// 語は件数ごとに混ぜ替えるので、ファイルをまたいだ圧縮は効きにくい（本物より大きめに出る）。zstd -3 で約7分の1になるよう合わせた
// （手元の本物の記録40本で 6.9分の1）。3つ目を渡すと、その中身（.git を除く）を ~/.t3/worktrees/synthetic/<i> に写す
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const [n = "100", kb = "1000", worktree] = process.argv.slice(2);
const HOME = process.env.HOME ?? "/home/node";
const rand = Math.random;
/** 語の代わりに乱数を入れる割合。圧縮率を本物に合わせる */
const NOISE = Number(process.env.GEN_NOISE ?? 0);
/** 1件で使う語の数。圧縮率を本物に合わせる */
const VOCAB = Number(process.env.GEN_VOCAB ?? 6);
const letters = "abcdefghijklmnopqrstuvwxyz";
const pool = Array.from({ length: 4000 }, () => Array.from({ length: 3 + Math.floor(rand() * 8) }, () => letters[Math.floor(rand() * 26)]).join(""));
for (let i = 0; i < Number(n); i++) {
  const words = Array.from({ length: VOCAB }, () => pool[Math.floor(rand() * pool.length)]);
  const sid = randomUUID();
  const dir = `${HOME}/.claude/projects/-home-node-synthetic-${i}`;
  mkdirSync(dir, { recursive: true });
  const lines = [];
  let size = 0;
  while (size < Number(kb) * 1000) {
    const text = Array.from({ length: 40 + Math.floor(rand() * 200) }, () => (rand() < NOISE ? Math.floor(rand() * 2 ** 31).toString(36) : words[Math.floor(rand() * words.length)])).join(" ");
    const line = JSON.stringify({ type: rand() < 0.5 ? "user" : "assistant", sessionId: sid, uuid: randomUUID(), timestamp: new Date(Date.now() - Math.floor(rand() * 1e9)).toISOString(), cwd: `/home/node/.t3/worktrees/synthetic/${i}`, message: { role: "assistant", content: [{ type: "text", text }] } });
    lines.push(line);
    size += line.length + 1;
  }
  writeFileSync(`${dir}/${sid}.jsonl`, lines.join("\n") + "\n");
  if (worktree) cpSync(worktree, `${HOME}/.t3/worktrees/synthetic/${i}`, { recursive: true, filter: (p) => !p.endsWith("/.git") });
}
console.log(JSON.stringify({ sessions: Number(n), kb: Number(kb), worktree: worktree ?? null }));
