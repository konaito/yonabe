// POST /api/runs: issue の番号を受け、Claude Code に直させて PR を出させる run を並べる。すぐ 202 と run を返す
// GET /api/runs: 新しい順の一覧。repo、state、source で絞る
import { defineHandler } from "void";
import { workspace } from "../../durable-objects/workspace";
import { parseRepo } from "../../lib/github";
import { caller } from "../../lib/runs-auth";
import { parseIdempotencyKey, parseRunRequest, publicRun, STATES, type RunState } from "../../lib/runs";
import { errorBody, msg, pickLang } from "../../lib/messages";

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const who = await caller(c.req.raw);
  if (who instanceof Response) return who;
  const key = parseIdempotencyKey(c.req.header("idempotency-key") ?? null);
  if (key !== null && typeof key === "object") return c.json(errorBody(key.error, lang), 400);
  const body = await c.req.json().catch(() => undefined);
  const req = parseRunRequest(body, who.repo);
  if ("error" in req) return c.json(errorBody(req.error, lang), 400);
  const r = await workspace().createRun(req, who.id, key);
  const origin = new URL(c.req.url).origin;
  const run = r.run ? publicRun(r.run, origin, lang) : undefined;
  if (r.status === 202) c.header("location", `/api/runs/${r.run!.id}`);
  if (r.retryAfter !== undefined) c.header("retry-after", String(r.retryAfter));
  return c.json(r.error ? { ...errorBody(r.error, lang), ...(run ? { run } : {}) } : { run }, r.status);
});

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const who = await caller(c.req.raw);
  if (who instanceof Response) return who;
  const q = new URL(c.req.url).searchParams;
  const repo = q.get("repo");
  const state = q.get("state");
  const source = q.get("source");
  if (repo !== null && !parseRepo(repo)) return c.json(errorBody(msg("repo_invalid"), lang), 400);
  if (state !== null && !STATES.includes(state as RunState)) return c.json(errorBody(msg("state_invalid", { states: STATES.join(", ") }), lang), 400);
  const limit = Number(q.get("limit") ?? 50);
  const runs = await workspace().runs({ repo: repo ?? undefined, state: (state as RunState) ?? undefined, source: source ?? undefined, limit: Number.isFinite(limit) ? limit : 50, tokenId: who.id });
  const origin = new URL(c.req.url).origin;
  return c.json({ runs: runs.map((r) => publicRun(r, origin, lang)) });
});
