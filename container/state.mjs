// コンテナの中の状態を扱う台本。Worker の Durable Object が exec で呼び、結果を標準出力の JSON 1行で読む。
//   node state.mjs turns [--env]      動いているターンの数、一番新しいターンの依頼か終わりの時刻（latestTurnAt）、Codex のログインを書いた時刻（codexAuthAt）。--env なら、足りない変数の名前（envNeed、repo-env.mjs の take）と、
//                                     repo で始める頼み（projectStarts、projects.mjs の takeStarts）も読んで消す
//                                     --moved=<時刻> なら、その時刻から後に動いた会話（moved）も返す。時刻が空なら全部（#94）
//   node state.mjs transcript <スレッド>   会話の題と、行を開いたときの中身（docs/05 の「会話の中身の写し」）
//   node state.mjs save [--live] [--no-claude-config]   保存する場所を1つの暗号化したファイルにまとめる（/tmp/agent-cloud/save.bin）。
//                                     --no-claude-config なら、~/.claude のうち main から写す分（CLAUDE_CONFIG）を入れない。main 以外の台は起こすたびに写すため
//   node state.mjs restore            /tmp/agent-cloud/restore.bin を復号して元の場所へ戻す
//   node state.mjs claude-save <指紋>  ~/.claude のうち main 以外の台に写す分を、1つの暗号化したファイルにまとめる（/tmp/agent-cloud/claude-config.bin）。
//                                     写す分の名前、大きさ、時刻から作った指紋が前と同じなら、何も作らない
//   node state.mjs claude-apply       /tmp/agent-cloud/claude-config-in.bin を復号し、~/.claude の写す分だけを置き換える。projects などは消さない
//   node state.mjs metrics            メモリ、CPU、プロセス
//   node state.mjs runfiles           /tmp/agent-cloud/runfiles.json（{名前: 中身}）を、歯止めが読む run のファイルとして書く
//   node state.mjs prune <worktree>   変更も、node_modules のほかの無視されたファイルも無く、HEAD が origin のどれかのブランチに含まれる worktree を消す。ブランチは残す
//   node state.mjs left <worktree> <branch> <base>   worktree に残るもの。origin の base より進んだコミットか push したブランチ（kept）と、変更（changes）
// save、restore、claude-save、claude-apply の鍵は AGENT_CLOUD_BACKUP_KEY（base64 の32バイト。ファイルごとに使い捨て）で受ける。
//
// 保存しないもの: Claude.ai のログイン（.credentials.json）、.claude.json のログインの欄、その写しが入る .claude/backups。
// T3 Code の診断の記録と、Claude Code が送れなかった利用統計も入れない（RECORDS_SKIP）。
// 画面から入れた Claude と GitHub の認証の情報は、環境変数と /tmp にだけあるので、ここには入らない（docs/03）。
// Codex と Antigravity CLI のログインは保存する。Codex は ~/.codex/auth.json、agy は .t3/userdata の下にある（docs/09）。
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, closeSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { createZstdCompress, createZstdDecompress, constants } from "node:zlib";
import { takeStarts } from "./projects.mjs";
import { take } from "./repo-env.mjs";
import { hasChanges, repoGit } from "./repo-git.mjs";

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
/**
 * 起動にも会話の表示と再開にも読まれない記録。t3 0.1.16 では、trace は診断の画面と t3 trace、provider と event-loop-stalls は調べものだけが読む。
 * logs を丸ごと外さないのは、logs/terminals に端末の表示の続きがあるため（t3 の terminal/Manager.ts の readHistory）
 */
