// コンテナの中の状態を扱う台本。Worker の Durable Object が exec で呼び、結果を標準出力の JSON 1行で読む。
//   node state.mjs turns [--env]      動いているターンの数と、Codex のログインを書いた時刻（codexAuthAt）。--env なら、足りない変数の名前（envNeed、repo-env.mjs の take）と、
//                                     repo で始める頼み（projectStarts、projects.mjs の takeStarts）も読んで消す
//   node state.mjs save [--live]      保存する場所を1つの暗号化したファイルにまとめる（/tmp/agent-cloud/save.bin）
//   node state.mjs restore            /tmp/agent-cloud/restore.bin を復号して元の場所へ戻す
//   node state.mjs metrics            メモリ、CPU、プロセス
//   node state.mjs runfiles           /tmp/agent-cloud/runfiles.json（{名前: 中身}）を、歯止めが読む run のファイルとして書く
//   node state.mjs prune <worktree>   変更が無く、HEAD が origin のどれかのブランチに含まれる worktree を消す。ブランチは残す
// save と restore の鍵は AGENT_CLOUD_BACKUP_KEY（base64 の32バイト。退避ごとに使い捨て）で受ける。
//
// 保存しないもの: Claude.ai のログイン（.credentials.json）、.claude.json のログインの欄、その写しが入る .claude/backups。
// 画面から入れた Claude と GitHub の認証の情報は、環境変数と /tmp にだけあるので、ここには入らない（docs/03）。
// Codex と Antigravity CLI のログインは保存する。Codex は ~/.codex/auth.json、agy は .t3/userdata の下にある（docs/09）。
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, closeSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { createZstdCompress, createZstdDecompress, constants } from "node:zlib";
import { takeStarts } from "./projects.mjs";
import { take } from "./repo-env.mjs";

const HOME = process.env.AGENT_CLOUD_HOME ?? "/home/node";
const RUN = process.env.AGENT_CLOUD_RUN ?? "/tmp/agent-cloud";
const DB = `${HOME}/.t3/userdata/statev2.sqlite`;
/** 保存する場所（作業場所、t3 と Claude Code と Codex のデータ、No project の会話の作業場所、git の名前の設定）。.claude.json はログインの欄を落とした写しを入れる */
const PATHS = [".t3/userdata", ".t3/worktrees", ".t3/scratch", ".claude", ".codex", "work", ".gitconfig"];
const CODEX = ".codex";
/**
 * plugins/cache の下で、Codex が起動のたびに ChatGPT のアカウントの一覧から落とし直す置き場（openai/codex の plugin-materialization/src/remote.rs）。
 * 人が足した marketplace と openai-curated は、起動のときに作り直されないので残す（docs/09）
 */
const CODEX_REMOTE_PLUGINS = ["openai-curated-remote", "created-by-me-remote", "workspace-directory", "workspace-shared-with-me", "workspace-shared-with-me-private", "workspace-shared-with-me-unlisted"];
/** plugin を入れる途中の一時の置き場。途中で止まると中身が残る（docs/09） */
const CODEX_PLUGIN_STAGING = ["plugins/.remote-plugin-install-staging", "plugins/.marketplace-plugin-source-staging"];
/** ~/.codex のうち、t3 の画面から入れたバイナリと、Codex が取り直すもの（plugins の写し、ログ）。~/.codex を頭に固定して外す */
const CODEX_SKIP = ["packages", ".tmp", "tmp", "log", "logs_*", ...CODEX_PLUGIN_STAGING, ...CODEX_REMOTE_PLUGINS.map((m) => `plugins/cache/${m}`)];
const LOGIN_FIELDS = ["oauthAccount", "primaryApiKey", "customApiKeyResponses"];
/** 動いたまま取った DB の写し。tar の除外の名前とぶつからないよう別の名前で入れ、戻すときに元の場所へ移す */
const LIVE_DB = ".agent-cloud-live.sqlite";
const LIVE_CODEX = ".agent-cloud-live-codex";
const IV = 12;
const TAG = 16;

