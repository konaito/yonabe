import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, sourceFiles } from "./files";
import type { Panel, Step } from "./fixtures/fake-agent-browser";

const FAKE = join(root, "test/fixtures/fake-agent-browser.ts");
const SLOW = 30_000;

function start(steps: Step[], { seconds, env }: { seconds?: string; env?: Record<string, string> } = {}) {
  return cloud(["start", ...(seconds ? [seconds] : [])], steps, env);
}

function cloud(argv: string[], steps: Step[] = [], env: Record<string, string> = {}, input = "") {
  const dir = mkdtempSync(join(tmpdir(), "yonabe-cloud-sh-"));
  const bin = join(dir, "agent-browser");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, "steps.json"), JSON.stringify(steps));
  const { ANTHROPIC_API_KEY: _key, AC_ENV_FILE: _file, ...inherited } = process.env;
  const opts = {
    cwd: dir,
    env: { ...inherited, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, AC_URL: "http://yonabe.invalid", AC_SESSION: "yonabe-fake", AC_PROFILE: dir, ...env },
  };
  const found = Bun.spawnSync(["bash", "-c", "command -v agent-browser"], opts).stdout.toString().trim();
  if (found !== bin) throw new Error(`偽の agent-browser が先頭に無い: ${found}`);
  const r = Bun.spawnSync(["bash", join(root, "scripts/cloud.sh"), ...argv], { ...opts, stdin: Buffer.from(input) });
  const file = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  const calls = file("calls.log");
  const count = (line: string) => calls.split("\n").filter((c) => c === line).length;
  const sent = Number(file("sent") || 0);
  const submitted = file("submitted.log").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>);
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), calls, count, sent, submitted, failures: file("failures.log") };
}

const stopped: Step = { dom: "stopped", api: "stopped" };
const starting: Step = { dom: "starting", api: "starting" };
const opened: Step = { dom: "", api: "running", path: "/" };

test("cloud.sh start は、押した直後の stopped を失敗と読まず、t3 の画面が出るまで待つ", () => {
  const r = start([stopped, stopped, starting, starting, opened]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(r.out)).toEqual({ openSeconds: expect.any(Number), marks: { ready: 1 } });
  expect(r.calls).toContain("click #start");
}, SLOW);

