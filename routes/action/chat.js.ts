// t3 の画面に足すスクリプト。中身は client/chat.js。道に中身の版が入るので、ブラウザに長く置いてよい
import { defineHandler } from "void";
import { chatScript } from "../../lib/chat-script";
import { pickLang } from "../../lib/messages";

export const GET = defineHandler((c) => {
  const v = new URL(c.req.url).searchParams.get("v") ?? "";
  const lang = v.startsWith("ja-") ? "ja" : v.startsWith("en-") ? "en" : pickLang(c.req.header("accept-language"));
  const script = chatScript(lang);
  c.header("content-type", "text/javascript; charset=utf-8");
  c.header("cache-control", script.src.endsWith(`=${v}`) ? "private, max-age=31536000, immutable" : "no-store");
  c.header("x-content-type-options", "nosniff");
  return c.body(script.body);
});
