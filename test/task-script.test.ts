// コンテナの task.mjs（repo が宣言した決まった命令を走らせる台本、#92）を、ホストの node で流す。
// 本番と同じく、台本に渡す環境変数は PATH と ACTION_TASK と置き場の上書きだけにする（exec は HOME を継がない）
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "container/task.mjs");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "action-task-")));
const HOME = join(dir, "home");
const RUN = join(dir, "run");
const REPO = join(HOME, "work/acme/app");
const LONG = 30_000;

const git = (...args: string[]) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).trim();
mkdirSync(join(REPO, "sub"), { recursive: true });
git("init", "-q");
writeFileSync(join(REPO, "sub/keep"), "x\n");
symlinkSync("../..", join(REPO, "out"));
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
const COMMIT = git("rev-parse", "HEAD");

type Read = { state: string; exitCode: number | null; signal: string | null; timedOut: boolean; stopped: boolean; lost: boolean; spawnError: string | null; bytes: number; tail: string; startedAt: number | null; endedAt: number | null };
const started: string[] = [];
let seq = 0;
const newRun = () => `r_t${String(process.pid).padStart(6, "0")}x${++seq}`;
const place = (run: string) => join(RUN, "tasks", run);

function task(cmd: string, run: string, spec?: object | string) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", AGENT_CLOUD_HOME: HOME, AGENT_CLOUD_RUN: RUN };
  if (spec !== undefined) env.ACTION_TASK = typeof spec === "string" ? spec : JSON.stringify(spec);
  const t0 = Date.now();
  const r = spawnSync("node", [SCRIPT, cmd, run], { env, encoding: "utf8", timeout: LONG });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", ms: Date.now() - t0 };
}
const spec = (o: Record<string, unknown> = {}) => ({ repo: REPO, commit: COMMIT, cwd: ".", argv: ["sh", "-c", "echo hi"], timeoutSec: 60, env: {}, ...o });
function start(o: Record<string, unknown> = {}, run = newRun()) {
  started.push(run);
  const r = task("start", run, spec(o));
  return { run, ...r };
}
const read = (run: string): Read => {
  const r = task("read", run);
  expect(r.code).toBe(0);
  return JSON.parse(r.out);
};
async function until(run: string, ok: (r: Read) => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = read(run);
    if (ok(r)) return r;
    if (Date.now() > end) throw new Error(`待ちきれなかった: ${JSON.stringify(r).slice(0, 300)}`);
    await Bun.sleep(100);
  }
}
const done = (run: string, ms?: number) => until(run, (r) => r.state === "done", ms);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid: number, ms = 5_000) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await Bun.sleep(50);
  return !alive(pid);
}
const worktrees = () => git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;
/** 置き場の下の全部のファイルの中身（worktree は repo の写しなので除く） */
function filesOf(at: string): string {
  if (!existsSync(at)) return "";
  return readdirSync(at, { withFileTypes: true })
    .filter((d) => d.name !== "work")
    .map((d) => (d.isDirectory() ? filesOf(join(at, d.name)) : d.isFile() ? readFileSync(join(at, d.name), "latin1") : ""))
    .join("\n");
}

afterAll(() => {
  for (const run of started) task("clean", run);
  rmSync(dir, { recursive: true, force: true });
});

