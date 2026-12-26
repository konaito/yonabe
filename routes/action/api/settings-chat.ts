// 設定のチャット（docs/11-settings-chat.md）。POST は設定の台を起こし、GET は起きるのを待つ画面が読む。GET は台を起こさない。
// /action/api/ の下なので、人のログインでだけ届く（lib/access.ts）
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { errorBody, pickLang, render } from "../../../lib/messages";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const v = await workspace().settingsChatView();
  return c.json({ phase: v.phase, environment: v.environment, error: v.error ? render(v.error, lang) : null });
});

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  const r = await workspace().openSettingsChat();
  return r.ok ? c.json({ ok: true }, 202) : c.json(errorBody(r.error, lang), 409);
});
