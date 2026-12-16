// API の run の既定のモデル。画面で選び、Durable Object に置く。変えてもコンテナは止めず、次に起こす run のスレッドから使う
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { errorBody, pickLang } from "../../../lib/messages";
import { DEFAULT_MODEL, MODEL_CHOICES } from "../../../lib/runs";

export const GET = defineHandler(async (c) => {
  c.header("cache-control", "no-store");
  return c.json({ model: await workspace().defaultModel(), fallback: DEFAULT_MODEL, choices: MODEL_CHOICES });
});

/** { model: "claude-…" } で選ぶ。{ model: null } か空の文字で最初の値（DEFAULT_MODEL）に戻す */
export const PUT = defineHandler(async (c) => {
  const body = (await c.req.json().catch(() => null)) as { model?: unknown } | null;
  const v = typeof body?.model === "string" ? body.model.trim() : body?.model;
  const r = await workspace().setDefaultModel(v === "" || v === null || v === undefined ? null : (v as string));
  return r.ok ? c.json(r) : c.json({ ...r, ...errorBody(r.error, pickLang(c.req.header("accept-language"))) }, 400);
});
