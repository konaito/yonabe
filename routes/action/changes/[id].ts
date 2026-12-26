// 設定のチャットが出した変更の案を、本人が決める画面（docs/11-settings-chat.md）。設定を変えるのは POST だけで、GET では何も変えない。
// /action の下なので、人のログインでだけ届く（lib/access.ts）。コンテナには Access の値を渡さないので、会話からは押せない。
// フォームには、この画面にしか出ない値（nonce）を入れる。会話が知っている id だけでは、POST を作れない
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { changePage } from "../../../lib/change-page";
import { msg, pickLang, render } from "../../../lib/messages";
import { changePath, isChangeId } from "../../../lib/settings-change";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const id = c.req.param("id");
  const form = isChangeId(id) ? await workspace().settingsChangeForm(id) : null;
  c.header("cache-control", "no-store");
  c.header("vary", "accept-language");
  if (!form) return c.text(render(msg("change_not_found"), lang), 404);
  c.header("x-frame-options", "DENY");
  c.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  // no-referrer だと、フォームの POST の Origin が null になり、別のサイトからの要求として断られる
  c.header("referrer-policy", "same-origin");
  return c.html(changePage(form.view, lang, form.nonce));
});

export const POST = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const id = c.req.param("id");
  const sent = await c.req.parseBody().catch(() => null);
  const decision = sent?.decision;
  if (decision !== "approve" && decision !== "reject") return c.text(render(msg("invalid_body"), lang), 400);
  const v = isChangeId(id) ? await workspace().decideSettingsChange(id, decision === "approve", sent?.nonce) : null;
  if (v === "refused") return c.text(render(msg("change_form_invalid"), lang), 403);
  return v ? c.redirect(changePath(v.id), 303) : c.text(render(msg("change_not_found"), lang), 404);
});
