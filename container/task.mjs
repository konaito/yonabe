// repo が .action/tasks.json で宣言した決まった命令を走らせる台本（#92、docs/04）。Worker の Durable Object が node の利用者の exec で呼ぶ。
//   node task.mjs start <run>   ACTION_TASK（JSON）の命令を、run ごとの git worktree で切り離して走らせ、すぐ戻る。2回目は走らせない
//   node task.mjs read <run>    状態と、伏せた出力の末尾を1行の JSON で出す
//   node task.mjs stop <run>    動いていれば組ごと止めて終わりの状態を書き、worktree を消す。状態と末尾は残す
//   node task.mjs clean <run>   動いていれば止め、置き場ごと消す。何度呼んでもよい
//
// Worker の exec は開いたまま待たない（#57）。命令は監督のプロセス（supervise）が見張り、状態をファイルに書く。
// 値（ACTION_TASK の中身と env の値）は、伏せる前の出力も含め、ファイルにも標準出力にも標準エラーにも出さない。
// run() は標準エラーの末尾をエラーの文に載せるので、失敗は決まった文で返す
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, chmodSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import { repoGit } from "./repo-git.mjs";

const RUN = process.env.AGENT_CLOUD_RUN ?? "/tmp/agent-cloud";
const HOME = process.env.AGENT_CLOUD_HOME ?? "/home/node";
const TASKS = `${RUN}/tasks`;
const SELF = fileURLToPath(import.meta.url);
const RUN_ID = /^r_[a-z0-9]{6,20}$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COMMIT = /^[0-9a-f]{40}$/;
const KEYS = new Set(["repo", "commit", "cwd", "argv", "timeoutSec", "env", "redact"]);
const MAX_ARGV = 32;
const MAX_ENV = 100;
const MAX_VALUE = 32 * 1024;
// setTimeout は約24.8日を超えると、すぐに発火する
const MAX_TIMEOUT_SEC = 7 * 24 * 3600;
const TAIL = 64 * 1024;
// 残す範囲の頭で切れた値の後ろ半分を捨てられるよう、値の上限の分だけ多く持つ
const RING = TAIL + MAX_VALUE;
const KILL_AFTER_MS = 3_000;
const WRITE_EVERY_MS = 1_000;
const DRAIN_MS = 2_000;
const MASK = "[redacted]";
const TOKEN = /(sk-ant-|github_pat_|gh[a-z]_)[A-Za-z0-9_-]+/g;
// 伏せる値の下限は Worker の taskOutput（lib/runs.ts）と同じにする。短い値まで伏せると、ふつうの文字が消える
const MIN_VALUE = 4;
const MIN_LINE = 8;
// Worker の startTask は180秒で切り、1回やり直す。それより先に自分で置き場を片付ける
const START_DEADLINE_MS = 150_000;
// start は監督を起こした直後に pid を書く。これを過ぎても pid が無ければ、start は途中で死んでいる
const PID_GRACE_MS = 30_000;

class Fail extends Error {}

const placeOf = (run) => `${TASKS}/${run}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseTask(raw) {
  let t;
  try {
    t = JSON.parse(raw ?? "");
  } catch {
    throw new Fail("ACTION_TASK is not valid JSON");
  }
  if (!t || typeof t !== "object" || Array.isArray(t)) throw new Fail("ACTION_TASK must be a JSON object");
  if (Object.keys(t).some((k) => !KEYS.has(k))) throw new Fail("ACTION_TASK has an unknown key");
  const { repo, commit, cwd = ".", argv, timeoutSec, env = {}, redact = null } = t;
  if (typeof repo !== "string" || !repo.startsWith("/") || repo.includes("\0")) throw new Fail("repo must be an absolute path");
  if (typeof commit !== "string" || !COMMIT.test(commit)) throw new Fail("commit must be 40 lowercase hex digits");
  if (typeof cwd !== "string" || !cwd || cwd.startsWith("/") || cwd.includes("\0") || cwd.split("/").includes("..")) throw new Fail("cwd must be a relative path without ..");
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > MAX_ARGV) throw new Fail(`argv must have 1 to ${MAX_ARGV} items`);
  if (!argv.every((a) => typeof a === "string" && !a.includes("\0")) || !argv[0]) throw new Fail("argv must be strings without NUL");
  if (!Number.isSafeInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT_SEC) throw new Fail("timeoutSec must be a positive integer");
  if (!env || typeof env !== "object" || Array.isArray(env)) throw new Fail("env must be a JSON object");
  const names = Object.keys(env);
  if (names.length > MAX_ENV) throw new Fail(`env must have at most ${MAX_ENV} names`);
  for (const name of names) {
    if (!NAME.test(name) || name === "HOME" || name === "PATH") throw new Fail("an env name is not valid");
    const v = env[name];
    if (typeof v !== "string" || v.includes("\0") || Buffer.byteLength(v) > MAX_VALUE) throw new Fail("an env value must be a string without NUL, at most 32KiB");
  }
  if (redact !== null && (!Array.isArray(redact) || redact.length > MAX_ENV || !redact.every((n) => typeof n === "string" && NAME.test(n)))) throw new Fail("redact must be a list of env names");
  return { repo, commit, cwd, argv, timeoutSec, env, redact };
}

function repoOf(repo) {
  try {
    const real = realpathSync(repo);
    if (real.startsWith(`${realpathSync(HOME)}/`) && existsSync(`${real}/.git`)) return real;
  } catch {}
  throw new Fail("repo is not a git repository under HOME");
}

function cwdIn(at, cwd) {
  try {
    const work = realpathSync(`${at}/work`);
    const p = realpathSync(`${work}/${cwd}`);
    if ((p === work || p.startsWith(`${work}/`)) && statSync(p).isDirectory()) return p;
  } catch {}
  throw new Fail("cwd is not a directory in the repository");
}

function readState(at) {
  try {
    return JSON.parse(readFileSync(`${at}/state.json`, "utf8"));
  } catch {
    return null;
  }
}

function writeState(at, s) {
  const tmp = `${at}/state.json.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  renameSync(tmp, `${at}/state.json`);
}

