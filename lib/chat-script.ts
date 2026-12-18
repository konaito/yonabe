// t3 の画面に足すスクリプト（client/chat.js）を配り、中継する HTML に1つだけ足す
import source from "../client/chat.js?raw";
import { chatText, type Lang } from "./messages";

export const CHAT_PATH = "/yonabe/chat.js";

const embed = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
};
const make = (lang: Lang) => {
  const body = `${source}\nstart(${embed(chatText(lang))}, "${lang}");\n`;
  return { body, src: `${CHAT_PATH}?v=${lang}-${fnv(body)}` };
};
const SCRIPTS: Record<Lang, { body: string; src: string }> = { en: make("en"), ja: make("ja") };
export const chatScript = (lang: Lang) => SCRIPTS[lang];

/** スクリプトを足すのは、Assets から返す t3 の画面を、枠の外で開いたときだけ */
export function isAppPage(req: Request): boolean {
  const dest = req.headers.get("sec-fetch-dest");
  return req.method === "GET" && (dest === null || dest === "document");
}

export function withChatScript(res: Response, lang: Lang): Response {
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.append("vary", "accept-language");
  const tag = `<script type="module" src="${chatScript(lang).src}"></script>`;
  return new HTMLRewriter().on("#root", { element: (e) => void e.after(tag, { html: true }) }).transform(new Response(res.body, { status: res.status, statusText: res.statusText, headers }));
}
