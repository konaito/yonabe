import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readLimits } from "../lib/limits";
import { render, TABLES } from "../lib/messages";
import {
  addNeed,
  checkName,
  checkRepoSize,
  checkValue,
  envReadyText,
  needsEnvComment,
  parseReports,
  publicEnv,
  readyThreads,
  RESERVED_NAMES,
  RESERVED_PREFIXES,
  resumable,
  RESUME_WINDOW_MS,
  type RepoEnv,
} from "../lib/repo-env";
import { buildPrompt, nextStep, type Run, type ThreadView } from "../lib/runs";

const now = Date.UTC(2026, 11, 16, 3);
const limits = readLimits({});
const JA = /[ぁ-んァ-ヶ一-龠、。「」（）]/;
const env = (p: Partial<RepoEnv> = {}): RepoEnv => ({ repo: "octo/app", vars: {}, need: {}, ...p });
const run = (p: Partial<Run> = {}): Run => ({
  id: "r_abc123def",
  repo: "octo/app",
  issue: 12,
  title: "Fix",
  source: null,
  model: null,
  state: "running",
  createdAt: now - 60_000,
  updatedAt: now - 60_000,
  startedAt: now - 60_000,
  branch: "yonabe/issue-12-123def",
  base: "main",
  threadId: "mcp:t1",
  turns: 1,
  answered: 0,
  nudged: 0,
  retries: 0,
  sentRunCount: 1,
  tokenId: "tok",
  ...p,
});
const ended: ThreadView = { status: "completed", pendingRequestCount: 0, runCount: 1, failureText: "", lastReply: "Need DATABASE_URL" };

test("名前は英数字と _ で、歯止めと中継の目印を上書きできる名前は断る", () => {
  for (const ok of ["DATABASE_URL", "STRIPE_SECRET_KEY", "_PRIVATE", "a1", "OPENAI_API_KEY", "NPM_TOKEN"]) expect([ok, checkName(ok)]).toEqual([ok, null]);
  for (const bad of ["", "1ABC", "A-B", "A B", "A=B", "x".repeat(129), "Ä"]) expect([bad, checkName(bad)?.code]).toEqual([bad, "env_name_invalid"]);
  for (const reserved of [
    "PATH", "HOME", "GIT_CONFIG_COUNT", "GIT_CONFIG_VALUE_0", "GIT_DIR", "GH_TOKEN", "GH_HOST", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE", "T3CODE_THREAD_ID", "LD_PRELOAD", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "BASH_ENV", "ENV", "SHELL",
    "AGENT_CLOUD_SECRET", "YONABE_X", "HTTPS_PROXY", "https_proxy", "SSL_CERT_FILE", "path",
  ])
    expect([reserved, checkName(reserved)?.code]).toEqual([reserved, "env_name_reserved"]);
});

test("値は1文字以上で、NUL を含まず、32KiB まで。改行と引用符はそのまま受ける", () => {
  expect(checkValue("postgres://u:p@h/db")).toBeNull();
  expect(checkValue("-----BEGIN KEY-----\nabc\n-----END KEY-----\n")).toBeNull();
  expect(checkValue(`it's "q" $HOME \`x\``)).toBeNull();
  expect(checkValue("")?.code).toBe("env_value_invalid");
  expect(checkValue("a\0b")?.code).toBe("env_value_invalid");
  expect(checkValue(42 as unknown as string)?.code).toBe("env_value_invalid");
  expect(checkValue("あ".repeat(11_000))?.code).toBe("env_value_too_long");
});

test("1つの repo の変数は50個まで、コンテナに渡す JSON は100KB まで", () => {
  const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`V${i}`, "x"]));
  expect(checkRepoSize(many)).toBeNull();
  expect(checkRepoSize({ ...many, V50: "x" })?.code).toBe("env_repo_too_many");
  expect(checkRepoSize({ A: "x".repeat(30_000), B: "x".repeat(30_000), C: "\n".repeat(25_000) })?.code).toBe("env_repo_too_large");
});

