// scripts/transcript-read-check.sh がコンテナの中で流す。t3 の全部の会話を、Transcript（lib/transcript.ts）の配列にして標準出力へ出す
//   T3_BEARER=… node transcript-export.mjs
import { DatabaseSync } from "node:sqlite";

const T3 = "http://localhost:3780";
const OPENED = ["command_execution", "dynamic_tool", "file_change", "subagent", "handoff", "notification", "checkpoint"];
const headers = { authorization: `Bearer ${process.env.T3_BEARER}`, "x-t3-orchestration-protocol": "2" };
const db = new DatabaseSync("/home/node/.t3/userdata/statev2.sqlite", { readOnly: true });
const { environmentId, serverVersion } = await (await fetch(`${T3}/.well-known/t3/environment`)).json();
const rows = db.prepare(`select turn_item_id id, payload_json p from orchestration_v2_projection_turn_items where thread_id = ? and type in (${OPENED.map(() => "?").join(",")})`);
const out = [];
for (const { t } of db.prepare("select distinct thread_id t from orchestration_v2_projection_turn_items").all()) {
  const r = await fetch(`${T3}/api/orchestration/threads/${encodeURIComponent(t)}`, { headers });
  if (!r.ok) throw new Error(`${t}: ${r.status}`);
  const view = await r.json();
  const items = Object.fromEntries(rows.all(t, ...OPENED).map((x) => [x.id, JSON.parse(x.p)]));
  out.push({ v: 1, t3: serverVersion, env: environmentId, thread: t, title: view.projection.thread.title, copiedAt: Date.now(), view, items, dropped: [] });
}
process.stdout.write(JSON.stringify(out));