const out = (v) => process.stdout.write(JSON.stringify(v) + "\n");
const key = () => {
  const k = Buffer.from(process.env.AGENT_CLOUD_BACKUP_KEY ?? "", "base64");
  if (k.length !== 32) throw new Error("AGENT_CLOUD_BACKUP_KEY must be 32 bytes in base64");
  return k;
};

/** 進んでいるターン。waiting（利用者の返事待ち）は数えない */
function turns() {
  if (!existsSync(DB)) return { active: 0, waiting: 0 };
  const db = new DatabaseSync(DB, { readOnly: true, timeout: 3000 });
  try {
    const rows = db.prepare("SELECT status, count(*) AS n FROM orchestration_v2_projection_runs GROUP BY status").all();
    const n = (s) => Number(rows.find((r) => r.status === s)?.n ?? 0);
    return { active: n("preparing") + n("queued") + n("starting") + n("running"), waiting: n("waiting"), completed: n("completed"), failed: n("failed") + n("interrupted") + n("cancelled") };
  } finally {
    db.close();
  }
}

/** Codex のログインのファイルを最後に書いた時刻。Codex は更新のたびに refresh token を替えるので、Durable Object が変わったのを見て保存する */
function codexAuthAt() {
  try {
    return statSync(`${HOME}/${CODEX}/auth.json`).mtimeMs;
  } catch {
    return null;
  }
}

/** yonabe-env need が置いた足りない変数の名前（repo-env.mjs）。読めなくてもターンの数は返す */
function envNeed() {
  try {
    return take();
  } catch {
    return [];
  }
}

/** yonabe-project start が置いた頼み（projects.mjs）。読めなくてもターンの数は返す */
function projectStarts() {
  try {
    return takeStarts();
  } catch {
    return [];
  }
}

/** そのパスの t3 のプロジェクトの ID。無ければ null（github.mjs が使う） */
export function projectOf(path) {
  if (!path || !existsSync(DB)) return null;
  const db = new DatabaseSync(DB, { readOnly: true, timeout: 3000 });
  try {
    return db.prepare("SELECT project_id FROM projection_projects WHERE workspace_root = ? AND deleted_at IS NULL LIMIT 1").get(path)?.project_id ?? null;
  } finally {
    db.close();
  }
}

function tar(args, stdio) {
  const p = spawn("tar", args, { stdio });
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  const done = new Promise((ok, ng) => {
    p.on("error", ng);
    // 動いたまま取るときは「読む間に変わった」の 1 を許す。SQLite は別に一貫した写しを取っている
    p.on("close", (c) => (c === 0 || (c === 1 && args[0].startsWith("-c")) ? ok() : ng(new Error(`tar exit ${c}: ${err.slice(-400)}`))));
  });
  return { p, done };
}

async function save(live) {
  const t0 = Date.now();
  const stage = `${RUN}/stage`;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const excludes = [".credentials.json", ".claude/backups", "server-runtime.json", "*.sqlite-shm"].map((x) => `--exclude=${x}`);
  const staged = [];
  if (existsSync(`${HOME}/.claude.json`)) {
    const j = JSON.parse(readFileSync(`${HOME}/.claude.json`, "utf8"));
    for (const f of LOGIN_FIELDS) delete j[f];
    writeFileSync(`${stage}/.claude.json`, JSON.stringify(j), { mode: 0o600 });
    staged.push(".claude.json");
  }
  if (live && existsSync(DB)) {
    const src = new DatabaseSync(DB, { readOnly: true, timeout: 5000 });
    try {
      await sqliteBackup(src, `${stage}/${LIVE_DB}`);
    } finally {
      src.close();
    }
    staged.push(LIVE_DB);
    excludes.push("--exclude=.t3/userdata/statev2.sqlite", "--exclude=.t3/userdata/statev2.sqlite-wal");
  }
  const codex = CODEX_SKIP.map((x) => `--exclude=${CODEX}/${x}`);
  if (live) {
    const copied = await stageCodexDbs(`${stage}/${LIVE_CODEX}`);
    for (const n of copied) codex.push(`--exclude=${CODEX}/${n}`, `--exclude=${CODEX}/${n}-wal`);
    if (copied.length) staged.push(LIVE_CODEX);
  }
  const paths = PATHS.filter((x) => existsSync(`${HOME}/${x}`));
  const { p, done } = tar(["-cf", "-", ...excludes, "--anchored", ...codex, "--no-anchored", "-C", HOME, ...paths, "-C", stage, ...staged], ["ignore", "pipe", "pipe"]);
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const tmp = `${RUN}/save.tmp`;
  const sink = createWriteStream(tmp, { mode: 0o600 });
  sink.write(iv);
  await Promise.all([pipeline(p.stdout, createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: 3 } }), cipher, sink, { end: false }), done]);
  await new Promise((ok, ng) => sink.end(cipher.getAuthTag(), (e) => (e ? ng(e) : ok())));
  renameSync(tmp, `${RUN}/save.bin`);
  rmSync(stage, { recursive: true, force: true });
  return { path: `${RUN}/save.bin`, size: statSync(`${RUN}/save.bin`).size, ms: Date.now() - t0, live };
}