const RECORDS_SKIP = [".t3/userdata/logs/server.trace.ndjson*", ".t3/userdata/logs/event-loop-stalls.ndjson*", ".t3/userdata/logs/provider", ".claude/telemetry"].map((x) => `--exclude=${x}`);
const LOGIN_FIELDS = ["oauthAccount", "primaryApiKey", "customApiKeyResponses"];
// 許可リストにするのは、Claude Code が記録の置き場を足しても写さないため。plugins の data はトークンを置く plugin がありうる。.trash は外した版
const CLAUDE_CONFIG = ["settings.json", "CLAUDE.md", "rules", "skills", "commands", "agents", "output-styles", "workflows", "plugins", "hooks"].map((x) => `.claude/${x}`);
const CLAUDE_CONFIG_SKIP = [".claude/plugins/data", ".claude/plugins/.trash", ".claude/plugins/store"];
// Claude Code 2.1.347 は、会話を始めるたびに plugin の版ごとの .in_use と plugins/store を書き直す。写すと、変えていない ~/.claude でも毎回写しを作り直す
const CLAUDE_CONFIG_SKIP_NAMES = [".in_use"];
// 値そのものか、認証の値を作る命令なので写さない（docs/03）
const SETTINGS_DROP = ["env", "apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh", "otelHeadersHelper", "customHeadersHelper"];
/** 動いたまま取った DB の写し。tar の除外の名前とぶつからないよう別の名前で入れ、戻すときに元の場所へ移す */
const LIVE_DB = ".agent-cloud-live.sqlite";
const LIVE_CODEX = ".agent-cloud-live-codex";
const IV = 12;
const TAG = 16;

const out = (v) => process.stdout.write(JSON.stringify(v) + "\n");
const key = () => {
  const k = Buffer.from(process.env.AGENT_CLOUD_BACKUP_KEY ?? "", "base64");
  delete process.env.AGENT_CLOUD_BACKUP_KEY;
  if (k.length !== 32) throw new Error("AGENT_CLOUD_BACKUP_KEY must be 32 bytes in base64");
  return k;
};

/**
 * 進んでいるターン。waiting（利用者の返事待ち）は数えない。
 * latestTurnAt は、一番新しいターンの依頼か終わりの時刻（ミリ秒）。見回りの間に始まって終わったターンを、止めるまでの時間に数える（#72）
 */
function turns() {
  if (!existsSync(DB)) return { active: 0, waiting: 0 };
  const db = new DatabaseSync(DB, { readOnly: true, timeout: 3000 });
  try {
    const rows = runRows(db);
    const n = (s) => Number(rows.find((r) => r.status === s)?.n ?? 0);
    const latest = Math.max(...rows.map((r) => Date.parse(r.at ?? "")).filter(Number.isFinite));
    return { active: n("preparing") + n("queued") + n("starting") + n("running"), waiting: n("waiting"), completed: n("completed"), failed: n("failed") + n("interrupted") + n("cancelled"), ...(Number.isFinite(latest) ? { latestTurnAt: latest } : {}) };
  } finally {
    db.close();
  }
}