test("cloud.sh start は、前の失敗の文が残っていても、起動を待つ", () => {
  const old = { error: "前の起動の失敗", lastError: "前の起動の失敗" };
  const r = start([{ ...stopped, ...old }, { ...stopped, ...old }, starting, opened]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
}, SLOW);

test("cloud.sh start は、起動の途中で止まったら、待ち続けずに理由を付けて失敗にする", () => {
  const r = start([stopped, starting, { dom: "stopping", api: "stopping" }, { ...stopped, error: "起動に失敗", lastError: "起動に失敗" }]);
  expect(r.code).toBe(1);
  expect(r.out).toBe("");
  expect(r.err).toMatch(/^FAIL: .*起動に失敗/);
}, SLOW);

test("cloud.sh start は、押しても stopped のままなら、画面に一度出て消えた理由も付けて失敗にする", () => {
  const r = start([stopped, { ...stopped, error: "今月の上限" }, stopped], { env: { AC_START_GRACE: "3" } });
  expect(r.code).toBe(1);
  expect(r.err).toMatch(/^FAIL: .*今月の上限/);
}, SLOW);

test("cloud.sh start は、上限の秒数を過ぎても starting なら、いまの状態を付けて失敗にする", () => {
  const r = start([stopped, starting], { seconds: "2" });
  expect(r.code).toBe(1);
  expect(r.err).toMatch(/^FAIL: 2秒.*starting/);
}, SLOW);

const draft = { FAKE_PATH: "/draft/d1" };
const ENTER = "press Enter";
const RESEND = "find role button click --name Submit message --exact";

test("cloud.sh send は、Enter で送れたら、それ以上押さない", () => {
  const r = cloud(["send", "hello"], [], draft);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect([r.count(ENTER), r.count(RESEND), r.sent]).toEqual([1, 0, 1]);
}, SLOW);

test("cloud.sh send は、Enter が拾われず文が欄に残っていたら、1回だけ送り直す", () => {
  const r = cloud(["send", "hello"], [], { ...draft, FAKE_DROP_SEND: "1" });
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect([r.count(ENTER), r.count(RESEND), r.count("find role textbox fill hello --name Message"), r.sent]).toEqual([1, 1, 1, 1]);
}, SLOW);

test("cloud.sh send は、送り直しても送れなければ、それ以上押さずに失敗にする", () => {
  const r = cloud(["send", "hello"], [], { ...draft, FAKE_DROP_SEND: "2" });
  expect(r.code).toBe(1);
  expect(r.err).toMatch(/^FAIL: /);
  expect([r.count(ENTER), r.count(RESEND), r.sent]).toEqual([1, 1, 0]);
}, SLOW);

test("cloud.sh send は、Enter の後に欄が読めなければ、送り直さずに失敗にする", () => {
  const r = cloud(["send", "hello"], [], { ...draft, FAKE_DROP_SEND: "1", FAKE_AFTER_SEND: "unreadable" });
  expect(r.code).toBe(1);
  expect(r.err).toMatch(/^FAIL: .*送り直さずに止める/);
  expect([r.count(ENTER), r.count(RESEND)]).toEqual([1, 0]);
}, SLOW);

test("cloud.sh turn は、Stop generation を見逃しても、終わったターンの数が増えたら終わりにする", () => {
  const r = cloud(["turn", "hello", "5"], [], draft);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual({ turnSeconds: expect.any(Number), shown: "" });
  expect(r.sent).toBe(1);
}, SLOW);

test("cloud.sh turn は、Stop generation を見逃したターンが失敗で終わったら、失敗にする", () => {
  const r = cloud(["turn", "hello", "5"], [], { ...draft, FAKE_TURN: "fails" });
  expect(r.code).toBe(1);
  expect(r.out).toBe("");
  expect(r.err).toMatch(/^FAIL: ターンが失敗した/);
}, SLOW);

// macOS の /bin/bash 3.2 は UTF-8 のロケールで、$seen） の「）」の先頭のバイトまで変数の名前に読み、set -u で落ちる
test("台本は、$ の変数のすぐ後に ASCII でない文字を続けず、${…} で区切る", () => {
  const shells = sourceFiles("scripts", "container", "deploy", ".claude").filter((f) => f.endsWith(".sh") || /^#!.*\b(ba)?sh\b/.test(readFileSync(join(root, f), "utf8").split("\n", 1)[0]));
  expect(shells.length).toBeGreaterThan(30);
  const found = shells.flatMap((f) =>
    readFileSync(join(root, f), "utf8")
      .split("\n")
      .flatMap((line, i) => (/\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line) ? [`${f}:${i + 1}: ${line.trim()}`] : [])),
  );
  expect(found).toEqual([]);
});

const TERM = { FAKE_PATH: "/draft/d1", FAKE_TERMINAL: "1", AC_TERM_WAIT: "0" };
const typed = (calls: string) => calls.split("\n").filter((c) => c.startsWith("keyboard inserttext "));
const scratch = () => mkdtempSync(join(tmpdir(), "yonabe-term-"));
function probe(body: string) {
  const file = join(scratch(), "probe.sh");
  writeFileSync(file, body);
  return file;
}

test("cloud.sh term は、台本を base64 にして端末に1回だけ入れ、引数を付けて流す", () => {
  const file = probe("echo probe\n");
  const r = cloud(["term", file, join(scratch(), "t.png"), "watch", "300"], [], TERM);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  const body = Buffer.from("echo probe\n").toString("base64");
  expect(typed(r.calls)).toEqual([`keyboard inserttext clear; f=$(mktemp); echo ${body} | base64 -d > $f; clear; sh $f watch 300; rm -f $f`]);
  expect(r.count("press Enter")).toBe(1);
}, SLOW);

const unusable: [string, () => string][] = [
  ["無い台本", () => join(scratch(), "missing.sh")],
  ["checkout の外から相対パスで渡した台本", () => "scripts/boot-probe.sh"],
  ["ディレクトリ", scratch],
  ["空の台本", () => probe("")],
];
for (const [name, path] of unusable) {
  test(`cloud.sh term は、${name}を渡すと、ブラウザに何も送らずに失敗にする`, () => {
    const script = path();
    const r = cloud(["term", script, join(scratch(), "t.png")], [], TERM);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^FAIL: /);
    expect(r.err).toContain(script);
    expect(r.calls).toBe("");
  }, SLOW);
}

test.skipIf(process.getuid?.() === 0)("cloud.sh term は、読めない台本を渡すと、ブラウザに何も送らずに失敗にする", () => {
  const script = probe("echo probe\n");
  chmodSync(script, 0o000);
  const r = cloud(["term", script, join(scratch(), "t.png")], [], TERM);
  expect(r.code).toBe(1);
  expect(r.err).toMatch(/^FAIL: /);
  expect(r.calls).toBe("");
}, SLOW);

const panel = (p: Partial<Panel>) => ({ FAKE_PANEL: JSON.stringify(p) });
const failing = (call: string, at = "all") => ({ FAKE_FAIL: call, FAKE_FAIL_AT: at });
const ignored = { FAKE_SAVE: "ignored" };
const STATUS = "/action/api/status";
const MCP = "/action/api/mcp";
const QUERY = "document.querySelector(";