/**
 * Codex の SQLite（ログを除く）の一貫した写しを dir に取り、写せた名前を返す。Codex が開いたまま書いていても、写しは途中の状態にならない。
 * 写せなかったものは、tar がそのまま入れる
 */
async function stageCodexDbs(dir) {
  const home = `${HOME}/${CODEX}`;
  if (!existsSync(home)) return [];
  const copied = [];
  for (const n of readdirSync(home).filter((x) => x.endsWith(".sqlite") && !x.startsWith("logs_"))) {
    mkdirSync(dir, { recursive: true });
    try {
      const src = new DatabaseSync(`${home}/${n}`, { readOnly: true, timeout: 5000 });
      try {
        await sqliteBackup(src, `${dir}/${n}`);
      } finally {
        src.close();
      }
      copied.push(n);
    } catch {
      rmSync(`${dir}/${n}`, { force: true });
    }
  }
  return copied;
}

async function restore() {
  const t0 = Date.now();
  const file = `${RUN}/restore.bin`;
  const size = statSync(file).size;
  if (size <= IV + TAG) throw new Error("the backup file is too short");
  const iv = Buffer.alloc(IV);
  const tag = Buffer.alloc(TAG);
  const fd = openSync(file, "r");
  readSync(fd, iv, 0, IV, 0);
  readSync(fd, tag, 0, TAG, size - TAG);
  closeSync(fd);
  const decipher = createDecipheriv("aes-256-gcm", key(), iv);
  decipher.setAuthTag(tag);
  // 最後の認証タグまで確かめてから展開する。途中で切れたものや書き換えられたものは、ここで例外になる
  const plain = `${RUN}/restore.tar`;
  await pipeline(createReadStream(file, { start: IV, end: size - TAG - 1 }), decipher, createZstdDecompress(), createWriteStream(plain, { mode: 0o600 }));
  for (const x of [...PATHS, ".claude.json", LIVE_CODEX]) rmSync(`${HOME}/${x}`, { recursive: true, force: true });
  const { done } = tar(["-xf", plain, "-C", HOME], ["ignore", "ignore", "pipe"]);
  await done;
  if (existsSync(`${HOME}/${LIVE_DB}`)) renameSync(`${HOME}/${LIVE_DB}`, DB);
  if (existsSync(`${HOME}/${LIVE_CODEX}`)) {
    mkdirSync(`${HOME}/${CODEX}`, { recursive: true });
    for (const n of readdirSync(`${HOME}/${LIVE_CODEX}`)) renameSync(`${HOME}/${LIVE_CODEX}/${n}`, `${HOME}/${CODEX}/${n}`);
    rmSync(`${HOME}/${LIVE_CODEX}`, { recursive: true, force: true });
  }
  rmSync(plain, { force: true });
  rmSync(file, { force: true });
  return { ms: Date.now() - t0, size };
}

/** 名前は Durable Object の runFileName と同じ規則（英数字と ._- だけ）。それ以外の名前は書かない */
function runfiles() {
  const src = `${RUN}/runfiles.json`;
  const files = JSON.parse(readFileSync(src, "utf8"));
  mkdirSync(`${RUN}/runs`, { recursive: true });
  let n = 0;
  for (const [name, body] of Object.entries(files)) {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === ".." || typeof body !== "string") continue;
    writeFileSync(`${RUN}/runs/${name}`, body, { mode: 0o644 });
    n++;
  }
  rmSync(src, { force: true });
  return { written: n };
}