test("画面に返すのは名前と時刻だけで、包んだ値は返さない", () => {
  const e = env({ vars: { B: { box: "SEALED-B", savedAt: 2 }, A: { box: "SEALED-A", savedAt: 1 } }, need: { C: { at: 3, threads: ["mcp:t1"] } } });
  const p = publicEnv(e);
  expect(p).toEqual({ repo: "octo/app", vars: [{ name: "A", savedAt: 1 }, { name: "B", savedAt: 2 }], need: [{ name: "C", at: 3 }] });
  expect(JSON.stringify(p)).not.toContain("SEALED");
});

test("コンテナからの知らせは、形の合う repo と名前だけを受ける。断る名前と数の多いものは捨てる", () => {
  const raw = [
    { repo: "Octo/App", names: ["DATABASE_URL", "bad-name", "GH_TOKEN", "DATABASE_URL"], thread: "mcp:t1", at: now },
    { repo: "not a repo", names: ["A"], thread: "mcp:t2", at: now },
    { repo: "octo/app", names: Array.from({ length: 30 }, (_, i) => `N${i}`), thread: "x y z", at: now },
    "garbage",
    null,
  ];
  const r = parseReports(raw);
  expect(r).toEqual([
    { repo: "Octo/App", names: ["DATABASE_URL"], thread: "mcp:t1" },
    { repo: "octo/app", names: Array.from({ length: 20 }, (_, i) => `N${i}`), thread: null },
  ]);
  expect(parseReports({ not: "an array" })).toEqual([]);
  expect(parseReports(Array.from({ length: 80 }, () => ({ repo: "o/r", names: ["A"], thread: null }))).length).toBe(50);
});

test("足りない名前は、保存済みのものを除いて足し、同じ名前はスレッドをまとめる。repo ごとに50個まで", () => {
  let e = env({ vars: { SET: { box: "b", savedAt: 1 } } });
  e = addNeed(e, ["SET", "DATABASE_URL"], "mcp:t1", now);
  e = addNeed(e, ["DATABASE_URL"], "mcp:t2", now + 1);
  e = addNeed(e, ["DATABASE_URL"], "mcp:t1", now + 2);
  expect(e.need).toEqual({ DATABASE_URL: { at: now + 2, threads: ["mcp:t1", "mcp:t2"] } });
  for (let i = 0; i < 60; i++) e = addNeed(e, [`N${i}`], null, now);
  expect(Object.keys(e.need).length).toBe(50);
});

test("名前を保存すると、そのスレッドの足りない名前が全部そろったときだけ続ける", () => {
  const before = env({ need: { A: { at: 1, threads: ["mcp:t1", "mcp:t2"] }, B: { at: 1, threads: ["mcp:t2"] } } });
  expect(readyThreads(before, "A")).toEqual(["mcp:t1"]);
  expect(readyThreads(before, "B")).toEqual([]);
  const afterA = env({ need: { B: { at: 1, threads: ["mcp:t2"] } } });
  expect(readyThreads(afterA, "B")).toEqual(["mcp:t2"]);
});

test("続ける run は、同じ repo で needs-env で終わり、名前が全部そろい、7日以内で、まだ続けていないものだけ", () => {
  const vars = { DATABASE_URL: { box: "b", savedAt: now }, API_KEY: { box: "b", savedAt: now } };
  const failed = (p: Partial<Run>) =>
    run({ state: "failed", endedAt: now - 3_600_000, envNeeded: ["DATABASE_URL"], error: { kind: "needs-env", message: { code: "run_needs_env", args: { names: "DATABASE_URL" } } }, ...p });
  const runs = [
    failed({ id: "r_same" }),
    failed({ id: "r_upper", repo: "Octo/App" }),
    failed({ id: "r_other_repo", repo: "octo/other" }),
    failed({ id: "r_missing", envNeeded: ["DATABASE_URL", "NOT_SET"] }),
    failed({ id: "r_old", endedAt: now - RESUME_WINDOW_MS - 1 }),
    failed({ id: "r_done", envResumed: "r_next" }),
    failed({ id: "r_no_thread", threadId: undefined }),
    failed({ id: "r_other_kind", error: { kind: "no-pr", message: "x" } }),
    run({ id: "r_active", envNeeded: ["DATABASE_URL"] }),
  ];
  expect(resumable(runs, env({ vars }), now).map((r) => r.id)).toEqual(["r_same", "r_upper"]);
  expect(resumable(runs, env({ repo: "octo/other", vars }), now).map((r) => r.id)).toEqual(["r_other_repo"]);
});