function expectStopped(r: ReturnType<typeof cloud>) {
  expect(r.failures).not.toBe("");
  expect(r.code).not.toBe(0);
  expect(r.out).toBe("");
}

test("cloud.sh claude は、標準入力の値を欄に入れて送り、保存の時刻が変わったら鍵の状態を出す", () => {
  const r = cloud(["claude"], [], {}, "sk-fake");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.submitted).toEqual([{ form: "key-form", key: "sk-fake" }]);
  expect(JSON.parse(r.out)).toEqual({ savedAt: expect.any(Number) });
}, SLOW);

test("cloud.sh claude は、保存を待つ間に状態が読めなければ、保存したと出さずに止まる", () => {
  expectStopped(cloud(["claude"], [], { ...ignored, ...failing(STATUS, "2") }, "sk-fake"));
}, SLOW);

const ACME = { github: [{ owner: "acme", default: true }, { owner: "beta", default: false }], rows: ['#gh-list li[data-owner="beta"]'] };

test("cloud.sh github は、トークンを欄に入れて送り、GitHub の一覧が変わったら一覧を出す", () => {
  const r = cloud(["github", "acme"], [], {}, "ghp_fake\n");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.submitted).toEqual([{ form: "gh-form", "gh-owner": "acme", "gh-token": "ghp_fake" }]);
  expect(JSON.parse(r.out)).toEqual([{ owner: "acme", default: true }]);
}, SLOW);

test("cloud.sh github は、保存を待つ間に状態が読めなければ、保存したと出さずに止まる", () => {
  expectStopped(cloud(["github", "acme"], [], { ...ignored, ...failing(STATUS, "2") }, "ghp_fake\n"));
}, SLOW);

for (const [cmd, want] of [
  ["github-default", [{ owner: "acme", default: false }, { owner: "beta", default: true }]],
  ["github-delete", [{ owner: "acme", default: true }]],
] as const) {
  test(`cloud.sh ${cmd} は、行のボタンを押し、GitHub の一覧が変わったら一覧を出す`, () => {
    const r = cloud([cmd, "beta"], [], panel(ACME));
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(want);
  }, SLOW);

  test(`cloud.sh ${cmd} は、変わるのを待つ間に状態が読めなければ、変わったと出さずに止まる`, () => {
    expectStopped(cloud([cmd, "beta"], [], { ...panel(ACME), ...ignored, ...failing(STATUS, "2") }));
  }, SLOW);
}

test("cloud.sh key は、AC_ENV_FILE の鍵を claude に渡す", () => {
  const file = join(mkdtempSync(join(tmpdir(), "yonabe-key-")), "env");
  writeFileSync(file, "ANTHROPIC_API_KEY=sk-file\n");
  const r = cloud(["key"], [], { AC_ENV_FILE: file });
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.submitted).toEqual([{ form: "key-form", key: "sk-file" }]);
}, SLOW);

for (const [name, env] of [
  ["AC_ENV_FILE のファイルが無い", { AC_ENV_FILE: "/nonexistent/yonabe.env", ANTHROPIC_API_KEY: "sk-env" }],
  ["鍵が環境にもファイルにも無い", {}],
] as const) {
  test(`cloud.sh key は、${name}と、ブラウザに触らずに失敗にする`, () => {
    const r = cloud(["key"], [], env);
    expect(r.code).not.toBe(0);
    expect(r.calls).toBe("");
  }, SLOW);
}

test("cloud.sh repo は、repo を開いて t3 の画面に移ったら、かかった秒数を出す", () => {
  const r = cloud(["repo", "acme/app"], [opened]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual({ openSeconds: expect.any(Number) });
}, SLOW);

for (const [name, path] of [
  ["about:blank（閉じたブラウザを get url が起こし直したとき）", "about:blank"],
  ["Yonabe の外の URL", "https://login.example.com/"],
] as const) {
  test(`cloud.sh repo は、${name}を t3 に移ったと読まない`, () => {
    const r = cloud(["repo", "acme/app"], [{ dom: "stopped", api: "stopped", path, error: "repo を開けない" }]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^FAIL: repo を開けない/);
  }, SLOW);
}

test("cloud.sh repo は、URL が読めない回を t3 に移ったと読まず、画面の失敗の文で止まる", () => {
  const r = cloud(["repo", "acme/app"], [{ dom: "stopped", api: "stopped", error: "repo を開けない" }], failing("get url", "2"));
  expectStopped(r);
  expect(r.err).toMatch(/^FAIL: repo を開けない/);
}, SLOW);

for (const [cmd, argv, row] of [
  ["env-delete", ["acme/app", "TOKEN"], '#env-list li[data-state=set][data-repo="acme/app"][data-name="TOKEN"]'],
  ["mcp-delete", ["docs"], '#mcp-list li[data-server="docs"]'],
] as const) {
  test(`cloud.sh ${cmd} は、行が消えたら deleted を出す`, () => {
    const r = cloud([cmd, ...argv], [], panel({ rows: [row] }));
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toBe("deleted\n");
  }, SLOW);

  test(`cloud.sh ${cmd} は、消えたかを見る回に画面が読めなければ、deleted と出さずに止まる`, () => {
    expectStopped(cloud([cmd, ...argv], [], { ...panel({ rows: [row] }), ...ignored, ...failing(QUERY, "2") }));
  }, SLOW);
}

const MCP_ADD = ["mcp-add", "docs", "https://mcp.example.com"];
test("cloud.sh mcp-add は、サーバを足して、道具の数を出す", () => {
  const r = cloud(MCP_ADD, [], {}, "tok-fake\n");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.submitted).toEqual([{ form: "mcp-form", "mcp-name": "docs", "mcp-url": "https://mcp.example.com", "mcp-token": "tok-fake" }]);
  expect(JSON.parse(r.out)).toEqual({ name: "docs", url: "https://mcp.example.com", runs: null, tools: 1, allowed: 1, onlyReadOnlyAllowed: true });
}, SLOW);

