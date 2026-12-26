// 履歴の一覧。t3 のスレッドの控えを、最後に動いた順に返す。コンテナが止まっていても開く。repo、state、q で絞る
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { parseRepo } from "../../../lib/github";
import { STATES, type SessionState } from "../../../lib/history";
import { errorBody, msg, pickLang, render } from "../../../lib/messages";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const q = new URL(c.req.url).searchParams;
  const repo = q.get("repo") || null;
  const state = q.get("state") || null;
  if (repo !== null && !parseRepo(repo)) return c.json(errorBody(msg("repo_invalid"), lang), 400);
  if (state !== null && !STATES.includes(state as SessionState)) return c.json(errorBody(msg("state_invalid", { states: STATES.join(", ") }), lang), 400);
  const text = (q.get("q") ?? "").slice(0, 200);
  const limit = Number(q.get("limit") ?? 100);
  const h = await workspace().history({ repo, state: state as SessionState | null, q: text || null, limit: Number.isFinite(limit) ? limit : 100 });
  return c.json({ ...h, sessions: h.sessions.map((s) => ({ ...s, error: s.error === null ? null : render(s.error, lang) })) });
});