/**
 * PR が終わった worktree を片付ける。消してよいのは ~/.t3/worktrees の下で、変更も追跡していないファイルも無く、
 * HEAD が origin のどれかのブランチに含まれるものだけ。消してもローカルのブランチは残り、再開すると t3 が作り直す（確かめた）
 */
function prune(path) {
  const root = `${HOME}/.t3/worktrees/`;
  if (!path || !path.startsWith(root) || path.includes("/../")) return { removed: false, reason: "outside" };
  if (!existsSync(path)) return { removed: false, reason: "missing" };
  const git = (...args) => spawnSync("git", ["-C", path, ...args], { encoding: "utf8", timeout: 60_000 });
  const status = git("status", "--porcelain");
  if (status.status !== 0) return { removed: false, reason: "not-a-worktree" };
  if (status.stdout.trim()) return { removed: false, reason: "dirty" };
  const pushed = git("branch", "-r", "--contains", "HEAD");
  if (pushed.status !== 0 || !pushed.stdout.trim()) return { removed: false, reason: "unpushed" };
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim();
  if (!common) return { removed: false, reason: "not-a-worktree" };
  // --force を付けない。git も、変更のある worktree は消さない
  const rm = spawnSync("git", ["--git-dir", common, "worktree", "remove", path], { encoding: "utf8", timeout: 60_000 });
  return rm.status === 0 ? { removed: true } : { removed: false, reason: `git: ${rm.stderr.trim().slice(-200)}` };
}

function metrics() {
  const read = (f) => {
    try {
      return readFileSync(`/sys/fs/cgroup/${f}`, "utf8").trim();
    } catch {
      return null;
    }
  };
  const meminfo = Object.fromEntries(
    readFileSync("/proc/meminfo", "utf8").split("\n").filter(Boolean).map((l) => [l.split(":")[0], Number(l.split(/\s+/)[1]) * 1024]),
  );
  const ps = execFileSync("ps", ["-eo", "rss=,pcpu=,etimes=,comm="], { encoding: "utf8" })
    .trim().split("\n").map((l) => l.trim().split(/\s+/)).map(([rss, cpu, age, ...c]) => ({ rss: Number(rss) * 1024, cpu: Number(cpu), age: Number(age), comm: c.join(" ") }))
    .sort((a, b) => b.rss - a.rss);
  return {
    memCurrent: Number(read("memory.current")) || null,
    memPeak: Number(read("memory.peak")) || null,
    memTotal: meminfo.MemTotal,
    memAvailable: meminfo.MemAvailable,
    oomKill: Number(read("memory.events")?.match(/oom_kill (\d+)/)?.[1] ?? NaN) || 0,
    cpus: readFileSync("/proc/cpuinfo", "utf8").match(/^processor/gm)?.length ?? null,
    cpuMax: read("cpu.max"),
    loadavg: readFileSync("/proc/loadavg", "utf8").trim(),
    uptime: Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]),
    rssTotal: ps.reduce((a, x) => a + x.rss, 0),
    claudes: ps.filter((x) => x.comm.startsWith("claude")).length,
    top: ps.slice(0, 8),
  };
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  mkdirSync(RUN, { recursive: true });
  try {
    if (cmd === "turns") out(rest.includes("--env") ? { ...turns(), codexAuthAt: codexAuthAt(), envNeed: envNeed(), projectStarts: projectStarts() } : { ...turns(), codexAuthAt: codexAuthAt() });
    else if (cmd === "save") out(await save(rest.includes("--live")));
    else if (cmd === "restore") out(await restore());
    else if (cmd === "metrics") out(metrics());
    else if (cmd === "runfiles") out(runfiles());
    else if (cmd === "prune") out(prune(rest[0]));
    else throw new Error(`unknown command: ${cmd}`);
  } catch (e) {
    process.stderr.write(`${e?.message ?? e}\n`);
    process.exit(1);
  }
}
