import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, sourceFiles } from "./files";
import type { Step } from "./fixtures/fake-agent-browser";

const FAKE = join(root, "test/fixtures/fake-agent-browser.ts");
const SLOW = 30_000;

function start(steps: Step[], { seconds, env }: { seconds?: string; env?: Record<string, string> } = {}) {
  return cloud(["start", ...(seconds ? [seconds] : [])], steps, env);
}

function cloud(argv: string[], steps: Step[] = [], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "yonabe-cloud-sh-"));
  const bin = join(dir, "agent-browser");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, "steps.json"), JSON.stringify(steps));
  const opts = {
    cwd: dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, AC_URL: "http://yonabe.invalid", AC_SESSION: "yonabe-fake", AC_PROFILE: dir, ...env },
  };
  const found = Bun.spawnSync(["bash", "-c", "command -v agent-browser"], opts).stdout.toString().trim();
  if (found !== bin) throw new Error(`偽の agent-browser が先頭に無い: ${found}`);
  const r = Bun.spawnSync(["bash", join(root, "scripts/cloud.sh"), ...argv], opts);
  const calls = existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8") : "";
  const count = (line: string) => calls.split("\n").filter((c) => c === line).length;
  const sent = Number(existsSync(join(dir, "sent")) ? readFileSync(join(dir, "sent"), "utf8") : 0);
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), calls, count, sent };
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