const MOVED_MAX = 2000;
/** 項目は会話の時刻を進めずに変わることがある（t3 の再起動の後始末など）ので、両方の時刻を見る。読めなくてもターンの数は返す */
function moved(since) {
  if (!existsSync(DB)) return [];
  const db = new DatabaseSync(DB, { readOnly: true, timeout: 3000 });
  try {
    return db
      .prepare(
        `SELECT thread_id AS thread, max(at) AS at FROM (
           SELECT thread_id, updated_at AS at FROM orchestration_v2_projection_threads WHERE updated_at >= ?
           UNION ALL SELECT thread_id, max(updated_at) FROM orchestration_v2_projection_turn_items WHERE updated_at >= ? GROUP BY thread_id
         ) WHERE thread_id IN (SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL)
         GROUP BY thread_id ORDER BY at DESC, thread_id LIMIT ?`,
      )
      .all(since, since, MOVED_MAX);
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/** t3 が画面の一覧（snapshot）から中身を抜くか切る型（t3 の WireProjection.ts の projectTurnItemForWire） */
const DETAIL_TYPES = ["command_execution", "file_change", "dynamic_tool", "subagent", "handoff", "notification", "checkpoint"];
const STRING_MAX = 64 * 1024;
const ITEMS_MAX = 2 * 1024 * 1024;
const CUT = "\n(cut by the action app)";

function shorten(v, onCut) {
  if (typeof v === "string") {
    if (v.length <= STRING_MAX) return v;
    onCut();
    return v.slice(0, STRING_MAX) + CUT;
  }
  if (Array.isArray(v)) return v.map((x) => shorten(x, onCut));
  if (!v || typeof v !== "object") return v;
  const { data, ...rest } = v;
  const image = v.type === "image" && typeof data === "string";
  return Object.fromEntries(Object.entries(image ? rest : v).map(([k, x]) => [k, shorten(x, onCut)]));
}

/** 分けた会話（fork）の画面には、元の会話の行も並ぶ */
function forkedFrom(db, thread) {
  const ids = [thread];
  for (let at = thread; ids.length < 20; ) {
    const row = db.prepare("SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(at);
    const lineage = row ? JSON.parse(row.payload_json).lineage : null;
    if (lineage?.relationshipToParent !== "fork" || typeof lineage.parentThreadId !== "string" || ids.includes(lineage.parentThreadId)) break;
    ids.push((at = lineage.parentThreadId));
  }
  return ids;
}

/** 上限まで、その会話の新しい項目から入れる */
function transcript(thread) {
  const db = new DatabaseSync(DB, { readOnly: true, timeout: 3000 });
  try {
    const items = {};
    const dropped = [];
    let size = 0;
    const rows = db.prepare(`SELECT turn_item_id AS id, payload_json AS body FROM orchestration_v2_projection_turn_items WHERE thread_id = ? AND type IN (${DETAIL_TYPES.map(() => "?").join()}) ORDER BY ordinal DESC`);
    for (const from of forkedFrom(db, thread))
      for (const { id, body } of rows.iterate(from, ...DETAIL_TYPES)) {
        try {
          let cut = false;
          const item = shorten(JSON.parse(body), () => (cut = true));
          const length = Buffer.byteLength(JSON.stringify(item));
          if (size + length > ITEMS_MAX) {
            dropped.push(id);
            continue;
          }
          size += length;
          items[id] = item;
          if (cut) dropped.push(id);
        } catch {
          dropped.push(id);
        }
      }
    return { title: db.prepare("SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(thread)?.title ?? "", items, dropped };
  } finally {
    db.close();
  }
}

/** completed_at は t3 0.1.16 の列。無い版でもターンの数は読む */
function runRows(db) {
  try {
    return db.prepare("SELECT status, count(*) AS n, max(coalesce(completed_at, requested_at)) AS at FROM orchestration_v2_projection_runs GROUP BY status").all();
  } catch {
    return db.prepare("SELECT status, count(*) AS n FROM orchestration_v2_projection_runs GROUP BY status").all();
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

/** action-env need が置いた足りない変数の名前（repo-env.mjs）。読めなくてもターンの数は返す */
function envNeed() {
  try {
    return take();
  } catch {
    return [];
  }
}

/** action-project start が置いた頼み（projects.mjs）。読めなくてもターンの数は返す */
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

/**
 * 持ち主の権限が dir（file があればファイルは file）に足りないものへ足し、元に戻す関数を返す。exec は root の capability を
 * 持たないので（lib/exec-caps.ts）、会話が chmod 000 にしたものは、足さないと読めない。開けたディレクトリの中も見るため、無くなるまで探す
 */
function loosen(paths, dir, file) {
  const changed = [];
  const lacks = (type, bits) => ["-type", type, "!", "-perm", `-${bits.toString(8)}`];
  const tests = ["(", ...lacks("d", dir), ...(file ? ["-o", ...lacks("f", file)] : []), ")", "-printf", "%y %m %p\\0"];
  for (;;) {
    const found = spawnSync("find", [...paths, ...tests], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout.split("\0").filter(Boolean);
    if (!found.length) break;
    for (const line of found) {
      const [, type, octal, path] = line.match(/^(.) (\d+) (.*)$/s);
      const mode = parseInt(octal, 8);
      chmodSync(path, mode | (type === "d" ? dir : file));
      changed.push([path, mode]);
    }
  }
  return () => {
    for (const [path, mode] of changed.reverse())
      try {
        chmodSync(path, mode);
      } catch {}
  };
}

async function save(live, withClaudeConfig) {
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
  const claudeConfig = withClaudeConfig ? [] : CLAUDE_CONFIG.map((x) => `--exclude=${x}`);
  const paths = PATHS.filter((x) => existsSync(`${HOME}/${x}`));
  const tmp = `${RUN}/save.tmp`;
  await packTo(["-cf", "-", ...excludes, "--anchored", ...RECORDS_SKIP, ...codex, ...claudeConfig, "--no-anchored", "-C", HOME, ...paths, "-C", stage, ...staged], tmp, key(), paths);
  renameSync(tmp, `${RUN}/save.bin`);
  rmSync(stage, { recursive: true, force: true });
  return { path: `${RUN}/save.bin`, size: statSync(`${RUN}/save.bin`).size, ms: Date.now() - t0, live };
}

async function packTo(args, file, secret, paths) {
  const pack = async () => {
    const { p, done } = tar(args, ["ignore", "pipe", "pipe"]);
    const iv = randomBytes(IV);
    const cipher = createCipheriv("aes-256-gcm", secret, iv);
    const sink = createWriteStream(file, { mode: 0o600 });
    sink.write(iv);
    const ends = await Promise.allSettled([pipeline(p.stdout, createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: 3 } }), cipher, sink, { end: false }), done]);
    const unwritten = await new Promise((ok) => sink.end(ends[0].status === "fulfilled" ? cipher.getAuthTag() : undefined, ok));
    const failed = ends.find((x) => x.status === "rejected")?.reason ?? unwritten;
    if (failed) throw failed;
  };
  try {
    await pack();
  } catch (e) {
    if (!/Permission denied/.test(e?.message ?? "")) throw e;
    const undo = loosen(paths.map((x) => `${HOME}/${x}`), 0o500, 0o400);
    try {
      await pack();
    } finally {
      undo();
    }
  }
}

const READ_SIZE = 1024 * 1024;
/** 最後の認証タグまで確かめてから、中身を HOME に展開する関数を返す。途中で切れたものや書き換えられたものは、展開する前にここで例外になる */
async function checkSealed(file) {
  const t0 = Date.now();
  const size = statSync(file).size;
  if (size <= IV + TAG) throw new Error("the backup file is too short");
  const iv = Buffer.alloc(IV);
  const tag = Buffer.alloc(TAG);
  const fd = openSync(file, "r");
  readSync(fd, iv, 0, IV, 0);
  readSync(fd, tag, 0, TAG, size - TAG);
  closeSync(fd);
  const secret = key();
  const decipher = () => createDecipheriv("aes-256-gcm", secret, iv).setAuthTag(tag);
  const sealed = () => createReadStream(file, { start: IV, end: size - TAG - 1, highWaterMark: READ_SIZE });
  const check = decipher();
  for await (const chunk of sealed()) check.update(chunk);
  check.final();
  const unpack = async () => {
    const { p, done } = tar(["-xf", "-", "-C", HOME], ["pipe", "ignore", "pipe"]);
    // p.stdin を pipeline に渡さない。tar が全部読んで先に終わると、node が stdin を閉じ、正しい退避でも「Premature close」で落ちることがある
    p.stdin.on("error", () => {});
    const feed = pipeline(sealed(), decipher(), createZstdDecompress(), async (plain) => {
      for await (const chunk of plain) await new Promise((ok, ng) => p.stdin.write(chunk, (e) => (e ? ng(e) : ok())));
    }).finally(() => p.stdin.end());
    const ends = await Promise.allSettled([done, feed]);
    const failed = ends.find((x) => x.status === "rejected");
    if (failed) throw failed.reason;
  };
  return { size, checkMs: Date.now() - t0, unpack };
}

function settingsForUnits(j) {
  for (const k of SETTINGS_DROP) delete j[k];
  const values = (v) => (v && typeof v === "object" ? Object.values(v) : []);
  for (const m of values(j.extraKnownMarketplaces)) if (m?.source && typeof m.source === "object") for (const k of ["headers", "headersHelper"]) delete m.source[k];
  for (const group of values(j.hooks).flat()) for (const h of Array.isArray(group?.hooks) ? group.hooks : []) if (h?.type === "http") delete h.headers;
  return j;
}

// symlink はたどらない。たどると、写さないもの（projects、Codex のログイン）がリンクから入る
async function claudeSave(prev) {
  const t0 = Date.now();
  const paths = CLAUDE_CONFIG.filter((x) => lstatSync(`${HOME}/${x}`, { throwIfNoEntry: false }));
  const prune = [...CLAUDE_CONFIG_SKIP.map((x) => ["-path", x]), ...CLAUDE_CONFIG_SKIP_NAMES.map((x) => ["-name", x])].flatMap((t, i) => (i ? ["-o", ...t] : t));
  // ディレクトリの時刻は、中で一時のファイルを作って消すだけでも変わるので、指紋に入れない
  const entry = ["(", "-type", "d", "-printf", "%p\\t%y\\t%m\\0", ")", "-o", "-printf", "%p\\t%y\\t%s\\t%T@\\t%m\\t%l\\0"];
  const listed = paths.length ? spawnSync("find", [...paths, "(", ...prune, ")", "-prune", "-o", ...entry], { cwd: HOME, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout : "";
  const fingerprint = createHash("sha256").update(listed.split("\0").sort().join("\0")).digest("hex");
  if (fingerprint === prev) return { changed: false, fingerprint };
  const stage = `${RUN}/claude-stage`;
  rmSync(stage, { recursive: true, force: true });
  const staged = [];
  const file = lstatSync(`${HOME}/.claude/settings.json`, { throwIfNoEntry: false });
  let settings = file ? (file.isFile() ? "unreadable" : "link") : "none";
  if (file?.isFile()) {
    try {
      const j = JSON.parse(readFileSync(`${HOME}/.claude/settings.json`, "utf8"));
      if (j && typeof j === "object" && !Array.isArray(j)) {
        mkdirSync(`${stage}/.claude`, { recursive: true });
        writeFileSync(`${stage}/.claude/settings.json`, JSON.stringify(settingsForUnits(j), null, 2), { mode: 0o600 });
        staged.push(".claude/settings.json");
        settings = "copied";
      }
    } catch {}
  }
  const fromHome = paths.filter((x) => !(x === ".claude/settings.json" && file?.isFile()));
  const tmp = `${RUN}/claude-config.tmp`;
  const args = ["-cf", "-", "--anchored", ...CLAUDE_CONFIG_SKIP.map((x) => `--exclude=${x}`), "--no-anchored", ...CLAUDE_CONFIG_SKIP_NAMES.map((x) => `--exclude=${x}`), "--files-from=/dev/null", "-C", HOME, ...fromHome];
  await packTo(staged.length ? [...args, "-C", stage, ...staged] : args, tmp, key(), fromHome);
  renameSync(tmp, `${RUN}/claude-config.bin`);
  rmSync(stage, { recursive: true, force: true });
  return { changed: true, fingerprint, path: `${RUN}/claude-config.bin`, size: statSync(`${RUN}/claude-config.bin`).size, ms: Date.now() - t0, settings };
}

async function claudeApply() {
  const t0 = Date.now();
  const file = `${RUN}/claude-config-in.bin`;
  try {
    const { size, unpack } = await checkSealed(file);
    for (const x of CLAUDE_CONFIG) rmSync(`${HOME}/${x}`, { recursive: true, force: true });
    mkdirSync(`${HOME}/.claude`, { recursive: true });
    await unpack();
    return { ms: Date.now() - t0, size };
  } finally {
    rmSync(file, { force: true });
  }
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
  try {
    const { size, checkMs, unpack } = await checkSealed(file);
    for (const x of [...PATHS, ".claude.json", LIVE_CODEX]) rmSync(`${HOME}/${x}`, { recursive: true, force: true });
    await unpack();
    if (existsSync(`${HOME}/${LIVE_DB}`)) renameSync(`${HOME}/${LIVE_DB}`, DB);
    if (existsSync(`${HOME}/${LIVE_CODEX}`)) {
      mkdirSync(`${HOME}/${CODEX}`, { recursive: true });
      for (const n of readdirSync(`${HOME}/${LIVE_CODEX}`)) renameSync(`${HOME}/${LIVE_CODEX}/${n}`, `${HOME}/${CODEX}/${n}`);
      rmSync(`${HOME}/${LIVE_CODEX}`, { recursive: true, force: true });
    }
    return { ms: Date.now() - t0, checkMs, size };
  } finally {
    rmSync(file, { force: true });
  }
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
 * worktree を片付ける。消してよいのは ~/.t3/worktrees の下で、変更も追跡していないファイルも無く、
 * HEAD が origin のどれかのブランチに含まれるものだけ。無視されたファイルは git が変更に数えず、worktree remove も断らずに消すので、
 * 人が置いた .env などを失わないよう、node_modules のほかにあれば残す（#105）。消してもローカルのブランチは残り、再開すると t3 が作り直す（確かめた）
 */
function prune(path) {
  const root = `${HOME}/.t3/worktrees/`;
  if (!path || !path.startsWith(root) || path.includes("/../")) return { removed: false, reason: "outside" };
  if (!existsSync(path)) return { removed: false, reason: "missing" };
  // 読めないディレクトリの中身は、git が変更に数えない。書けないディレクトリは、途中まで消してから止まる
  const undo = loosen([path], 0o700);
  const keep = (reason) => {
    undo();
    return { removed: false, reason };
  };
  let common;
  try {
    const git = repoGit(["-C", path]);
    if (hasChanges(path, git)) return keep("dirty");
    if (!git(["branch", "-r", "--contains", "HEAD"])) return keep("unpushed");
    if (git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).split("\0").some((x) => x && !/(^|\/)node_modules\/$/.test(x))) return keep("ignored");
    common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  } catch {
    return keep("not-a-worktree");
  }
  try {
    // --force を付けない。git も、変更のある worktree は消さない
    repoGit(["--git-dir", common])(["worktree", "remove", path]);
    return { removed: true };
  } catch (e) {
    return keep(`git: ${String(e?.stderr ?? "").trim().slice(-200)}`);
  }
}

function left(path, branch, base) {
  const git = repoGit(["-C", path]);
  const changes = hasChanges(path, git);
  const ahead = Number(git(["rev-list", "--count", `origin/${base}..HEAD`]));
  let pushed = true;
  try {
    git(["rev-parse", "-q", "--verify", `refs/remotes/origin/${branch}`]);
  } catch {
    pushed = false;
  }
  return { kept: ahead > 0 || pushed, changes };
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
    if (cmd === "turns") {
      const since = rest.find((x) => x.startsWith("--moved="))?.slice("--moved=".length);
      const env = rest.includes("--env");
      out({ ...turns(), codexAuthAt: codexAuthAt(), ...(env ? { envNeed: envNeed(), projectStarts: projectStarts() } : {}), ...(since === undefined ? {} : { moved: moved(since) }) });
    } else if (cmd === "transcript") out(transcript(rest[0]));
    else if (cmd === "save") out(await save(rest.includes("--live"), !rest.includes("--no-claude-config")));
    else if (cmd === "restore") out(await restore());
    else if (cmd === "claude-save") out(await claudeSave(rest[0] ?? ""));
    else if (cmd === "claude-apply") out(await claudeApply());
    else if (cmd === "metrics") out(metrics());
    else if (cmd === "runfiles") out(runfiles());
    else if (cmd === "prune") out(prune(rest[0]));
    else if (cmd === "left") out(left(...rest));
    else throw new Error(`unknown command: ${cmd}`);
  } catch (e) {
    process.stderr.write(`${e?.message ?? e}\n`);
    process.exit(1);
  }
}