describe("start と read", () => {
  test(
    "終了コード0: repo の根からの cwd で動き、標準出力と標準エラーをまとめて返す",
    async () => {
      const { run, code, out } = start({ cwd: "sub", argv: ["sh", "-c", "pwd; echo out; echo err >&2"] });
      expect({ code, out: out.trim() }).toEqual({ code: 0, out: '{"started":true}' });
      const r = await done(run);
      expect(r).toMatchObject({ state: "done", exitCode: 0, signal: null, timedOut: false, stopped: false, lost: false, spawnError: null });
      expect(r.tail).toContain(`${place(run)}/work/sub\n`);
      expect(r.tail).toContain("out\n");
      expect(r.tail).toContain("err\n");
      expect(r.bytes).toBe(Buffer.byteLength(r.tail));
      expect(r.startedAt).toBeNumber();
      expect(r.endedAt!).toBeGreaterThanOrEqual(r.startedAt!);
    },
    LONG,
  );

  test(
    "終了コード3は3のまま返す",
    async () => {
      const { run } = start({ argv: ["sh", "-c", "echo before; exit 3"] });
      expect(await done(run)).toMatchObject({ state: "done", exitCode: 3, signal: null, spawnError: null, tail: "before\n" });
    },
    LONG,
  );

  test(
    "命令に渡す環境変数は HOME、PATH、宣言した名前だけ",
    async () => {
      const { run } = start({ argv: ["env"], env: { MY_VAR: "value-of-my-var" } });
      const r = await done(run);
      const names = r.tail.split("\n").filter(Boolean).map((l) => l.slice(0, l.indexOf("=")));
      expect(names.sort()).toEqual(["HOME", "MY_VAR", "PATH"]);
      expect(r.tail).toContain(`HOME=${HOME}\n`);
      expect(r.tail).toContain("MY_VAR=[redacted]\n");
    },
    LONG,
  );

  test(
    "命令を始められない（ENOENT）ときは done、終了コード null、spawnError に理由。値は理由に入れない",
    async () => {
      const { run, code } = start({ argv: ["no-such-command-for-action"], env: { V: "value-in-spawn-error-test" } });
      expect(code).toBe(0);
      const r = await done(run);
      expect(r).toMatchObject({ state: "done", exitCode: null, signal: null, timedOut: false });
      expect(r.spawnError).toBeString();
      expect(r.spawnError).not.toContain("value-in-spawn-error-test");
    },
    LONG,
  );

  test(
    "start は命令の終わりを待たずに戻り、走っている間の read は running と途中の出力を返す",
    async () => {
      const { run, ms } = start({ argv: ["sh", "-c", "echo first; sleep 30"] });
      expect(ms).toBeLessThan(10_000);
      const r = await until(run, (x) => x.tail.includes("first"));
      expect(r).toMatchObject({ state: "running", exitCode: null, endedAt: null });
      expect(task("stop", run).code).toBe(0);
    },
    LONG,
  );

  test(
    "出力が 64KiB を超えたら末尾 64KiB を返し、bytes は全部の数",
    async () => {
      const dots = ".".repeat(50);
      const all = [...Array(4000).keys()].map((i) => `line-${i}-${dots}\n`).join("") + "last\n";
      const { run } = start({ argv: ["sh", "-c", `i=0; while [ $i -lt 4000 ]; do echo "line-$i-${dots}"; i=$((i+1)); done; echo last`] });
      const r = await done(run);
      expect(r.exitCode).toBe(0);
      expect(r.bytes).toBe(all.length);
      expect(r.tail).toBe(all.slice(-64 * 1024));
    },
    LONG,
  );

  test("無い run の read は missing", () => {
    expect(read("r_nosuchrun1")).toMatchObject({ state: "missing", exitCode: null, lost: false, tail: "", bytes: 0 });
  });
});

