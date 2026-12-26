// 中継の行き先の会話のコンテナが、止まっているか見つからないときに、ページの代わりに出す画面（#58）
import source from "../client/unit.js?raw";
import { document, esc } from "./link-page";
import { msg, render, unitText, type Lang } from "./messages";

export type UnitPhase = "stopped" | "starting";
/** 起動の段の上限（コンテナの起動5分、退避の戻し10分、t3 の起動150秒）より長く待つ */
export const WATCH_LIMIT_MS = 20 * 60_000;
export const WATCH_EVERY_MS = 3_000;

const embed = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
const CSP = (script: string) => `default-src 'none'; script-src ${script}; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

function respond(body: string, status: number, nonce?: string) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "referrer-policy": "same-origin",
      "content-security-policy": CSP(nonce ? `'nonce-${nonce}'` : "'none'"),
    },
  });
}

export function unitPage(env: string, phase: UnitPhase, lang: Lang): Response {
  const t = unitText(lang);
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const on = { env, phase, text: t, every: WATCH_EVERY_MS, limit: WATCH_LIMIT_MS };
  return respond(
    document(
      lang,
      esc(t[phase]),
      `<main data-unit-phase="${phase}" data-environment="${esc(env)}">
<h1 id="title">${esc(t[phase])}</h1>
<p class="sub" id="note">${esc(t[`${phase}_note`])}</p>
<p class="error" id="error" role="alert"></p>
<form>
<button class="primary" type="button" id="start"${phase === "stopped" ? "" : " hidden"}>${esc(t.start)}</button>
<button class="primary" type="button" id="reload" hidden>${esc(t.reload)}</button>
<a class="button" href="/action">${esc(t.actionPage)}</a>
</form>
</main>
<script nonce="${nonce}">(() => {
${source}
watchUnit(window, ${embed(on)});
})();</script>
`,
    ),
    503,
    nonce,
  );
}

export function missingPage(lang: Lang): Response {
  const t = unitText(lang);
  return respond(
    document(
      lang,
      esc(t.missing),
      `<main data-unit-phase="missing">
<h1>${esc(t.missing)}</h1>
<p>${esc(render(msg("environment_not_found"), lang))}</p>
<p><a class="button primary" href="/action">${esc(t.actionPage)}</a></p>
</main>
`,
    ),
    404,
  );
}