test("足りない変数を知らせた run は、PR が無ければ催促せず needs-env で終える", () => {
  expect(nextStep(run({ envNeeded: ["DATABASE_URL"] }), ended, now, limits)).toEqual({ do: "check-pr" });
  const s = nextStep(run({ envNeeded: ["DATABASE_URL", "API_KEY"] }), ended, now, limits, true);
  expect(s.do).toBe("fail");
  if (s.do !== "fail") return;
  expect(s.error.kind).toBe("needs-env");
  expect(s.stop).toBe(false);
  expect(render(s.error.message, "en")).toContain("DATABASE_URL, API_KEY");
  expect(nextStep(run(), ended, now, limits, true)).toMatchObject({ do: "send", kind: "nudge" });
});

test("値がそろって続ける run は、元が issue なら PR を確かめる。ほかの続きはターンが終われば終わり", () => {
  expect(nextStep(run({ kind: "follow-up", expectPr: true }), ended, now, limits)).toEqual({ do: "check-pr" });
  expect(nextStep(run({ kind: "follow-up", expectPr: true }), ended, now, limits, true)).toMatchObject({ do: "send", kind: "nudge" });
  expect(nextStep(run({ kind: "follow-up" }), ended, now, limits)).toEqual({ do: "done" });
  expect(nextStep(run({ kind: "follow-up", envNeeded: ["X"] }), ended, now, limits)).toMatchObject({ do: "fail", error: { kind: "needs-env" } });
});

test("issue へのコメントと続きの文は英語だけで、名前を並べ、値と Yonabe のホストを書かない", () => {
  const c = needsEnvComment(run(), ["DATABASE_URL", "API_KEY"]);
  expect(JA.test(c)).toBe(false);
  expect(c).toContain("`DATABASE_URL`");
  expect(c).toContain("`API_KEY`");
  expect(c).toContain("octo/app");
  expect(c).not.toMatch(/https?:\/\//);
  const t = envReadyText(["DATABASE_URL"]);
  expect(JA.test(t)).toBe(false);
  expect(t).toContain("DATABASE_URL");
});

test("run の依頼に、足りない変数を名前だけで知らせて PR を出さずに終える決まりがある", () => {
  const p = buildPrompt(run(), { title: "t", body: "b", author: "a", association: "OWNER", comments: [] });
  expect(p).toContain("yonabe-env need");
});

test("文の表に、足りない変数の run の文がある", () => {
  expect(Object.keys(TABLES.ERRORS)).toContain("run_needs_env");
});

test("コンテナの yonabe-env が断る名前は、Worker が断る名前と同じ", () => {
  const sh = readFileSync(join(import.meta.dir, "..", "container", "yonabe-env.sh"), "utf8");
  const list = (v: string) => (new RegExp(`^${v}="([^"]*)"$`, "m").exec(sh)?.[1] ?? "").trim().split(/\s+/).filter(Boolean).sort();
  expect(list("RESERVED")).toEqual([...RESERVED_NAMES].sort());
  expect(list("RESERVED_PREFIX")).toEqual([...RESERVED_PREFIXES].sort());
});

test("bash の読み取り専用の名前は断る。値を読む1行が失敗して、その repo の Bash が動かなくなるため", () => {
  for (const n of ["UID", "EUID", "PPID", "SHELLOPTS", "BASHOPTS", "BASH_VERSINFO", "GROUPS"]) expect([n, checkName(n)?.code]).toEqual([n, "env_name_reserved"]);
});