/** lost は、命令を始めた後に監督がいなくなり、終わり方が分からないまま組を止めたこと */
const EMPTY = { state: "missing", exitCode: null, signal: null, timedOut: false, stopped: false, lost: false, spawnError: null, bytes: 0, tail: "", startedAt: null, endedAt: null };
const view = (s) => (s ? Object.fromEntries(Object.keys(EMPTY).map((k) => [k, s[k] ?? EMPTY[k]])) : { ...EMPTY });

/** 書き換えられないディレクトリが残っても消せるよう、消せなければ自分の持ち物の権限を足してからもう一度消す */
function removeAll(path) {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch {}
  const open = (dir) => {
    try {
      chmodSync(dir, 0o700);
      for (const d of readdirSync(dir, { withFileTypes: true })) if (d.isDirectory()) open(`${dir}/${d.name}`);
    } catch {}
  };
  open(path);
  rmSync(path, { recursive: true, force: true });
}

function prune(at) {
  let repo;
  try {
    repo = repoOf(readFileSync(`${at}/repo`, "utf8"));
  } catch {
    return;
  }
  repoGit(["-C", repo])(["worktree", "prune"]);
}

function removeWork(at) {
  removeAll(`${at}/work`);
  prune(at);
}

function removePlace(at) {
  removeAll(`${at}/work`);
  prune(at);
  removeAll(at);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

const pidOf = (at) => {
  try {
    const pid = Number(readFileSync(`${at}/pid`, "utf8"));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
};

/** pid が使い回されていても見分けられるよう、Linux では命令の行に run があるかを見る */
function supervising(at, run, s) {
  const pid = pidOf(at);
  if (!pid) return !(typeof s?.startedAt === "number" && Date.now() - s.startedAt > PID_GRACE_MS);
  if (!existsSync("/proc/self")) return alive(pid);
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(run);
  } catch {
    return false;
  }
}

function signalGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {}
}

async function groupGone(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(-pid)) return true;
    await sleep(50);
  }
  return !alive(-pid);
}

/** 監督がいなくなったまま running と書かれた run を、組を止めて終わりにする */
async function settleLost(at, s, extra = {}) {
  if (s.child) {
    signalGroup(s.child, "SIGTERM");
    if (!(await groupGone(s.child, KILL_AFTER_MS))) signalGroup(s.child, "SIGKILL");
  }
  const now = readState(at) ?? s;
  if (now.state === "done") return now;
  const done = { ...now, ...extra, state: "done", lost: true, endedAt: now.endedAt ?? Date.now() };
  writeState(at, done);
  return done;
}