describe("値を伏せる", () => {
  test(
    "4文字未満の値は伏せない。前後の空白を除いた8文字以上の行は伏せる（Worker の taskOutput と同じ下限）",
    async () => {
      const { run } = start({
        argv: ["sh", "-c", 'echo "2026-12-19 run 1 of 10 abcd"; echo "line: spaced-line-xyz"'],
        env: { FLAG: "1", ON: "yes", FOUR: "abcd", MULTI: "  spaced-line-xyz  \nother" },
      });
      expect((await done(run)).tail).toBe("2026-12-19 run 1 of 10 [redacted]\nline: [redacted]\n");
    },
    LONG,
  );

  test(
    "redact があれば、その名前の値だけを伏せる。env に無い名前は無視する",
    async () => {
      const { run } = start({
        argv: ["sh", "-c", 'echo "$PUBLIC $SECRET"'],
        env: { PUBLIC: "public-value-aaa", SECRET: "secret-value-bbb" },
        redact: ["SECRET", "NOT_IN_ENV"],
      });
      expect((await done(run)).tail).toBe("public-value-aaa [redacted]\n");
      const { run: none } = start({ argv: ["sh", "-c", 'echo "$PUBLIC"'], env: { PUBLIC: "public-value-aaa" }, redact: [] });
      expect((await done(none)).tail).toBe("public-value-aaa\n");
    },
    LONG,
  );

  test(
    "env の値、複数行の値の8文字以上の各行、トークンの形を伏せ、ファイルにも残さない",
    async () => {
      const token = `ghp_${"Ab1".repeat(12)}`;
      const multi = "line-one-aaaa\nline-two-bbbb\nshort";
      const { run } = start({
        argv: ["sh", "-c", 'echo "mark-before $ONE $ONE"; echo "only $(printf %s "$MULTI" | sed -n 2p)"; echo "tok $TOK_TEXT"; echo short; echo mark-after'],
        env: { ONE: "s3cr3t-value-123456", MULTI: multi, TOK_TEXT: "" },
      });
      // TOK_TEXT は空の値。トークンは値として渡さず、形だけで伏せる
      const r = await done(run);
      expect(r.tail).toBe("mark-before [redacted] [redacted]\nonly [redacted]\ntok \nshort\nmark-after\n");
      const { run: run2 } = start({ argv: ["sh", "-c", `echo "tok ${token}"`] });
      const r2 = await done(run2);
      expect(r2.tail).toStartWith("tok ghp_");
      expect(r2.tail).toContain("[redacted]");
      expect(r2.tail).not.toContain("Ab1Ab1");
      for (const at of [place(run), place(run2)]) {
        const files = filesOf(at);
        expect(files).toContain("[redacted]");
        for (const v of ["s3cr3t-value-123456", "line-two-bbbb", "Ab1Ab1"]) expect(files).not.toContain(v);
      }
    },
    LONG,
  );

  test(
    "残す範囲の頭で切れた値の後ろ半分も出さない（伏せると文が縮み、頭が 64KiB に入る場合）",
    async () => {
      const big = Array.from({ length: 32 * 1024 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
      const { run } = start({
        argv: ["sh", "-c", 'printf "%s%s%s" "$BIG" "$BIG" "$BIG"; head -c 16380 /dev/zero | tr "\\0" .; echo end'],
        env: { BIG: big },
      });
      const r = await done(run);
      expect(r.exitCode).toBe(0);
      expect(r.bytes).toBe(3 * 32 * 1024 + 16384);
      expect(r.tail).toEndWith(".end\n");
      expect(r.tail).toContain("[redacted]");
      expect(r.tail).not.toMatch(/[A-Z]/);
      expect(filesOf(place(run))).not.toMatch(/[A-Z]{8}/);
    },
    LONG,
  );

  test(
    "走っている途中に書きかけの値の前半を出さない",
    async () => {
      const value = "QWERTYUIOPASDFGHJKLZXCVBNMQWERTY";
      const { run } = start({
        argv: ["sh", "-c", 'echo begin; printf %s "$(printf %s "$V" | cut -c1-16)"; sleep 4; printf "%s\\n" "$(printf %s "$V" | cut -c17-)"; echo end'],
        env: { V: value },
      });
      await until(run, (x) => x.tail.includes("begin"));
      await Bun.sleep(2_500);
      const mid = read(run);
      expect(mid.state).toBe("running");
      expect(mid.tail).not.toMatch(/[A-Z]/);
      const r = await done(run);
      expect(r.tail).toBe("begin\n[redacted]\nend\n");
    },
    LONG,
  );
});

describe("止める", () => {
  test(
    "時間切れは TERM を無視する組も3秒後に KILL し、timedOut にする",
    async () => {
      const pids = join(dir, "pids-timeout");
      const { run } = start({ timeoutSec: 1, argv: ["sh", "-c", 'trap "" TERM; (trap "" TERM; sleep 300) & echo $! > "$PIDS"; sleep 300'], env: { PIDS: pids } });
      const r = await done(run, 15_000);
      expect(r).toMatchObject({ state: "done", timedOut: true, stopped: false, signal: "SIGKILL", exitCode: 137 });
      expect(r.endedAt! - r.startedAt!).toBeGreaterThanOrEqual(3_500);
      expect(await gone(Number(readFileSync(pids, "utf8")))).toBeTrue();
    },
    LONG,
  );

  test(
    "命令の本体が終わった後に組に残ったものを KILL し、出力を持ったままでも終わりを待ち続けない",
    async () => {
      const pids = join(dir, "pids-left");
      const { run } = start({ argv: ["sh", "-c", 'sleep 300 & echo $! > "$PIDS"; echo bye'], env: { PIDS: pids } });
      const r = await done(run, 10_000);
      expect(r).toMatchObject({ exitCode: 0, timedOut: false, tail: "bye\n" });
      expect(await gone(Number(readFileSync(pids, "utf8")))).toBeTrue();
    },
    LONG,
  );

  test(
    "stop は組を止めて stopped を書き、worktree を消す。何度呼んでもよい",
    async () => {
      const pids = join(dir, "pids-stop");
      const before = worktrees();
      const { run } = start({ argv: ["sh", "-c", 'echo $$ > "$PIDS"; echo up; sleep 300'], env: { PIDS: pids } });
      await until(run, (x) => x.tail.includes("up"));
      expect(worktrees()).toBe(before + 1);
      const s = task("stop", run);
      expect(s.code).toBe(0);
      expect(JSON.parse(s.out)).toMatchObject({ state: "done", stopped: true, timedOut: false });
      expect(read(run)).toMatchObject({ state: "done", stopped: true, tail: "up\n" });
      expect(await gone(Number(readFileSync(pids, "utf8")))).toBeTrue();
      expect(existsSync(join(place(run), "work"))).toBeFalse();
      expect(worktrees()).toBe(before);
      expect(task("stop", run).code).toBe(0);
      expect(JSON.parse(task("stop", "r_nosuchrun2").out)).toMatchObject({ state: "missing" });
    },
    LONG,
  );

  test(
    "監督がいなくなったら、read は組を止めて done と lost を返す。spawnError は null のまま",
    async () => {
      const pids = join(dir, "pids-lost");
      const { run } = start({ argv: ["sh", "-c", 'echo $$ > "$PIDS"; echo up; sleep 300'], env: { PIDS: pids } });
      await until(run, (x) => x.tail.includes("up"));
      process.kill(Number(readFileSync(join(place(run), "pid"), "utf8")), "SIGKILL");
      const r = await done(run, 15_000);
      expect(r).toMatchObject({ state: "done", lost: true, spawnError: null, exitCode: null, stopped: false, tail: "up\n" });
      expect(r.endedAt).toBeNumber();
      expect(await gone(Number(readFileSync(pids, "utf8")))).toBeTrue();
      expect(read(run)).toEqual(r);
    },
    LONG,
  );

  test(
    "監督がいなくなった後の stop は、組を止めて stopped と lost を書く",
    async () => {
      const pids = join(dir, "pids-lost-stop");
      const { run } = start({ argv: ["sh", "-c", 'echo $$ > "$PIDS"; echo up; sleep 300'], env: { PIDS: pids } });
      await until(run, (x) => x.tail.includes("up"));
      process.kill(Number(readFileSync(join(place(run), "pid"), "utf8")), "SIGKILL");
      const s = task("stop", run);
      expect(s.code).toBe(0);
      expect(JSON.parse(s.out)).toMatchObject({ state: "done", stopped: true, lost: true, spawnError: null });
      expect(await gone(Number(readFileSync(pids, "utf8")))).toBeTrue();
      expect(existsSync(join(place(run), "work"))).toBeFalse();
    },
    LONG,
  );

  test("pid を書く前に start が死んで30秒たった running は、read が lost で終わらせる。30秒たっていなければ running のまま", () => {
    const fresh = newRun();
    const old = newRun();
    started.push(fresh, old);
    for (const [run, at] of [[fresh, Date.now()], [old, Date.now() - 60_000]] as const) {
      mkdirSync(place(run), { recursive: true });
      writeFileSync(join(place(run), "state.json"), JSON.stringify({ state: "running", exitCode: null, signal: null, timedOut: false, stopped: false, spawnError: null, bytes: 0, tail: "", startedAt: at, endedAt: null, child: null }));
    }
    expect(read(fresh).state).toBe("running");
    expect(read(old)).toMatchObject({ state: "done", lost: true, spawnError: null });
  });

  test(
    "clean は置き場と worktree を消す。動いていれば先に止め、何度呼んでもよい",
    async () => {
      const before = worktrees();
      const { run } = start({ argv: ["sh", "-c", "echo x"] });
      await done(run);
      expect(worktrees()).toBe(before + 1);
      const c = task("clean", run);
      expect({ code: c.code, out: JSON.parse(c.out) }).toEqual({ code: 0, out: { removed: true } });
      expect(existsSync(place(run))).toBeFalse();
      expect(worktrees()).toBe(before);
      expect(JSON.parse(task("clean", run).out)).toEqual({ removed: false });
      expect(read(run).state).toBe("missing");

      const pids = join(dir, "pids-clean");
      const { run: busy } = start({ argv: ["sh", "-c", 'echo $$ > "$PIDS"; echo up; sleep 300'], env: { PIDS: pids } });
      await until(busy, (x) => x.tail.includes("up"));
      expect(task("clean", busy).code).toBe(0);
      expect(await gone(Number(readFileSync(pids, "utf8")))).toBeTrue();
      expect(existsSync(place(busy))).toBeFalse();
      expect(worktrees()).toBe(before);
    },
    LONG,
  );
});

describe("start を2回呼ぶ、断る", () => {
  test(
    "同じ run の2回目の start は命令を走らせず started:false で0",
    async () => {
      const count = join(dir, "count");
      const o = { argv: ["sh", "-c", 'echo x >> "$COUNT"'], env: { COUNT: count } };
      const { run, out } = start(o);
      expect(JSON.parse(out)).toEqual({ started: true });
      const again = task("start", run, spec(o));
      expect({ code: again.code, out: JSON.parse(again.out) }).toEqual({ code: 0, out: { started: false } });
      await done(run);
      expect(JSON.parse(task("start", run, spec(o)).out)).toEqual({ started: false });
      await Bun.sleep(500);
      expect(readFileSync(count, "utf8")).toBe("x\n");
    },
    LONG,
  );

  const bad: [string, Record<string, unknown> | string][] = [
    ["cwd の ..", { cwd: "../app" }],
    ["cwd の途中の ..", { cwd: "sub/../.." }],
    ["絶対パスの cwd", { cwd: "/tmp" }],
    ["repo が HOME の外", { repo: dir }],
    ["repo に .git が無い", { repo: join(HOME, "work") }],
    ["commit が40桁の16進でない", { commit: "HEAD" }],
    ["argv が空", { argv: [] }],
    ["argv に NUL", { argv: ["echo", "a\u0000b"] }],
    ["argv が33個", { argv: Array(33).fill("x") }],
    ["timeoutSec が0", { timeoutSec: 0 }],
    ["timeoutSec が整数でない", { timeoutSec: 1.5 }],
    ["env に HOME", { env: { HOME: "/x" } }],
    ["env に PATH", { env: { PATH: "/x" } }],
    ["env の名前が不正", { env: { "A-B": "x" } }],
    ["env の値が文字列でない", { env: { A: 1 } }],
    ["env の値が 32KiB を超える", { env: { A: "x".repeat(32 * 1024 + 1) } }],
    ["知らないキー", { extra: 1 }],
    ["redact が配列でない", { redact: "SECRET_X" }],
    ["redact の名前が不正", { redact: ["a-b"] }],
  ];
  for (const [name, o] of bad) {
    test(`断る: ${name}。置き場を作らず、標準エラーに値を出さない`, () => {
      const run = newRun();
      const r = task("start", run, spec({ ...(o as object), env: { SECRET_X: "value-not-in-errors-1", ...((o as { env?: object }).env ?? {}) } }));
      expect(r.code).not.toBe(0);
      expect(r.out).toBe("");
      expect(r.err).toStartWith("task: ");
      expect(r.err).not.toContain("value-not-in-errors-1");
      expect(existsSync(place(run))).toBeFalse();
    });
  }

  test("ACTION_TASK が JSON でなければ、入力を写さずに断る", () => {
    const run = newRun();
    const r = task("start", run, '{"repo":"value-not-in-errors-2"');
    expect(r.code).not.toBe(0);
    expect(r.err).toStartWith("task: ");
    expect(r.err).not.toContain("value-not-in-errors-2");
    expect(existsSync(place(run))).toBeFalse();
  });

  test("run の形が合わなければ断る", () => {
    for (const run of ["r_ABC123", "r_abc", "x_abcdef", "r_abcdef/../x", `r_${"a".repeat(21)}`]) {
      const r = task("read", run);
      expect(r.code).not.toBe(0);
      expect(r.err).toStartWith("task: ");
    }
  });

  const late: [string, Record<string, unknown>][] = [
    ["commit が repo に無い", { commit: "0123456789abcdef0123456789abcdef01234567" }],
    ["cwd が無い", { cwd: "nope" }],
    ["cwd がファイル", { cwd: "sub/keep" }],
    ["cwd が symlink で worktree の外を指す", { cwd: "out" }],
  ];
  for (const [name, o] of late) {
    test(`監督を起こす前の失敗（${name}）は、置き場と worktree を消して0以外。やり直しの start は走る`, async () => {
      const run = newRun();
      started.push(run);
      const before = worktrees();
      const r = task("start", run, spec(o));
      expect(r.code).not.toBe(0);
      expect(r.err).toStartWith("task: ");
      expect(existsSync(place(run))).toBeFalse();
      expect(worktrees()).toBe(before);
      const again = task("start", run, spec({ argv: ["sh", "-c", "echo retried"] }));
      expect(JSON.parse(again.out)).toEqual({ started: true });
      expect(await done(run)).toMatchObject({ exitCode: 0, tail: "retried\n" });
    }, LONG);
  }
});
