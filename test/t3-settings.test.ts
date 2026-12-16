import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { T3_MODEL_ARGV, T3_MODEL_SCRIPT } from "../lib/t3-settings";

// コンテナの中と同じく node -e で動かす
const apply = (file: string, model: string, prev: string | null) => {
  const r = Bun.spawnSync([...T3_MODEL_ARGV, file, model, prev ?? ""], { env: { ...process.env, YONABE_T3_MODEL_SCRIPT: T3_MODEL_SCRIPT } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString()) as { written: boolean; current: string | null };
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
  expect(read(file)).toEqual({ projectSettingsFolded: true, defaultModelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" } });
});

test("ファイルが無くても書く", () => {
  const file = fresh();
  expect(apply(file, "claude-opus-5-5", null).written).toBe(true);
  expect(read(file).defaultModelSelection.model).toBe("claude-opus-5-5");
});

test("退避の無い最初の起動で、ディレクトリがまだ無くても書く", () => {
  const file = join(mkdtempSync(join(tmpdir(), "t3-settings-")), ".t3", "userdata", "settings.json");
  expect(apply(file, "claude-opus-5-5", null)).toEqual({ written: true, current: "claude-opus-5-5" });
  expect(read(file)).toEqual({ defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" } });
});

test("前に Yonabe が入れた値のままなら書き換える", () => {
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
