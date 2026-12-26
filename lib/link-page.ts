// /action/links/<id> の画面。t3 の画面に足したスクリプトが動かないときの逃げ道なので、script を使わずフォームだけで戻せる
import type { Link } from "./links";
import { html, linkText, type Lang } from "./messages";

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const document = (lang: Lang, title: string, main: string, css = "") => `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title}</title>
<style>
:root { --background: #ffffff; --foreground: #09090b; --muted-foreground: #71717b; --border: #e4e4e7; --primary: #18181b; --primary-foreground: #fafafa; --destructive: #e7000b; --ring: #9f9fa9; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--background); color: var(--foreground); font: 16px/1.6 Inter, "Noto Sans JP", system-ui, sans-serif; }
main { max-width: 560px; margin: 0 auto; padding: 48px 24px; }
h1 { font-size: 20px; font-weight: 600; margin: 0 0 16px; overflow-wrap: anywhere; }
p { margin: 0 0 16px; overflow-wrap: anywhere; }
.sub { font-size: 14px; color: var(--muted-foreground); }
.error { font-size: 14px; color: var(--destructive); }
form { display: flex; gap: 8px; flex-wrap: wrap; margin: 24px 0 0; }
button, a.button { font: inherit; font-size: 14px; line-height: 20px; padding: 8px 16px; border-radius: 6px; border: 1px solid var(--border); background: var(--background); color: var(--foreground); cursor: pointer; text-decoration: none; }
button.primary, a.primary { background: var(--primary); border-color: var(--primary); color: var(--primary-foreground); }
:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
${css}</style>
</head>
<body>
${main}</body>
</html>
`;

export function linkPage(l: Link, lang: Lang): string {
  const t = (key: Parameters<typeof linkText>[0]) => esc(linkText(key, lang, l.repo));
  const heading = { starting: t("starting"), ready: t("title"), failed: t("failed"), reverted: t("reverted") }[l.state];
  const open = l.state === "ready" || l.state === "starting";
  return document(
    lang,
    heading,
    `<main data-state="${l.state}">
<h1>${heading}</h1>
${l.reason ? `<p>${esc(l.reason)}</p>` : ""}
${l.error ? `<p class="error" role="alert">${esc(l.error.message)}</p>` : ""}
${open ? `<p class="sub">${t("note")}</p>\n<p class="sub">${t("kept")}</p>` : ""}
<form method="post">
${open ? `<button class="primary" type="submit">${t("back")}</button>` : `<a class="button primary" href="${esc(l.source.path)}">${t("source")}</a>`}
${l.state === "ready" && l.target ? `<a class="button" href="${esc(l.target.path)}">${t("stay")}</a>` : ""}
</form>
</main>
`,
  );
}

/** サービスから戻ってきて、つなげなかったときの画面 */
export const connectFailedPage = (code: string, reason: string, lang: Lang) =>
  document(
    lang,
    html("mcp_connect_failed", lang),
    `<main data-state="failed" data-code="${esc(code)}">
<h1>${html("mcp_connect_failed", lang)}</h1>
<p class="error" role="alert">${esc(reason)}</p>
<p><a class="button primary" href="/action#mcp-section">${html("mcp_connect_back", lang)}</a></p>
</main>
`,
  );