function start(run) {
  const deadline = Date.now() + START_DEADLINE_MS;
  const raw = process.env.ACTION_TASK;
  // repoGit は自分の環境変数を git に渡す
  delete process.env.ACTION_TASK;
  const task = parseTask(raw);
  const repo = repoOf(task.repo);
  mkdirSync(TASKS, { recursive: true, mode: 0o700 });
  const at = placeOf(run);
  try {
    mkdirSync(at, { mode: 0o700 });
  } catch (e) {
    if (e?.code === "EEXIST") return { started: false };
    throw e;
  }
  // Worker は切れた start を1回やり直す。置き場が残ると、やり直しが started:false を返して命令が一度も走らない
  try {
    writeFileSync(`${at}/repo`, repo, { mode: 0o600 });
    const git = repoGit(["-C", repo]);
    git(["worktree", "prune"]);
    try {
      git(["worktree", "add", "--detach", `${at}/work`, task.commit], Math.max(5_000, deadline - Date.now()));
    } catch {
      throw new Fail("could not check out the commit");
    }
    cwdIn(at, task.cwd);
    writeState(at, { ...EMPTY, state: "running", startedAt: Date.now(), child: null });
    const sup = spawn(process.execPath, [SELF, "supervise", run], { detached: true, stdio: "ignore", cwd: "/", env: { ...process.env, ACTION_TASK: raw } });
    if (!sup.pid) throw new Fail("could not start the supervisor");
    sup.unref();
    writeFileSync(`${at}/pid`, String(sup.pid), { mode: 0o600 });
  } catch (e) {
    removePlace(at);
    throw e;
  }
  return { started: true };
}

async function read(run) {
  const at = placeOf(run);
  const s = readState(at);
  if (s?.state === "running" && !supervising(at, run, s)) return view(await settleLost(at, s));
  return view(s);
}

async function stop(run) {
  const at = placeOf(run);
  let s = readState(at);
  if (!s) return view(null);
  if (s.state === "running") {
    writeFileSync(`${at}/stop`, "", { mode: 0o600 });
    const pid = pidOf(at);
    if (pid && supervising(at, run, s)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
      const end = Date.now() + KILL_AFTER_MS + DRAIN_MS + 3_000;
      while (readState(at)?.state !== "done" && Date.now() < end) await sleep(50);
    }
    s = readState(at) ?? s;
    if (s.state !== "done") {
      if (pid && supervising(at, run, s)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      s = await settleLost(at, s, { stopped: true });
    }
  }
  removeWork(at);
  return view(readState(at) ?? s);
}

async function clean(run) {
  const at = placeOf(run);
  if (!existsSync(at)) return { removed: false };
  if (readState(at)?.state === "running") await stop(run);
  removePlace(at);
  return { removed: true };
}

/**
 * 伏せる値。redact が無ければ（前の版の Worker）env の値を全部伏せる。値の全体と、前後の空白を除いた各行を、
 * 出力と同じ latin1 の文字列（UTF-8 のバイトを1字ずつ）にする
 */
function needlesOf(env, redact) {
  const values = redact ? redact.filter((n) => Object.hasOwn(env, n)).map((n) => env[n]) : Object.values(env);
  const parts = values.flatMap((v) => [v, ...v.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= MIN_LINE)]).filter((v) => v.length >= MIN_VALUE);
  return [...new Set(parts)].map((v) => Buffer.from(v, "utf8").toString("latin1")).sort((a, b) => b.length - a.length);
}

/** 走っている途中は、末尾が値の書きかけ（値の頭と同じ並び）なら、そこから後ろを出さない */
function heldBack(text, needles) {
  let cut = text.length;
  for (const n of needles) {
    for (let p = Math.max(0, text.length - n.length + 1); p < cut; p++) {
      if (text.charCodeAt(p) === n.charCodeAt(0) && n.startsWith(text.slice(p))) {
        cut = p;
        break;
      }
    }
  }
  return cut;
}

/**
 * 伏せた末尾。伏せる文は値より短いので、伏せてから 64KiB に切ると、リングの頭で切れた値の後ろ半分が入りうる。
 * リングが溢れた後は、生のバイトの位置で頭の MAX_VALUE を捨て、そこをまたぐ一致は丸ごと伏せてから切る
 */
function tailOf(buf, overflowed, final, needles) {
  const text = buf.toString("latin1");
  const spans = [];
  for (const n of needles) for (let i = text.indexOf(n); i !== -1; i = text.indexOf(n, i + 1)) spans.push([i, i + n.length]);
  for (const m of text.matchAll(TOKEN)) spans.push([m.index + m[1].length, m.index + m[0].length]);
  spans.sort((a, b) => a[0] - b[0]);
  const from = overflowed ? MAX_VALUE : 0;
  const end = final ? text.length : heldBack(text, needles);
  const parts = [];
  let pos = from;
  let i = 0;
  while (i < spans.length) {
    let [s, e] = spans[i++];
    while (i < spans.length && spans[i][0] <= e) e = Math.max(e, spans[i++][1]);
    if (e <= pos) continue;
    if (s >= end) break;
    if (s > pos) parts.push(text.slice(pos, s));
    parts.push(MASK);
    pos = e;
  }
  if (pos < end) parts.push(text.slice(pos, end));
  let bytes = Buffer.from(parts.join(""), "latin1");
  let trimmed = from > 0;
  if (bytes.length > TAIL) {
    bytes = bytes.subarray(bytes.length - TAIL);
    trimmed = true;
  }
  let k = 0;
  if (trimmed) while (k < bytes.length && k < 3 && (bytes[k] & 0xc0) === 0x80) k++;
  return bytes.subarray(k).toString("utf8");
}

