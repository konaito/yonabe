// POST /api/runs/:id/messages: その run のスレッドに続きを頼む。本文は { text? }。
// text を省くと、その run の PR のまだ対応していないレビューの指摘と、落ちた CI を読んで頼む。続きは新しい run として並べ、202 で返す
import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { parseText } from "../../../../lib/history";
import { caller } from "../../../../lib/runs-auth";
import { parseIdempotencyKey, publicRun } from "../../../../lib/runs";
import { errorBody, msg, pickLang } from "../../../../lib/messages";

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const who = await caller(c.req.raw);
  if (who instanceof Response) return who;
  const id = c.req.param("id") ?? "";
  if (!/^r_[a-z0-9]{6,20}$/.test(id)) return c.json(errorBody(msg("run_not_found"), lang), 404);
  const key = parseIdempotencyKey(c.req.header("idempotency-key") ?? null);
  if (key !== null && typeof key === "object") return c.json(errorBody(key.error, lang), 400);
  const raw = await c.req.text();
  const body = raw.trim() ? (() => { try { return JSON.parse(raw) as unknown; } catch { return undefined; } })() : {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) return c.json(errorBody(msg("invalid_body"), lang), 400);
  for (const k of Object.keys(body)) if (k !== "text") return c.json(errorBody(msg("unknown_field", { name: k }), lang), 400);
  const text = parseText((body as { text?: unknown }).text);
  if (text !== null && typeof text === "object") return c.json(errorBody(text.error, lang), 400);
  const r = await workspace().sendMessage(id, text, who.id, key);
  const origin = new URL(c.req.url).origin;
  const run = r.run ? publicRun(r.run, origin, lang) : undefined;
  if (r.status === 202) c.header("location", `/api/runs/${r.run!.id}`);
  if (r.retryAfter !== undefined) c.header("retry-after", String(r.retryAfter));
  return c.json(r.error ? { ...errorBody(r.error, lang), ...(run ? { run } : {}) } : { run }, r.status);
});
