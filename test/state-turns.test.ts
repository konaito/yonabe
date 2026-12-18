// コンテナの state.mjs turns が、t3 の記録から最後にターンが動いた時刻を返すこと（#72）
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "yonabe-turns-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** t3 0.1.16 の orchestration_v2_projection_runs の列。withCompleted が false なら completed_at の無い形 */
function home(name: string, rows: [status: string, requestedAt: string, completedAt: string | null][], withCompleted = true) {
  const h = join(dir, name);
  mkdirSync(join(h, ".t3/userdata"), { recursive: true });
  const db = new DatabaseSync(join(h, ".t3/userdata/statev2.sqlite"));
  db.exec(`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL,${withCompleted ? " completed_at TEXT," : ""} payload_json TEXT NOT NULL)`);
  rows.forEach(([status, requestedAt, completedAt], i) => {
    if (withCompleted) db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, 't', ?, 'claudeAgent', NULL, ?, ?, ?, '{}')").run(`r${i}`, i, status, requestedAt, completedAt);
    else db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, 't', ?, 'claudeAgent', NULL, ?, ?, '{}')").run(`r${i}`, i, status, requestedAt);
  });
  db.close();
  return h;
}
function turns(h: string) {
  const r = Bun.spawnSync(["bun", join(root, "container/state.mjs"), "turns"], { env: { ...process.env, AGENT_CLOUD_HOME: h, AGENT_CLOUD_RUN: join(dir, "run") } });
  expect(r.stderr.toString()).toBe("");
  expect(r.exitCode).toBe(0);
  return JSON.parse(r.stdout.toString());
}

test("終わったターンと動いているターンのうち、一番新しい依頼か終わりの時刻を返す", () => {
  const h = home("mixed", [
    ["completed", "2026-12-09T17:58:38.258Z", "2026-12-09T17:58:47.432Z"],
    ["failed", "2026-12-09T17:47:34.545Z", "2026-12-09T17:58:29.127Z"],
    ["waiting", "2026-12-09T17:40:00.000Z", null],
  ]);
  expect(turns(h)).toMatchObject({ active: 0, waiting: 1, completed: 1, failed: 1, latestTurnAt: Date.parse("2026-12-09T17:58:47.432Z") });
});

test("終わっていないターンは、依頼の時刻を数える", () => {
  const h = home("running", [
    ["completed", "2026-12-09T17:00:00.000Z", "2026-12-09T17:00:10.000Z"],
    ["running", "2026-12-09T17:05:00.000Z", null],
  ]);
  expect(turns(h)).toMatchObject({ active: 1, latestTurnAt: Date.parse("2026-12-09T17:05:00.000Z") });
});

test("ターンが1つも無ければ、時刻を返さない", () => {
  expect(turns(home("empty", []))).not.toHaveProperty("latestTurnAt");
});

test("completed_at の無い t3 の版でも、ターンの数は返し、時刻は返さない", () => {
  const t = turns(home("old", [["running", "2026-12-09T17:05:00.000Z", null]], false));
  expect(t).toMatchObject({ active: 1 });
  expect(t).not.toHaveProperty("latestTurnAt");
});
