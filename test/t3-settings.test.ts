import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { T3_DEFAULTS_ARGV, T3_DEFAULTS_SCRIPT, T3_PROVIDERS_ARGV, T3_PROVIDERS_SCRIPT } from "../lib/t3-settings";

// コンテナの中と同じく node -e で動かす
const apply = (file: string, model: string, prev: string | null) => {
  const r = Bun.spawnSync([...T3_DEFAULTS_ARGV, file, model, prev ?? ""], { env: { ...process.env, ACTION_T3_DEFAULTS_SCRIPT: T3_DEFAULTS_SCRIPT } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  const { disabled: _, ...model_ } = JSON.parse(r.stdout.toString()) as { written: boolean; current: string | null; disabled: string[] };
  return model_;
};
const providers = (file: string) => {
  const r = Bun.spawnSync([...T3_DEFAULTS_ARGV, file, "claude-opus-5-5", ""], { env: { ...process.env, ACTION_T3_DEFAULTS_SCRIPT: T3_DEFAULTS_SCRIPT } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return (JSON.parse(r.stdout.toString()) as { disabled: string[] }).disabled;
};
const fresh = (body?: unknown) => {
  const file = join(mkdtempSync(join(tmpdir(), "t3-settings-")), "settings.json");
  if (body !== undefined) writeFileSync(file, JSON.stringify(body));
  return file;
};
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

test("欄が空なら書き、ほかの設定は残す", () => {
  const file = fresh({ projectSettingsFolded: true });
  expect(apply(file, "claude-haiku-5-5", null)).toEqual({ written: true, current: "claude-haiku-5-5" });
  expect(read(file)).toMatchObject({ projectSettingsFolded: true, defaultModelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" } });
});

test("ファイルが無くても書く", () => {
  const file = fresh();
  expect(apply(file, "claude-opus-5-5", null).written).toBe(true);
  expect(read(file).defaultModelSelection.model).toBe("claude-opus-5-5");
});

test("退避の無い最初の起動で、ディレクトリがまだ無くても書く", () => {
  const file = join(mkdtempSync(join(tmpdir(), "t3-settings-")), ".t3", "userdata", "settings.json");
  expect(apply(file, "claude-opus-5-5", null)).toEqual({ written: true, current: "claude-opus-5-5" });
  expect(read(file).defaultModelSelection).toEqual({ instanceId: "claudeAgent", model: "claude-opus-5-5" });
});

test("前に action が入れた値のままなら書き換える", () => {
  const file = fresh({ defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" } });
  expect(apply(file, "claude-haiku-5-5", "claude-opus-5-5")).toEqual({ written: true, current: "claude-haiku-5-5" });
});

test("人が t3 で選んだ値は上書きしない", () => {
  const file = fresh({ defaultModelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5", options: { effort: "high" } } });
  expect(apply(file, "claude-haiku-5-5", "claude-opus-5-5")).toEqual({ written: false, current: "claude-sonnet-5-5" });
  expect(apply(file, "claude-haiku-5-5", null)).toEqual({ written: false, current: "claude-sonnet-5-5" });
  expect(read(file).defaultModelSelection).toEqual({ instanceId: "claudeAgent", model: "claude-sonnet-5-5", options: { effort: "high" } });
  // 別の provider を選んでいても上書きしない
  const other = fresh({ defaultModelSelection: { instanceId: "codex", model: "claude-opus-5-5" } });
  expect(apply(other, "claude-haiku-5-5", "claude-opus-5-5")).toEqual({ written: false, current: "codex/claude-opus-5-5" });
});

test("壊れた設定のファイルは書き換えずに失敗する", () => {
  const file = fresh();
  writeFileSync(file, "{oops");
  expect(() => apply(file, "claude-haiku-5-5", null)).toThrow();
  expect(readFileSync(file, "utf8")).toBe("{oops");
});

// Codex と Antigravity は、使わない人の起動で何もしないよう、欄が無いときだけ止めておく（docs/09）
const OFF = { codex: { driver: "codex", enabled: false }, antigravity: { driver: "antigravity", enabled: false } };

test("Codex と Antigravity の欄が無ければ止めて書き、ほかの provider と設定は残す", () => {
  const file = fresh({ idleCompaction: "onReturn", providerInstances: { cursor: { driver: "cursor", enabled: true } } });
  expect(providers(file)).toEqual(["codex", "antigravity"]);
  expect(read(file)).toMatchObject({ idleCompaction: "onReturn", providerInstances: { cursor: { driver: "cursor", enabled: true }, ...OFF } });
  expect(providers(fresh())).toEqual(["codex", "antigravity"]);
});

test("人が t3 で入れた Codex と Antigravity の設定は上書きしない", () => {
  const on = { codex: { driver: "codex", enabled: true, config: { homePath: "/home/node/.codex" } }, antigravity: { driver: "antigravity", enabled: true } };
  const file = fresh({ defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" }, providerInstances: on });
  const before = readFileSync(file, "utf8");
  expect(providers(file)).toEqual([]);
  expect(readFileSync(file, "utf8")).toBe(before);
  const half = fresh({ providerInstances: { antigravity: { driver: "antigravity", enabled: true } } });
  expect(providers(half)).toEqual(["codex"]);
  expect(read(half).providerInstances).toEqual({ antigravity: { driver: "antigravity", enabled: true }, codex: OFF.codex });
});

test("2回目の起動では何も書かない", () => {
  const file = fresh();
  providers(file);
  const before = readFileSync(file, "utf8");
  expect(providers(file)).toEqual([]);
  expect(apply(file, "claude-opus-5-5", "claude-opus-5-5")).toEqual({ written: true, current: "claude-opus-5-5" });
  expect(read(file).providerInstances).toEqual(JSON.parse(before).providerInstances);
});

// #63: main で有効にした Codex と Antigravity を、会話の台に写す
const applyWith = (file: string, given: string) => {
  const r = Bun.spawnSync([...T3_DEFAULTS_ARGV, file, "claude-opus-5-5", "", given], { env: { ...process.env, ACTION_T3_DEFAULTS_SCRIPT: T3_DEFAULTS_SCRIPT } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString()) as { written: boolean; current: string | null; disabled: string[]; enabled?: string[] };
};
const readProviders = (file: string) => {
  const r = Bun.spawnSync([...T3_PROVIDERS_ARGV, file], { env: { ...process.env, ACTION_T3_PROVIDERS_SCRIPT: T3_PROVIDERS_SCRIPT } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString());
};

test("欄が無いときは、渡された main の値で有効にする。渡されない provider は今までどおり止める", () => {
  const file = fresh();
  expect(applyWith(file, JSON.stringify({ codex: true, antigravity: false }))).toMatchObject({ disabled: ["antigravity"], enabled: ["codex"] });
  expect(read(file).providerInstances).toEqual({ codex: { driver: "codex", enabled: true }, antigravity: { driver: "antigravity", enabled: false } });
});

test("台で後から変えた値は、main の値で上書きしない", () => {
  const file = fresh({ providerInstances: { codex: { driver: "codex", enabled: false, binaryPath: "/x" } } });
  expect(applyWith(file, JSON.stringify({ codex: true, antigravity: true }))).toEqual({ written: true, current: "claude-opus-5-5", disabled: [], enabled: ["antigravity"] });
  expect(read(file).providerInstances.codex).toEqual({ driver: "codex", enabled: false, binaryPath: "/x" });
});

test("main の値が壊れていたら、今までどおり止める", () => {
  const file = fresh();
  for (const bad of ["", "x", "[]", '{"codex":"yes"}']) expect([bad, applyWith(fresh(), bad).disabled]).toEqual([bad, ["codex", "antigravity"]]);
  expect(applyWith(file, "").disabled).toEqual(["codex", "antigravity"]);
});

test("main の Providers は、codex と antigravity が有効かだけを取り出す。ほかの欄は出さない", () => {
  expect(readProviders(fresh({ providerInstances: { codex: { driver: "codex", enabled: true, apiKey: "sk-secret" }, antigravity: { driver: "antigravity", enabled: false }, other: { enabled: true } } }))).toEqual({ codex: true, antigravity: false });
});
// t3 v0.1.16 の resolveProviderInstanceEnabled と isUnconfiguredDefaultInstanceEnabled に合わせる。
// t3 は既定の値を省いて書くので、画面で有効にした Codex は enabled の無い形になりうる
test("有効かは t3 と同じに決める。enabled が無ければ config.enabled、それも無ければ driver の既定", () => {
  const read = (p: unknown) => readProviders(fresh({ providerInstances: p }));
  expect(read({ codex: { driver: "codex" }, antigravity: { driver: "antigravity" } })).toEqual({ codex: true, antigravity: false });
  expect(read({ codex: { driver: "codex", config: { enabled: false } }, antigravity: { driver: "antigravity", config: { enabled: true } } })).toEqual({ codex: false, antigravity: true });
  expect(read({ codex: { driver: "codex", enabled: true, config: { enabled: false } } })).toEqual({ codex: false, antigravity: false });
  expect(read({})).toEqual({ codex: true, antigravity: false });
  expect(read({ codex: { driver: "grok", enabled: true } })).toEqual({ codex: false, antigravity: false });
  expect(readProviders(fresh())).toEqual({ codex: true, antigravity: false });
});