test("cloud.sh mcp-add は、トークンが API の応答に出ていれば失敗にする", () => {
  const r = cloud(MCP_ADD, [], { FAKE_LEAK: "1" }, "tok-fake\n");
  expect(r.code).toBe(1);
  expect(r.out).toBe("");
  expect(r.err).toMatch(/^FAIL: トークンが API の応答かページに出ている/);
}, SLOW);

test("cloud.sh mcp-add は、保存を待つ間に一覧が読めなければ、足したと出さずに止まる", () => {
  expectStopped(cloud(MCP_ADD, [], { ...ignored, ...failing(MCP, "2") }, "tok-fake\n"));
}, SLOW);

test("cloud.sh mcp-add は、トークンを探す API の応答が読めなければ、ページだけ見て通さずに止まる", () => {
  expectStopped(cloud(MCP_ADD, [], { FAKE_LEAK: "1", ...failing(MCP, "3") }, "tok-fake\n"));
}, SLOW);

test("cloud.sh turn は、Worked for の行が読めなければ、空の shown を出さずに止まる", () => {
  expectStopped(cloud(["turn", "hello", "5"], [], { ...draft, ...failing("Worked for") }));
}, SLOW);

test("cloud.sh send は、URL が読めなければ、t3 の画面か分からないまま送らずに止まる", () => {
  const r = cloud(["send", "hello"], [], { ...draft, ...failing("get url") });
  expectStopped(r);
  expect(r.sent).toBe(0);
}, SLOW);

test("cloud.sh term は、URL が読めなければ、端末に何も入れずに止まる", () => {
  const r = cloud(["term", probe("echo probe\n"), join(scratch(), "t.png")], [], { ...TERM, ...failing("get url") });
  expectStopped(r);
  expect(typed(r.calls)).toEqual([]);
}, SLOW);

test("cloud.sh term は、端末があるかが読めなければ、端末のボタンを押さずに止まる", () => {
  const r = cloud(["term", probe("echo probe\n"), join(scratch(), "t.png")], [], { ...TERM, ...failing("t3-ghostty-input", "1") });
  expectStopped(r);
  expect(r.calls).not.toContain("Toggle terminal drawer");
  expect(typed(r.calls)).toEqual([]);
}, SLOW);

test("cloud.sh open は、URL が読めなければ、ログインが要る（終了コード3）と出さない", () => {
  const r = cloud(["open"], [], failing("get url"));
  expect(r.failures).not.toBe("");
  expect(r.code).not.toBe(0);
  expect(r.code).not.toBe(3);
  expect(r.out).not.toContain("login required");
}, SLOW);

test("cloud.sh open は、Yonabe の外に移されたら、クエリを落とした URL を付けて終了コード3にする", () => {
  const r = cloud(["open"], [], { FAKE_PATH: ".example/login?kid=1" });
  expect(r.err).toBe("");
  expect(r.code).toBe(3);
  expect(r.out).toBe("login required: http://yonabe.invalid.example/login\n");
}, SLOW);

test("cloud.sh new は、下書きの画面で選ぶ欄が出ていなければ、そのまま下書きを使う", () => {
  const r = cloud(["new"], [], draft);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toBe("");
  expect(r.count("find role button click --name New thread --exact")).toBe(1);
}, SLOW);

test("cloud.sh new は、下書きの画面に移らなければ、選べないと失敗にする", () => {
  const r = cloud(["new"], [], { FAKE_PATH: "/" });
  expect(r.code).toBe(1);
  expect(r.err).toMatch(/^FAIL: プロジェクト demo を選べない/);
}, SLOW);
