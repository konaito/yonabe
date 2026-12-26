// /action/changes/<id> の画面。設定のチャットが出した変更の案を、本人が承認するか、やめる（docs/11-settings-chat.md）。
// script を使わず、フォームの POST だけで決める。出す値は台帳が今の設定から作った行だけで、会話の文は出さない
import { document, esc } from "./link-page";
import { changeText, html, render, type Lang } from "./messages";
import type { ChangeView, Row } from "./settings-change";

const CSS = `table { width: 100%; border-collapse: collapse; margin: 0 0 16px; font-size: 14px; }
th, td { text-align: left; padding: 8px 8px 8px 0; border-bottom: 1px solid var(--border); overflow-wrap: anywhere; vertical-align: top; }
th { font-weight: 500; }
td[data-after] { font-weight: 600; }
`;

export function changePage(v: ChangeView, lang: Lang, nonce: string): string {
  const t = changeText(lang);
  const fill = (s: string, r: Row) => s.replaceAll("{server}", () => v.server ?? "").replaceAll("{tool}", () => r.key);
  const label = (r: Row) => (r.item === "limit" ? html(`lim_${r.key}` as Parameters<typeof html>[0], lang) : r.item === "model" ? html("model_input", lang) : fill(r.item === "tool" ? t.tool : t.runs, r));
  const value = (x: Row["before"]) => (typeof x === "boolean" ? (x ? t.allowed : t.not_allowed) : String(x));
  const rows = v.rows
    .map((r) => `<tr data-item="${r.item}" data-key="${esc(r.key)}"><th scope="row">${esc(label(r))}</th><td data-before>${esc(value(r.before))}</td><td data-after>${esc(value(r.after))}</td></tr>`)
    .join("\n");
  return document(
    lang,
    esc(t.title),
    `<main data-state="${v.state}" data-kind="${v.kind}">
<h1>${esc(t.title)}</h1>
${v.state === "pending" ? `<p class="sub">${esc(t.note)}</p>` : `<p role="status">${esc(t[v.state])}</p>`}
${v.error ? `<p class="error" role="alert">${esc(render(v.error, lang))}</p>` : ""}
${rows ? `<table>\n<thead><tr><th scope="col">${esc(t.item)}</th><th scope="col">${esc(t.before)}</th><th scope="col">${esc(t.after)}</th></tr></thead>\n<tbody>\n${rows}\n</tbody>\n</table>` : ""}
${
  v.state === "pending"
    ? `<form method="post">\n<input type="hidden" name="nonce" value="${esc(nonce)}">\n<button class="primary" type="submit" name="decision" value="approve">${esc(t.approve)}</button>\n<button type="submit" name="decision" value="reject">${esc(t.reject)}</button>\n</form>`
    : `<p><a class="button primary" href="/action">${esc(t.back)}</a></p>`
}
</main>
`,
    CSS,
  );
}
