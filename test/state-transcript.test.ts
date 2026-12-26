// コンテナの state.mjs が、動いた会話（turns --moved）と、行を開いたときの中身（transcript）を t3 の DB から読むこと（#94）
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "action-transcript-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Row = { id: string; thread: string; type?: string; at?: string; payload?: unknown };
type Thread = { id: string; at: string; deleted?: boolean; lineage?: unknown };
const T = (s: number) => new Date(Date.UTC(2026, 11, 22, 0, 0, s)).toISOString();

function home(name: string, threads: Thread[], rows: Row[]) {
  const h = join(dir, name);
  mkdirSync(join(h, ".t3/userdata"), { recursive: true });
  const db = new DatabaseSync(join(h, ".t3/userdata/statev2.sqlite"));
  db.exec(`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);`);
  for (const t of threads) db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)").run(t.id, `title ${t.id}`, t.at, t.deleted ? t.at : null, JSON.stringify({ lineage: t.lineage ?? null }));
  rows.forEach((r, i) =>
    db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, 'completed', ?, ?)").run(r.id, r.thread, i, r.type ?? "command_execution", r.at ?? T(0), typeof r.payload === "string" ? r.payload : JSON.stringify({ id: r.id, ...(r.payload as object) })),
  );
  db.close();
  return h;
}
function state(h: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", join(root, "container/state.mjs"), ...args], { env: { ...process.env, AGENT_CLOUD_HOME: h, AGENT_CLOUD_RUN: join(dir, "run") } });
  expect(r.stderr.toString()).toBe("");
  expect(r.exitCode).toBe(0);
  return JSON.parse(r.stdout.toString());
}

test("turns --moved は、渡した時刻から後に動いた会話だけを、新しい順に返す", () => {
  const h = home("moved", [{ id: "a", at: T(1) }, { id: "b", at: T(5) }, { id: "c", at: T(9) }, { id: "d", at: T(9), deleted: true }], []);
  expect(state(h, "turns", "--env", `--moved=${T(5)}`).moved).toEqual([{ thread: "c", at: T(9) }, { thread: "b", at: T(5) }]);
  expect(state(h, "turns", "--moved=").moved).toHaveLength(3);
  expect(state(h, "turns")).not.toHaveProperty("moved");
});
test("会話の時刻が進まなくても、後から変わった項目の時刻で見つける", () => {
  const h = home("late", [{ id: "a", at: T(1) }], [{ id: "i", thread: "a", at: T(7) }]);
  expect(state(h, "turns", `--moved=${T(5)}`).moved).toEqual([{ thread: "a", at: T(7) }]);
});
test("transcript は、題と、画面の一覧から中身が抜かれる型の項目だけを返す", () => {
  const h = home("items", [{ id: "a", at: T(1) }, { id: "b", at: T(1) }], [
    { id: "cmd", thread: "a", payload: { output: "出力" } },
    { id: "diff", thread: "a", type: "file_change", payload: { diffStr: "+1" } },
    { id: "msg", thread: "a", type: "assistant_message", payload: { text: "文" } },
    { id: "other", thread: "b", payload: { output: "別の会話" } },
  ]);
  expect(state(h, "transcript", "a")).toEqual({ title: "title a", items: { cmd: { id: "cmd", output: "出力" }, diff: { id: "diff", diffStr: "+1" } }, dropped: [] });
});
test("長い文字列は切り、その id を dropped に残す。画像の中身は落とす", () => {
  const h = home("cut", [{ id: "a", at: T(1) }], [
    { id: "long", thread: "a", payload: { output: "あ".repeat(100_000) } },
    { id: "image", thread: "a", type: "dynamic_tool", payload: { output: { content: [{ type: "image", mimeType: "image/png", data: "A".repeat(50) }] } } },
  ]);
  const t = state(h, "transcript", "a");
  expect(t.dropped).toEqual(["long"]);
  expect(t.items.long.output.length).toBeLessThan(70_000);
  expect(t.items.long.output).toStartWith("あああ");
  expect(t.items.long.output).toEndWith("(cut by the action app)");
  expect(t.items.image.output.content).toEqual([{ type: "image", mimeType: "image/png" }]);
});
test("1会話の上限を超えた分は、古い項目から写さず、id を dropped に残す。読めない項目も同じ", () => {
  const big = { output: Array.from({ length: 10 }, () => "x".repeat(60_000)) };
  const h = home("total", [{ id: "a", at: T(1) }], [...Array.from({ length: 10 }, (_, i) => ({ id: `i${i}`, thread: "a", type: "dynamic_tool", payload: big })), { id: "broken", thread: "a", payload: "{" }]);
  const t = state(h, "transcript", "a");
  expect(Object.keys(t.items).sort()).toEqual(["i7", "i8", "i9"]);
  expect(t.dropped.sort()).toEqual(["broken", "i0", "i1", "i2", "i3", "i4", "i5", "i6"]);
});
test("分けた会話（fork）は、元の会話の項目も返す。サブエージェントの親の項目は返さない", () => {
  const h = home("fork", [{ id: "root", at: T(1) }, { id: "fork", at: T(1), lineage: { parentThreadId: "root", relationshipToParent: "fork" } }, { id: "sub", at: T(1), lineage: { parentThreadId: "root", relationshipToParent: "subagent" } }], [
    { id: "r", thread: "root" },
    { id: "f", thread: "fork" },
    { id: "s", thread: "sub" },
  ]);
  expect(Object.keys(state(h, "transcript", "fork").items).sort()).toEqual(["f", "r"]);
  expect(Object.keys(state(h, "transcript", "sub").items)).toEqual(["s"]);
});