async function supervise(run) {
  const raw = process.env.ACTION_TASK;
  delete process.env.ACTION_TASK;
  const at = placeOf(run);
  let stopped = false;
  let child = null;
  let killTimer = null;
  const term = () => {
    signalGroup(child?.pid, "SIGTERM");
    killTimer ??= setTimeout(() => signalGroup(child?.pid, "SIGKILL"), KILL_AFTER_MS);
  };
  process.on("SIGTERM", () => {
    stopped = true;
    term();
  });
  const base = readState(at);
  if (!base || base.state !== "running") return;
  try {
    mkdirSync(`${at}/supervised`);
  } catch {
    return;
  }
  const finish = (s) => writeState(at, { ...base, ...s, state: "done", stopped: stopped || existsSync(`${at}/stop`), endedAt: Date.now() });
  let task;
  let cwd;
  try {
    task = parseTask(raw);
    cwd = cwdIn(at, task.cwd);
  } catch {
    return finish({ spawnError: "the task could not be read" });
  }
  if (stopped || existsSync(`${at}/stop`)) return finish({});

  const needles = needlesOf(task.env, task.redact);
  let ring = Buffer.alloc(0);
  let bytes = 0;
  let written = -1;
  let timedOut = false;
  const startedAt = Date.now();
  const snapshot = (final) => ({ bytes, tail: tailOf(ring, bytes > ring.length, final, needles), timedOut });
  const take = (chunk) => {
    bytes += chunk.length;
    ring = Buffer.concat([ring, chunk]);
    if (ring.length > RING) ring = Buffer.from(ring.subarray(ring.length - RING));
  };

  const ended = await new Promise((resolve) => {
    try {
      child = spawn(task.argv[0], task.argv.slice(1), { cwd, env: { HOME, PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", ...task.env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return resolve({ error: e });
    }
    child.once("error", (e) => {
      if (!child.pid) resolve({ error: e });
    });
    if (!child.pid) return;
    writeState(at, { ...base, startedAt, child: child.pid });
    for (const s of [child.stdout, child.stderr]) s.on("data", take);
    const tick = setInterval(() => {
      if (bytes === written) return;
      written = bytes;
      writeState(at, { ...base, startedAt, child: child.pid, ...snapshot(false) });
    }, WRITE_EVERY_MS);
    const limit = setTimeout(() => {
      timedOut = true;
      term();
    }, task.timeoutSec * 1000);
    if (stopped || existsSync(`${at}/stop`)) {
      stopped = true;
      term();
    }
    child.once("exit", (code, signal) => {
      clearInterval(tick);
      clearTimeout(limit);
      resolve({ code, signal, at: Date.now() });
    });
  });

  if (ended.error) {
    const code = typeof ended.error?.code === "string" && /^[A-Z0-9_]+$/.test(ended.error.code) ? ` (${ended.error.code})` : "";
    return finish({ startedAt, spawnError: `could not start the command${code}` });
  }
  clearTimeout(killTimer);
  signalGroup(child.pid, "SIGKILL");
  // setsid で組を抜けた孫が出力を持ったままでも、待ち続けない
  await Promise.race([Promise.all([child.stdout, child.stderr].map((s) => new Promise((r) => (s.readableEnded || s.destroyed ? r() : s.once("close", r))))), sleep(DRAIN_MS)]);
  child.stdout.destroy();
  child.stderr.destroy();
  const signo = ended.signal ? constants.signals[ended.signal] : null;
  const exitCode = ended.code ?? (signo ? 128 + signo : null);
  writeState(at, { ...base, startedAt, child: child.pid, ...snapshot(true), state: "done", exitCode, signal: ended.signal ?? null, stopped: stopped || existsSync(`${at}/stop`), endedAt: ended.at });
}

const [cmd, run] = process.argv.slice(2);
try {
  if (!RUN_ID.test(run ?? "")) throw new Fail("the run id is not valid");
  let r;
  if (cmd === "start") r = start(run);
  else if (cmd === "read") r = await read(run);
  else if (cmd === "stop") r = await stop(run);
  else if (cmd === "clean") r = await clean(run);
  else if (cmd === "supervise") {
    await supervise(run);
    process.exit(0);
  } else throw new Fail("unknown command");
  process.stdout.write(JSON.stringify(r) + "\n");
} catch (e) {
  const why = e instanceof Fail ? e.message : `${cmd} failed${typeof e?.code === "string" && /^[A-Z0-9_]+$/.test(e.code) ? ` (${e.code})` : ""}`;
  process.stderr.write(`task: ${why}\n`);
  process.exit(1);
}
