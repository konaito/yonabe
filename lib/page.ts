// 起動、停止、Claude と GitHub の認証、repo を開く画面。t3 の画面とは別に、コンテナが止まっていても開ける。
// 文は lib/messages.ts に2言語で置く。HTML の中は h()、script の中は t() で引く
import { LIMIT_KEYS } from "./limits";
import { PRESETS, SERVER_NAME } from "./mcp-servers";
import { html, scriptText, type Lang } from "./messages";

/** Google の文書（Gmail の MCP の設定）が案内する画面。Personal mode は、Web application と AI-powered agent を選んだ状態で開く */
const googleLink = (path: string, label: string) => `<a href="https://console.cloud.google.com/${path}" target="_blank" rel="noopener noreferrer">${label}</a>`;
const GOOGLE_PERSONAL_MODE = "auth/overview/personal?apis=ws,wsmcp,tasksmcp&amp;clientType=web&amp;isAgent=true";
const GMAIL_SCOPE = PRESETS.find((p) => p.name === "gmail")!.scope;

/** script に埋める JSON。</script> で途中で閉じないようにする */
const embed = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

// script の中の決まり: 隠れているタブでは履歴を読み直さない。一覧はセッションの数だけ Durable Object の行を読むため
const build = (lang: Lang, h = (key: Parameters<typeof html>[0]) => html(key, lang)) => `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>action</title>
<style>
:root {
  --background: #ffffff; --foreground: #09090b; --muted: #f4f4f5; --muted-foreground: #71717b;
  --border: #e4e4e7; --primary: #18181b; --primary-foreground: #fafafa; --destructive: #e7000b; --ring: #9f9fa9;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--background); color: var(--foreground); font: 16px/1.6 Inter, "Noto Sans JP", system-ui, sans-serif; }
main { max-width: 560px; margin: 0 auto; padding: 48px 24px; }
h1 { font-size: 20px; font-weight: 600; margin: 0 0 32px; }
h2 { font-size: 16px; font-weight: 600; margin: 0 0 8px; }
h3 { font-size: 14px; font-weight: 600; margin: 16px 0 0; }
section { border-top: 1px solid var(--border); padding: 24px 0; }
p { margin: 0 0 16px; }
.sub { font-size: 14px; color: var(--muted-foreground); }
.sub a { color: inherit; }
.error { font-size: 14px; color: var(--destructive); }
.row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.state { font-size: 24px; font-weight: 600; margin: 0 0 8px; }
button, a.button { font: inherit; font-size: 14px; line-height: 20px; padding: 8px 16px; border-radius: 6px; border: 1px solid var(--border); background: var(--background); color: var(--foreground); cursor: pointer; text-decoration: none; }
button.primary, a.primary { background: var(--primary); border-color: var(--primary); color: var(--primary-foreground); }
button:disabled { opacity: 0.5; cursor: default; }
ul { list-style: none; margin: 0 0 16px; padding: 0; font-size: 14px; }
li { display: flex; gap: 8px; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--border); }
li span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
input, select, textarea { font: inherit; font-size: 14px; line-height: 20px; flex: 1; min-width: 200px; padding: 8px 12px; border-radius: 6px; border: 1px solid var(--border); background: var(--background); color: var(--foreground); }
select { flex: 0 1 auto; min-width: 0; }
textarea { display: block; width: 100%; min-width: 0; resize: vertical; }
input[type="checkbox"] { flex: 0 0 auto; min-width: 0; margin: 0; }
label.check { display: flex; gap: 8px; align-items: center; font-size: 14px; }
.warn { display: block; color: var(--destructive); }
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
#history-list li { display: block; padding: 0; }
.session { display: block; width: 100%; text-align: left; border: 0; border-radius: 0; padding: 12px 0; background: var(--background); }
#history-list .read { display: inline-block; padding: 0 0 12px; font-size: 14px; color: var(--foreground); }
.session:disabled { opacity: 1; cursor: default; }
.session strong { display: block; font-weight: 600; overflow-wrap: anywhere; }
.session small { display: block; font-size: 14px; color: var(--muted-foreground); overflow-wrap: anywhere; }
.badge { display: inline-block; font-size: 14px; line-height: 20px; padding: 0 8px; border-radius: 6px; background: var(--muted); color: var(--foreground); margin-right: 8px; }
code { font-size: 14px; overflow-wrap: anywhere; }
summary { font-weight: 600; cursor: pointer; padding: 4px 0; }
details[open] summary { margin: 0 0 16px; }
#settings-form { display: grid; gap: 16px; margin: 0 0 16px; }
#env-form { display: grid; gap: 8px; margin: 0 0 16px; }
.field { display: grid; gap: 4px; font-size: 14px; }
.field input { min-width: 0; }
.field small { font-size: 14px; }
#mcp-list li { display: block; }
#mcp-list .row { margin: 8px 0 0; }
#mcp-presets { margin: 0 0 8px; }
#mcp-state:not(:empty) { margin-top: 8px; }
#mcp-tools { margin: 0 0 16px; }
#mcp-tools ul { max-height: 384px; overflow-y: auto; padding: 0 12px; border: 1px solid var(--border); border-radius: 6px; }
#mcp-tools li:last-child { border-bottom: 0; }
#mcp-client { display: grid; gap: 12px; margin: 0 0 16px; padding: 16px; border: 1px solid var(--border); border-radius: 6px; }
#mcp-client p { margin: 0; }
#mcp-client ol { margin: 0; padding-left: 20px; font-size: 14px; }
#mcp-client ol li { display: list-item; padding: 4px 0; border-bottom: 0; }
#mcp-client a { color: inherit; }
#mcp-client-same { display: grid; gap: 8px; }
#mcp-client-new { display: grid; gap: 12px; }
#mcp-google { display: grid; gap: 8px; }
#mcp-google summary { font-size: 14px; }
#mcp-google details[open] summary { margin: 0; }
#mcp-google details p { margin: 8px 0 0; }
#mcp-redirect { display: block; flex: 1; min-width: 200px; padding: 8px 12px; border-radius: 6px; background: var(--muted); line-height: 20px; }
[hidden] { display: none !important; }
</style>
</head>
<body>
<main data-phase="loading">
<h1>action</h1>
<section>
  <p class="state" id="state" role="status">${h("checking")}</p>
  <p class="sub" id="detail"></p>
  <p class="sub" id="run-containers" data-count="0" hidden></p>
  <p class="error" id="error" role="alert" hidden></p>
  <div class="row">
    <button class="primary" id="start" hidden>${h("start")}</button>
    <a class="button primary" id="open" href="/#no-project" hidden>${h("open")}</a>
    <button id="stop" hidden>${h("stop")}</button>
  </div>
</section>
<section id="chat-section" data-phase="stopped">
  <h2>${h("chat_title")}</h2>
  <p class="sub">${h("chat_note")}</p>
  <div class="row"><button type="button" id="chat-open">${h("chat_open")}</button></div>
  <p class="sub" id="chat-state" role="status"></p>
  <p class="error" id="chat-error" role="alert" hidden></p>
  <div id="chat-changes" data-count="0" hidden>
    <h3>${h("chat_changes")}</h3>
    <ul id="chat-changes-list"></ul>
  </div>
</section>
<section id="history-section" data-count="0">
  <h2>${h("history")}</h2>
  <p class="sub" id="history-note">${h("history_note")}</p>
  <form class="row" id="history-form" autocomplete="off" role="search">
    <input id="history-q" type="search" aria-label="${h("history_search")}" placeholder="${h("history_search_hint")}" autocomplete="off" spellcheck="false">
    <select id="history-repo" aria-label="${h("history_repo")}"><option value="">${h("all_repos")}</option></select>
    <select id="history-state" aria-label="${h("history_state")}"><option value="">${h("all_states")}</option></select>
  </form>
  <p class="sub" id="history-count" role="status"></p>
  <ul id="history-list"></ul>
  <p class="error" id="history-error" role="alert" hidden></p>
</section>
<section>
  <h2>Claude</h2>
  <p class="sub" id="key-state"></p>
  <p class="sub">${h("claude_note")}</p>
  <form class="row" id="key-form" autocomplete="off">
    <input id="key" type="password" aria-label="${h("claude_input")}" placeholder="sk-ant-…" autocomplete="off" spellcheck="false" required>
    <button type="submit">${h("save")}</button>
    <button type="button" id="key-delete" hidden>${h("delete")}</button>
  </form>
  <p class="error" id="key-error" role="alert" hidden></p>
</section>
<section>
  <h2>GitHub</h2>
  <ul id="gh-list" hidden></ul>
  <p class="sub" id="gh-note" hidden>${h("gh_note")}</p>
  <p class="sub">${h("gh_classic")}</p>
  <p class="sub">${h("gh_fine")}</p>
  <form class="row" id="gh-form" autocomplete="off">
    <input id="gh-owner" aria-label="${h("gh_owner")}" placeholder="${h("gh_owner_hint")}" autocomplete="off" autocapitalize="off" spellcheck="false">
    <input id="gh-token" type="password" aria-label="${h("gh_token")}" placeholder="${h("gh_token_hint")}" autocomplete="off" spellcheck="false" required>
    <button type="submit">${h("save")}</button>
  </form>
  <p class="error" id="gh-error" role="alert" hidden></p>
</section>
<section id="mcp-section" data-count="0">
  <h2>${h("mcp_title")}</h2>
  <p class="sub">${h("mcp_note")}</p>
  <p class="sub">${h("mcp_write_note")}</p>
  <ul id="mcp-list" hidden></ul>
  <form id="mcp-tools" autocomplete="off" hidden>
    <p id="mcp-tools-title"></p>
    <ul id="mcp-tools-list"></ul>
    <p><label class="check"><input type="checkbox" id="mcp-runs"><span>${h("mcp_runs")}</span></label></p>
    <div class="row">
      <button type="submit" class="primary">${h("save")}</button>
      <button type="button" id="mcp-tools-cancel">${h("token_cancel")}</button>
    </div>
  </form>
  <div class="row" id="mcp-presets" hidden></div>
  <form id="mcp-client" autocomplete="off" data-guide="" hidden>
    <p id="mcp-client-title"></p>
    <div class="field" id="mcp-client-name-field" hidden><label for="mcp-client-name">${h("mcp_client_name")}</label><input id="mcp-client-name" aria-describedby="mcp-client-name-hint" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" disabled><small class="sub" id="mcp-client-name-hint">${h("mcp_client_name_note")}</small></div>
    <div class="field" id="mcp-client-from-field" hidden><label for="mcp-client-from">${h("mcp_client_from")}</label><select id="mcp-client-from" aria-describedby="mcp-client-same"></select></div>
    <div class="sub" id="mcp-client-same" hidden>
      <p>${h("mcp_client_same_note")}</p>
      <p id="mcp-google-same" hidden>${h("mcp_google_same_note")}</p>
    </div>
    <div id="mcp-client-new">
      <p class="sub">${h("mcp_client_note")}</p>
      <div id="mcp-google" hidden>
        <p class="sub">${h("mcp_google_which")}</p>
        <details name="mcp-google">
          <summary>${h("mcp_google_multi")}</summary>
          <ol>
            <li>${h("mcp_google_multi_project")}</li>
            <li>${h("mcp_google_multi_api")} ${googleLink("flows/enableapi?apiid=gmail.googleapis.com", "Gmail API")}, ${googleLink("flows/enableapi?apiid=gmailmcp.googleapis.com", "Gmail MCP API")}</li>
            <li>${googleLink("auth/branding", "Branding")}${h("mcp_google_multi_branding")}</li>
            <li>${googleLink("auth/audience", "Audience")}${h("mcp_google_multi_users")}</li>
            <li>${googleLink("auth/scopes", "Data Access")}${h("mcp_google_multi_scope")} <code>${GMAIL_SCOPE}</code></li>
            <li>${googleLink("auth/clients/create", "Create Client")}${h("mcp_google_multi_client")}</li>
            <li>${h("mcp_google_agent")}</li>
            <li>${h("mcp_google_multi_create")}</li>
          </ol>
          <p class="sub">${h("mcp_google_multi_note")}</p>
        </details>
        <details name="mcp-google">
          <summary>${h("mcp_google_single")}</summary>
          <ol>
            <li>${h("mcp_google_open")} ${googleLink(GOOGLE_PERSONAL_MODE, h("mcp_google_link"))}</li>
            <li>${h("mcp_google_account")}</li>
            <li>${h("mcp_google_project")}</li>
            <li>${h("mcp_google_redirect")}</li>
            <li>${h("mcp_google_agent")}</li>
            <li>${h("mcp_google_continue")}</li>
            <li>${h("mcp_google_paste")}</li>
          </ol>
          <p class="sub">${h("mcp_google_note")}</p>
        </details>
      </div>
      <div class="field">
        <span id="mcp-redirect-label">${h("mcp_client_redirect")}</span>
        <div class="row"><code id="mcp-redirect" aria-labelledby="mcp-redirect-label"></code><button type="button" id="mcp-redirect-copy">${h("mcp_copy")}</button></div>
      </div>
      <div class="field"><label for="mcp-client-id">${h("mcp_client_id")}</label><input id="mcp-client-id" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="512" required></div>
      <div class="field"><label for="mcp-client-secret">${h("mcp_client_secret")}</label><input id="mcp-client-secret" type="password" autocomplete="off" spellcheck="false" maxlength="512" required></div>
      <p class="sub">${h("mcp_client_secret_note")}</p>
    </div>
    <p class="sub" id="mcp-client-scope" hidden></p>
    <div class="row">
      <button type="submit" class="primary" id="mcp-client-connect">${h("mcp_client_connect")}</button>
      <button type="button" id="mcp-client-cancel">${h("token_cancel")}</button>
    </div>
  </form>
  <form class="row" id="mcp-form" autocomplete="off">
    <input id="mcp-name" aria-label="${h("mcp_name")}" placeholder="${h("mcp_name_hint")}" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" required>
    <input id="mcp-url" type="url" aria-label="${h("mcp_url")}" placeholder="https://api.githubcopilot.com/mcp/" autocomplete="off" spellcheck="false" required>
    <input id="mcp-token" type="password" aria-label="${h("mcp_token")}" placeholder="${h("mcp_token_hint")}" autocomplete="off" spellcheck="false">
    <button type="submit" id="mcp-add"></button>
  </form>
  <p class="sub" id="mcp-state" role="status"></p>
  <p class="error" id="mcp-error" role="alert" hidden></p>
  <details id="mcp-calls">
    <summary>${h("mcp_calls")}</summary>
    <ul id="mcp-calls-list"></ul>
  </details>
</section>
<section id="repo-section" hidden>
  <h2>${h("repo_title")}</h2>
  <p class="sub" id="repo-state" role="status"></p>
  <form class="row" id="repo-form" autocomplete="off">
    <input id="repo" list="repos" aria-label="repo" placeholder="owner/repo" autocomplete="off" autocapitalize="off" spellcheck="false" required>
    <datalist id="repos"></datalist>
    <button type="submit" id="repo-open">${h("open")}</button>
  </form>
  <p class="error" id="repo-error" role="alert" hidden></p>
</section>
<section id="env-section" data-count="0" data-need="0">
  <h2>${h("env_title")}</h2>
  <p class="sub">${h("env_note")}</p>
  <ul id="env-list" hidden></ul>
  <p class="sub warn" id="env-warn">${h("env_warn")}</p>
  <form id="env-form" autocomplete="off">
    <div class="row">
      <input id="env-repo" list="repos" aria-label="${h("env_repo")}" placeholder="owner/repo" autocomplete="off" autocapitalize="off" spellcheck="false" required>
      <input id="env-name" aria-label="${h("env_name")}" placeholder="${h("env_name_hint")}" maxlength="128" autocomplete="off" autocapitalize="off" spellcheck="false" required>
    </div>
    <textarea id="env-value" rows="3" aria-label="${h("env_value")}" aria-describedby="env-warn" placeholder="${h("env_value_hint")}" autocomplete="off" autocapitalize="off" spellcheck="false" required></textarea>
    <div class="row"><button type="submit">${h("save")}</button></div>
  </form>
  <p class="sub" id="env-state" role="status"></p>
  <p class="error" id="env-error" role="alert" hidden></p>
</section>
<section id="tokens-section">
  <h2>${h("tokens_title")}</h2>
  <p class="sub">${h("tokens_note")}</p>
  <p class="sub" id="token-power">${h("token_power")}</p>
  <ul id="token-list" hidden></ul>
  <form class="row" id="token-edit" autocomplete="off" hidden>
    <input id="token-edit-allow" aria-label="${h("token_allow")}" placeholder="${h("token_allow_hint")}" autocomplete="off" autocapitalize="off" spellcheck="false" required>
    <label class="check"><input type="checkbox" id="token-edit-text">${h("token_text")}</label>
    <button type="submit" id="token-edit-save">${h("token_save")}</button>
    <button type="button" id="token-edit-cancel">${h("token_cancel")}</button>
  </form>
  <p class="sub" id="token-new" role="status" hidden>${h("token_new")} <code id="token-value"></code></p>
  <form class="row" id="token-form" autocomplete="off">
    <input id="token-name" aria-label="${h("token_name")}" placeholder="${h("token_name_hint")}" maxlength="40" autocomplete="off" required>
    <input id="token-repo" aria-label="${h("token_repo")}" placeholder="${h("token_repo")}" autocomplete="off" autocapitalize="off" spellcheck="false">
    <input id="token-allow" aria-label="${h("token_allow")}" placeholder="${h("token_allow_hint")}" autocomplete="off" autocapitalize="off" spellcheck="false" required>
    <label class="check"><input type="checkbox" id="token-text">${h("token_text")}</label>
    <button type="submit">${h("token_create")}</button>
  </form>
  <p class="error" id="token-error" role="alert" hidden></p>
</section>
<section id="model-section" data-model="">
  <h2>${h("model_title")}</h2>
  <p class="sub">${h("model_note")}</p>
  <form class="row" id="model-form" autocomplete="off">
    <input id="model" list="model-choices" aria-label="${h("model_input")}" placeholder="claude-opus-5-5" autocomplete="off" autocapitalize="off" spellcheck="false">
    <datalist id="model-choices"></datalist>
    <button type="submit">${h("save")}</button>
  </form>
  <p class="sub" id="model-state" role="status"></p>
  <p class="error" id="model-error" role="alert" hidden></p>
</section>
<section id="settings-section" data-saved="">
  <details id="settings">
    <summary>${h("settings_title")}</summary>
    <p class="sub">${h("settings_note")}</p>
    <p class="sub" id="settings-disabled" hidden>${h("settings_disabled")}</p>
    <form id="settings-form" autocomplete="off" novalidate>
${LIMIT_KEYS.map((k) => `      <div class="field"><label for="lim-${k}">${h(`lim_${k}`)}</label><input id="lim-${k}" name="${k}" type="number" inputmode="decimal" aria-describedby="lim-${k}-hint"><small class="sub" id="lim-${k}-hint"></small></div>`).join("\n")}
      <div class="row">
        <button type="submit" class="primary">${h("save")}</button>
        <button type="button" id="settings-reset">${h("settings_reset")}</button>
      </div>
    </form>
    <p class="sub" id="settings-state" role="status"></p>
    <p class="error" id="settings-error" role="alert" hidden></p>
    <h2>${h("size_title")}</h2>
    <p class="sub" id="size" data-type=""></p>
    <p class="sub">${h("size_how")}</p>
    <p class="sub">${h("cost_note")}</p>
  </details>
</section>
<section>
  <h2>${h("usage_title")}</h2>
  <p class="sub" id="usage"></p>
  <p class="sub" id="backup"></p>
</section>
<section>
  <p class="sub">${h("unofficial")}</p>
</section>
</main>
<script>
const T = ${embed(scriptText(lang))};
const t = (key, args) => T[key].replace(/{([a-z]+)}/g, (all, k) => String(args[k]));
const STATES = ["running", "waiting", "failed", "open", "merged", "closed", "idle"];
const $ = (id) => document.getElementById(id);
const api = (path, init) => fetch("/action/api/" + path, init);
const show = (id, on) => { $(id).hidden = !on; };
const fail = (id, text) => { $(id).textContent = text || ""; show(id, Boolean(text)); };
// English dates follow the browser's own region when it is an English one
const LOCALE = document.documentElement.lang === "ja" ? "ja-JP" : /^en/i.test(navigator.language) ? navigator.language : "en-US";
const time = (ms) => new Date(ms).toLocaleString(LOCALE, { month: LOCALE === "ja-JP" ? "numeric" : "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const ownerName = (o) => o === null ? t("all_owners") : o;
// Without an environmentId in the path, a t3 page goes to the container in the cookie and this tab's pin (lib/routing.ts). Clear them so that the entry opens, not the last conversation's container
const openT3 = (path) => {
  try { for (const k of ["action-env", "action-env-reloaded"]) sessionStorage.removeItem(k); } catch {}
  document.cookie = "action-env=; Path=/; Max-Age=0; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : "");
  location.href = path;
};
// The draft has no environmentId in its path yet, so pin this tab and the cookie to the repository's own container
const openIn = (env, path) => {
  try { sessionStorage.setItem("action-env", env); sessionStorage.removeItem("action-env-reloaded"); } catch {}
  document.cookie = "action-env=" + env + "; Path=/; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : "");
  location.href = path;
};
let envRev = null;
let goWhenReady = false;
let goPath = null;
let ghShown = null;
let opening = false;
let timer;
async function refresh() {
  clearTimeout(timer);
  let s;
  try {
    const r = await api("status", { cache: "no-store" });
    if (!r.ok) throw new Error("status " + r.status);
    s = await r.json();
  } catch (e) {
    fail("error", t("status_failed"));
    timer = setTimeout(refresh, 10000);
    return;
  }
  document.querySelector("main").dataset.phase = s.phase;
  if (s.phase === "running" && goPath) { openT3(goPath); return; }
  if (s.phase === "running" && goWhenReady) { openT3("/#no-project"); return; }
  $("state").textContent = t("phase_" + s.phase);
  const sec = s.startedAt ? Math.round((s.now - s.startedAt) / 1000) : 0;
  $("detail").textContent =
    s.phase === "starting" ? t("starting_for", { sec }) :
    s.phase === "running" ? (s.turnActive ? t("turn_active") : t("stops_at", { time: time(s.idleStopAt) })) :
    s.phase === "stopped" && s.reason ? t("reason_" + s.reason) : "";
  fail("error", s.phase === "stopped" ? s.lastError : "");
  show("start", s.phase === "stopped"); show("open", s.phase === "running"); show("stop", s.phase === "running" || s.runContainers > 0);
  $("run-containers").dataset.count = String(s.runContainers);
  $("run-containers").textContent = s.runContainers > 0 ? t("run_containers", { count: s.runContainers }) : "";
  show("run-containers", s.runContainers > 0);
  $("key-state").textContent = s.key
    ? t("key_saved", { kind: t("kind_" + s.key.kind), time: time(s.key.savedAt) }) + (s.key.kind === "setup-token" ? t("join") + t("key_untested") : "")
    : t("key_none");
  show("key-delete", Boolean(s.key));
  renderGitHub(s.github);
  if (s.envRev !== envRev) { envRev = s.envRev; loadEnv(); }
  const job = s.repo;
  const busy = Boolean(job) && (job.state === "queued" || job.state === "opening");
  $("repo-open").disabled = busy;
  $("repo-section").dataset.repo = job ? job.state : "none";
  $("repo-state").textContent = busy ? t(job.state === "queued" ? "repo_starting" : "repo_opening", { repo: job.name }) : job && job.state === "ready" ? t("repo_ready", { repo: job.name }) : t("repo_note");
  fail("repo-error", job && job.state === "failed" ? t("repo_failed", { repo: job.name, reason: job.error }) : repoRefused || repoError);
  if (opening && !busy) { opening = false; if (job && job.state === "ready" && job.environment) { openIn(job.environment, "/#repo=" + job.name); return; } }
  $("usage").textContent = t("usage", { used: (s.usage.usedMs / 3600000).toFixed(1), limit: s.usage.limitMs / 3600000 });
  $("backup").textContent = s.backup ? t("backup_last", { time: time(s.backup.at), size: (s.backup.size / 1048576).toFixed(1) }) : t("backup_none");
  if (s.restoreFallback) $("backup").textContent += t("join") + t("backup_fallback", { time: time(s.restoreFallback.at), skipped: s.restoreFallback.skipped, from: time(s.restoreFallback.from) });
  timer = setTimeout(refresh, busy || s.phase === "starting" || s.phase === "stopping" ? 1000 : 10000);
}
async function act(path, init, errorId) {
  fail(errorId, "");
  const r = await api(path, init);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) fail(errorId, body.error || t("failed", { status: r.status }));
  return r.ok;
}
let repoError = "";
let repoRefused = "";
async function loadRepos() {
  const r = await api("github/repos", { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) { repoError = t("repos_failed"); fail("repo-error", repoError); return; }
  const list = await r.json();
  $("repos").replaceChildren(...list.repos.map((x) => { const o = document.createElement("option"); o.value = x.name; o.label = x.private ? "private" : "public"; return o; }));
  repoError = list.errors.map((e) => ownerName(e.owner) + ": " + e.error).join(t("join"));
  fail("repo-error", repoError);
}
function renderGitHub(tokens) {
  const now = JSON.stringify(tokens);
  if (now === ghShown) return;
  ghShown = now;
  show("gh-list", tokens.length > 0); show("gh-note", tokens.length > 0); show("repo-section", tokens.length > 0);
  $("gh-list").replaceChildren(...tokens.map((g) => {
    const li = document.createElement("li");
    li.dataset.owner = g.owner === null ? "*" : g.owner;
    li.dataset.default = String(g.isDefault);
    const text = document.createElement("span");
    text.textContent = t("gh_item", { owner: ownerName(g.owner), kind: t("kind_" + g.kind), login: g.login, time: time(g.savedAt) }) + (g.isDefault ? t("gh_default") : "");
    const button = (action, label, aria, method) => {
      const b = document.createElement("button");
      b.type = "button"; b.dataset.action = action; b.textContent = label; b.setAttribute("aria-label", aria);
      b.onclick = async () => { b.disabled = true; await act("github/tokens", json(method, { owner: g.owner }), "gh-error"); b.disabled = false; refresh(); };
      return b;
    };
    li.append(text, ...(g.isDefault ? [] : [button("default", t("make_default"), t("make_default_label", { owner: ownerName(g.owner) }), "PATCH")]), button("delete", t("delete"), t("gh_delete_label", { owner: ownerName(g.owner) }), "DELETE"));
    return li;
  }));
  if (tokens.length > 0) loadRepos(); else $("repos").replaceChildren();
}
const json = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const fineUrl = () => {
  const q = new URLSearchParams({ name: "action", contents: "write", pull_requests: "write" });
  const owner = $("gh-owner").value.trim();
  if (owner) q.set("target_name", owner);
  $("gh-fine").href = "https://github.com/settings/personal-access-tokens/new?" + q;
};
$("gh-owner").oninput = fineUrl;
fineUrl();
$("gh-form").onsubmit = async (e) => {
  e.preventDefault();
  const token = $("gh-token").value;
  $("gh-token").value = "";
  if (await act("github/tokens", json("PUT", { owner: $("gh-owner").value, token }), "gh-error")) { $("gh-owner").value = ""; fineUrl(); refresh(); }
};
$("repo-form").onsubmit = async (e) => {
  e.preventDefault();
  $("repo-open").disabled = true;
  opening = await act("github/repos", json("POST", { repo: $("repo").value }), "repo-error");
  repoRefused = opening ? "" : $("repo-error").textContent;
  $("repo-open").disabled = false;
  refresh();
};
async function loadChanges() {
  const r = await api("changes", { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) return;
  const list = (await r.json()).changes;
  $("chat-changes").hidden = list.length === 0;
  $("chat-changes").dataset.count = list.length;
  $("chat-changes-list").replaceChildren(...list.map((c) => {
    const a = document.createElement("a");
    a.href = c.path;
    a.dataset.kind = c.kind;
    a.textContent = (c.kind === "limits" ? t("change_limits") : c.kind === "model" ? t("change_model") : t("change_mcp_tools")) + t("dot") + new Date(c.at).toLocaleTimeString();
    const li = document.createElement("li");
    li.append(a);
    return li;
  }));
}
loadChanges();
document.addEventListener("visibilitychange", () => { if (!document.hidden) loadChanges(); });
let chatTimer;
let chatUntil = 0;
async function watchChat() {
  clearTimeout(chatTimer);
  const r = await api("settings-chat", { cache: "no-store" }).catch(() => null);
  const v = r && r.ok ? await r.json() : null;
  if (v) $("chat-section").dataset.phase = v.phase;
  if (v && v.phase === "running" && v.environment) { openIn(v.environment, "/#no-project"); return; }
  const stopped = Boolean(v) && v.phase === "stopped";
  if (stopped || Date.now() > chatUntil) {
    $("chat-open").disabled = false;
    $("chat-state").textContent = "";
    fail("chat-error", stopped ? v.error || t("chat_stopped") : t("chat_slow"));
    return;
  }
  chatTimer = setTimeout(watchChat, 2000);
}
$("chat-open").onclick = async () => {
  $("chat-open").disabled = true;
  if (!(await act("settings-chat", { method: "POST" }, "chat-error"))) { $("chat-open").disabled = false; return; }
  $("chat-state").textContent = t("chat_starting");
  chatUntil = Date.now() + 20 * 60000;
  watchChat();
};
$("open").onclick = (e) => { e.preventDefault(); openT3("/#no-project"); };
$("start").onclick = async () => { $("start").disabled = true; goWhenReady = await act("start", { method: "POST" }, "error"); $("start").disabled = false; if (goWhenReady) refresh(); };
$("stop").onclick = async () => { if (await act("stop", { method: "POST" }, "error")) refresh(); };
$("key-form").onsubmit = async (e) => {
  e.preventDefault();
  const input = $("key");
  const value = input.value;
  input.value = "";
  if (await act("claude", json("PUT", { value }), "key-error")) refresh();
};
$("key-delete").onclick = async () => { if (await act("claude", { method: "DELETE" }, "key-error")) refresh(); };
async function loadEnv() {
  const r = await api("env", { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) { fail("env-error", t("env_failed")); return; }
  const { repos } = await r.json();
  const items = [];
  let need = 0;
  for (const e of repos) {
    for (const v of e.need) { need++; items.push(envItem(e.repo, v.name, "need", t("env_missing", { time: time(v.at) }))); }
    for (const v of e.vars) items.push(envItem(e.repo, v.name, "set", t("env_saved_at", { time: time(v.savedAt) })));
  }
  $("env-section").dataset.need = String(need);
  $("env-section").dataset.count = String(items.length - need);
  show("env-list", items.length > 0);
  $("env-list").replaceChildren(...items);
}
function envItem(repo, name, state, note) {
  const li = document.createElement("li");
  li.dataset.repo = repo; li.dataset.name = name; li.dataset.state = state;
  const text = document.createElement("span");
  text.textContent = repo + t("dot") + name + t("dot") + note;
  const button = (action, label, aria, onclick) => {
    const b = document.createElement("button");
    b.type = "button"; b.dataset.action = action; b.textContent = label; b.setAttribute("aria-label", aria);
    b.onclick = async () => { b.disabled = true; await onclick(); b.disabled = false; };
    return b;
  };
  const remove = (body) => async () => { await act("env", json("DELETE", body), "env-error"); loadEnv(); };
  if (state === "need") li.append(text,
    button("enter", t("env_enter"), t("env_enter_label", { name, repo }), () => { $("env-repo").value = repo; $("env-name").value = name; $("env-value").focus(); }),
    button("dismiss", t("env_dismiss"), t("env_dismiss_label", { name, repo }), remove({ repo, name, need: true })));
  else li.append(text, button("delete", t("delete"), t("env_delete_label", { name, repo }), remove({ repo, name })));
  return li;
}
$("env-form").onsubmit = async (e) => {
  e.preventDefault();
  fail("env-error", "");
  $("env-state").textContent = "";
  const r = await api("env", json("PUT", { repo: $("env-repo").value, name: $("env-name").value, value: $("env-value").value }));
  const body = await r.json().catch(() => ({}));
  if (!r.ok) { fail("env-error", body.error || t("failed", { status: r.status })); return; }
  $("env-value").value = ""; $("env-name").value = "";
  $("env-state").textContent = !body.applied ? t("env_not_applied") : body.continued ? t("env_continued", { count: body.continued }) : t("env_saved");
  loadEnv();
};
async function loadTokens() {
  const r = await api("tokens", { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) { fail("token-error", t("tokens_failed")); return; }
  const { tokens } = await r.json();
  show("token-list", tokens.length > 0);
  $("token-list").replaceChildren(...tokens.map((k) => {
    const li = document.createElement("li");
    li.dataset.token = k.id;
    li.dataset.allow = k.allow.join(" ");
    li.dataset.text = String(k.text);
    li.dataset.legacy = String(k.legacy);
    const all = k.allow.includes("*");
    const text = document.createElement("span");
    text.textContent = t(k.repo ? "token_item_repo" : "token_item", { name: k.name, repo: k.repo, time: time(k.createdAt) })
      + t("token_scope", { allow: all ? t("token_scope_all") : k.allow.join(" "), text: t(k.text ? "token_text_on" : "token_text_off") })
      + (k.lastUsedAt ? t("token_used", { time: time(k.lastUsedAt) }) : t("token_unused"));
    if (k.legacy || all) {
      const w = document.createElement("small");
      w.className = "warn";
      w.textContent = t(k.legacy ? "token_legacy" : "token_all_repos");
      text.append(w);
    }
    const edit = document.createElement("button");
    edit.type = "button"; edit.textContent = t("token_scope_button"); edit.setAttribute("aria-label", t("token_scope_label", { name: k.name }));
    edit.onclick = () => {
      editing = k.id;
      $("token-edit-allow").value = k.allow.join(" ");
      $("token-edit-text").checked = k.text;
      show("token-edit", true);
      $("token-edit-allow").focus();
    };
    const b = document.createElement("button");
    b.type = "button"; b.textContent = t("delete"); b.setAttribute("aria-label", t("token_delete_label", { name: k.name }));
    b.onclick = async () => { b.disabled = true; await act("tokens", json("DELETE", { id: k.id }), "token-error"); show("token-new", false); loadTokens(); };
    li.append(text, edit, b);
    return li;
  }));
}
const MCP_PRESETS = ${embed(PRESETS)};
const MCP_NAME = ${SERVER_NAME};
let mcpServers = [];
let mcpEditing = null;
async function connectMcp(name, url, button, client) {
  fail("mcp-error", "");
  button.disabled = true;
  $("mcp-state").textContent = t("mcp_connecting");
  const r = await api("mcp/connect", json("POST", { name, url, ...client })).catch(() => null);
  const body = r ? await r.json().catch(() => ({})) : {};
  if (r && r.ok && body.authorizeUrl) { $("mcp-client-secret").value = ""; location.href = body.authorizeUrl; return; }
  $("mcp-state").textContent = "";
  button.disabled = false;
  if (body.code === "mcp_oauth_no_registration") {
    if (!client) { askClient({ name, url, label: name }); return; }
    if (client.clientFrom) chooseClient("");
  }
  fail("mcp-error", body.error || t("failed", { status: r ? r.status : 0 }));
}
let mcpClientUrl = null;
function checkClientName() {
  const name = $("mcp-client-name").value.trim();
  $("mcp-client-name").setCustomValidity(mcpServers.some((s) => s.name === name) ? t("mcp_name_taken", { name }) : MCP_NAME.test(name) ? "" : t("mcp_name_unfinished"));
}
$("mcp-client-name").oninput = checkClientName;
function chooseClient(from) {
  $("mcp-client-from").value = from;
  $("mcp-client").dataset.client = from ? "same" : "new";
  show("mcp-client-same", Boolean(from));
  show("mcp-client-new", !from);
  $("mcp-client-id").disabled = $("mcp-client-secret").disabled = Boolean(from);
}
$("mcp-client-from").onchange = () => chooseClient($("mcp-client-from").value);
const LOST_CLIENT = ["invalid_client", "unauthorized_client"];
const isGoogle = (url) => { try { const host = new URL(url).hostname; return host === "googleapis.com" || host.endsWith(".googleapis.com"); } catch { return false; } };
function askClient(p, suggested) {
  mcpClientUrl = p.url;
  closeMcp();
  $("mcp-client-name").value = suggested || p.name;
  $("mcp-client-name").disabled = !suggested;
  show("mcp-client-name-field", Boolean(suggested));
  checkClientName();
  $("mcp-client-title").textContent = t("mcp_connect_preset", { name: p.label });
  $("mcp-client").dataset.server = p.name;
  $("mcp-client").dataset.guide = isGoogle(p.url) ? "google" : "";
  show("mcp-google", isGoogle(p.url));
  show("mcp-google-same", isGoogle(p.url));
  const from = mcpServers.filter((s) => s.url === p.url && s.auth === "oauth" && (suggested || s.name !== p.name) && !LOST_CLIENT.includes(s.signIn.reason)).sort((a, b) => b.savedAt - a.savedAt);
  $("mcp-client-from").replaceChildren(...from.map((s) => new Option(t("mcp_client_same", { name: s.name }), s.name)), new Option(t("mcp_client_other"), ""));
  show("mcp-client-from-field", from.length > 0);
  const reconnects = !suggested && mcpServers.some((s) => s.name === p.name);
  chooseClient(from.length && !reconnects ? from[0].name : "");
  $("mcp-client-scope").textContent = p.scope ? t("mcp_client_scope", { scope: p.scope.split("/").pop() }) : "";
  show("mcp-client-scope", Boolean(p.scope));
  $("mcp-redirect").textContent = location.origin + "/action/oauth/callback";
  $("mcp-client-id").value = ""; $("mcp-client-secret").value = "";
  show("mcp-client", true);
  $("mcp-client").scrollIntoView({ block: "nearest" });
  $(suggested && suggested !== p.name ? "mcp-client-name" : from.length ? "mcp-client-from" : "mcp-client-id").focus();
}
const closeClient = () => { mcpClientUrl = null; $("mcp-client-secret").value = ""; show("mcp-client", false); };
$("mcp-client-cancel").onclick = closeClient;
$("mcp-redirect-copy").onclick = async () => {
  getSelection().selectAllChildren($("mcp-redirect"));
  const done = await navigator.clipboard.writeText($("mcp-redirect").textContent).then(() => true, () => false);
  $("mcp-state").textContent = done ? t("mcp_copied") : "";
};
$("mcp-client").onsubmit = async (e) => {
  e.preventDefault();
  if (!mcpClientUrl) return;
  await connectMcp($("mcp-client-name").value.trim(), mcpClientUrl, $("mcp-client-connect"), $("mcp-client-from").value ? { clientFrom: $("mcp-client-from").value } : { clientId: $("mcp-client-id").value, clientSecret: $("mcp-client-secret").value });
};
async function deleteMcp(name, button) {
  button.disabled = true;
  fail("mcp-error", "");
  $("mcp-state").textContent = "";
  const r = await api("mcp", json("DELETE", { name }));
  const body = await r.json().catch(() => ({}));
  if (!r.ok) fail("mcp-error", body.error || t("failed", { status: r.status }));
  if (body.revoked === false) fail("mcp-error", t("mcp_not_revoked", { name }));
  closeMcp();
  loadMcp();
}
const mcpAction = () => {
  const signIn = $("mcp-token").value === "";
  $("mcp-add").textContent = t(signIn ? "mcp_connect" : "mcp_add");
};
$("mcp-token").oninput = mcpAction;
mcpAction();
async function showConnected() {
  const name = new URLSearchParams(location.hash.slice(1)).get("mcp");
  await loadMcp();
  if (!name) return;
  history.replaceState(null, "", location.pathname);
  const li = [...$("mcp-list").children].find((x) => x.dataset.server === name);
  if (!li) return;
  $("mcp-state").textContent = t("mcp_connected", { name, allowed: li.dataset.allowed, total: li.dataset.total });
  $("mcp-section").scrollIntoView();
}
async function loadMcp() {
  const r = await api("mcp", { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) { fail("mcp-error", t("mcp_failed")); return; }
  const { servers, calls } = await r.json();
  $("mcp-section").dataset.count = String(servers.length);
  mcpServers = servers;
  checkClientName();
  show("mcp-list", servers.length > 0);
  $("mcp-list").replaceChildren(...servers.map((s) => {
    const li = document.createElement("li");
    li.dataset.server = s.name;
    li.dataset.runs = String(s.runs);
    const allowed = s.tools.filter((x) => x.allowed).length;
    li.dataset.allowed = String(allowed);
    li.dataset.total = String(s.tools.length);
    const title = document.createElement("strong");
    title.textContent = s.name;
    const url = document.createElement("div");
    url.className = "sub";
    url.textContent = s.url;
    const meta = document.createElement("div");
    meta.className = "sub";
    meta.textContent = t(s.auth === "oauth" ? "mcp_item_signed_in" : "mcp_item", { allowed, total: s.tools.length, time: time(s.savedAt) }) + (s.runs ? t("mcp_item_runs") : "");
    li.dataset.auth = s.auth;
    const ended = s.auth === "oauth" && s.signIn.state !== "ok";
    if (s.auth === "oauth") li.dataset.signIn = s.signIn.state;
    if (ended) { const w = document.createElement("div"); w.className = "error"; w.textContent = t("mcp_reconnect_needed"); meta.append(w); }
    const row = document.createElement("div");
    row.className = "row";
    const edit = document.createElement("button");
    edit.type = "button"; edit.dataset.action = "tools"; edit.textContent = t("mcp_tools"); edit.setAttribute("aria-label", t("mcp_tools_label", { name: s.name }));
    edit.onclick = () => editMcp(s);
    const del = document.createElement("button");
    del.type = "button"; del.dataset.action = "delete"; del.textContent = t("delete"); del.setAttribute("aria-label", t("mcp_delete_label", { name: s.name }));
    del.onclick = () => deleteMcp(s.name, del);
    if (s.auth === "oauth") {
      const again = document.createElement("button");
      again.type = "button"; again.dataset.action = "reconnect"; again.textContent = t("mcp_reconnect"); again.setAttribute("aria-label", t("mcp_reconnect_label", { name: s.name }));
      if (ended) again.className = "primary";
      again.onclick = () => connectMcp(s.name, s.url, again);
      row.append(...(ended ? [again, edit] : [edit, again]), del);
    } else row.append(edit, del);
    li.append(title, url, meta, row);
    return li;
  }));
  const added = (p) => servers.some((s) => s.name === p.name || s.url === p.url);
  const presets = MCP_PRESETS.filter((p) => p.paste || !added(p));
  show("mcp-presets", presets.length > 0);
  $("mcp-presets").replaceChildren(...presets.map((p) => {
    const another = added(p);
    const b = document.createElement("button");
    b.type = "button"; b.dataset.preset = p.name; b.textContent = t(another ? "mcp_connect_another" : "mcp_connect_preset", { name: p.label });
    b.onclick = () => p.paste ? askClient(p, another ? p.name + "-" : p.name) : connectMcp(p.name, p.url, b);
    return b;
  }));
  $("mcp-calls-list").replaceChildren(...(calls.length ? calls : [null]).map((k) => {
    const li = document.createElement("li");
    const text = document.createElement("span");
    if (k) li.dataset.outcome = k.outcome;
    text.textContent = k ? t("mcp_call", { time: time(k.at), server: k.server, tool: k.tool, outcome: t("outcome_" + k.outcome) }) + (k.bytes ? t("mcp_call_size", { bytes: k.bytes }) : "") + (k.runs.length ? t("mcp_call_runs", { runs: k.runs.join(" ") }) : "") : t("mcp_call_none");
    li.append(text);
    return li;
  }));
}
function editMcp(s) {
  mcpEditing = s.name;
  $("mcp-tools-title").textContent = t("mcp_tools_label", { name: s.name });
  $("mcp-tools-list").replaceChildren(...s.tools.map((x) => {
    const li = document.createElement("li");
    const label = document.createElement("label");
    label.className = "check";
    const box = document.createElement("input");
    box.type = "checkbox"; box.value = x.name; box.checked = x.allowed;
    const name = document.createElement("span");
    name.textContent = x.name;
    label.append(box, name);
    if (!x.readOnly) { const w = document.createElement("small"); w.className = "warn"; w.textContent = t("mcp_writes"); label.append(w); }
    li.append(label);
    return li;
  }));
  $("mcp-runs").checked = s.runs;
  show("mcp-tools", true);
  $("mcp-tools").scrollIntoView({ block: "nearest" });
}
const closeMcp = () => { mcpEditing = null; show("mcp-tools", false); };
$("mcp-tools-cancel").onclick = closeMcp;
$("mcp-tools").onsubmit = async (e) => {
  e.preventDefault();
  if (!mcpEditing) return;
  const tools = [...$("mcp-tools-list").querySelectorAll("input:checked")].map((x) => x.value);
  if (await act("mcp", json("PATCH", { name: mcpEditing, tools, runs: $("mcp-runs").checked }), "mcp-error")) { closeMcp(); loadMcp(); }
};
$("mcp-form").onsubmit = async (e) => {
  e.preventDefault();
  const token = $("mcp-token").value;
  if (!token) { connectMcp($("mcp-name").value, $("mcp-url").value, $("mcp-add")); return; }
  $("mcp-token").value = "";
  mcpAction();
  $("mcp-add").disabled = true;
  $("mcp-state").textContent = t("mcp_adding");
  if (await act("mcp", json("PUT", { name: $("mcp-name").value, url: $("mcp-url").value, token }), "mcp-error")) { $("mcp-name").value = ""; $("mcp-url").value = ""; closeMcp(); await loadMcp(); }
  $("mcp-state").textContent = "";
  $("mcp-add").disabled = false;
};
$("mcp-calls").ontoggle = () => { if ($("mcp-calls").open) loadMcp(); };
let editing = null;
$("token-edit-cancel").onclick = () => { editing = null; show("token-edit", false); };
$("token-edit").onsubmit = async (e) => {
  e.preventDefault();
  if (!editing) return;
  fail("token-error", "");
  if (await act("tokens", json("PATCH", { id: editing, allow: $("token-edit-allow").value, text: $("token-edit-text").checked }), "token-error")) {
    editing = null;
    show("token-edit", false);
    loadTokens();
  }
};
$("token-form").onsubmit = async (e) => {
  e.preventDefault();
  fail("token-error", "");
  const r = await api("tokens", json("POST", { name: $("token-name").value, repo: $("token-repo").value, allow: $("token-allow").value, text: $("token-text").checked }));
  const body = await r.json().catch(() => ({}));
  if (!r.ok) { fail("token-error", body.error || t("token_failed", { status: r.status })); return; }
  $("token-value").textContent = body.value;
  show("token-new", true);
  $("token-name").value = ""; $("token-repo").value = ""; $("token-allow").value = ""; $("token-text").checked = false;
  loadTokens();
};
async function loadModel() {
  const r = await api("model", { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) { fail("model-error", t("model_failed")); return; }
  const m = await r.json();
  $("model-choices").replaceChildren(...m.choices.map((x) => new Option(x, x)));
  $("model").value = m.model || "";
  $("model").placeholder = m.fallback;
  $("model-section").dataset.model = m.model || m.fallback;
  $("model-state").textContent = m.model ? t("model_now", { model: m.model }) : t("model_fallback", { model: m.fallback });
}
$("model-form").onsubmit = async (e) => {
  e.preventDefault();
  if (await act("model", json("PUT", { model: $("model").value }), "model-error")) loadModel();
};
const LIMIT_KEYS = ${embed(LIMIT_KEYS)};
let S = null;
const money = (v) => v.toFixed(2);
const monthCost = (hours) => S.rates.reduce((a, r) => a + Math.max(0, hours * r.perHour - r.free), 0);
const hourCost = () => S.rates.reduce((a, r) => a + r.perHour, 0);
function settingsHints() {
  for (const k of LIMIT_KEYS) {
    const r = S.range[k];
    const v = Number($("lim-" + k).value);
    let text = t("lim_range", { min: r.min, max: r.max, file: S.file[k] });
    if (S.saved.includes(k)) text += t("dot") + t("lim_saved");
    const ok = $("lim-" + k).value !== "" && v >= r.min && v <= r.max;
    if (k === "monthlyHours" && ok) text += t("join") + t("cost_month", { hours: v, cost: money(monthCost(v)) });
    if (k === "sessionHours" && ok) text += t("join") + t("cost_session", { hours: v, cost: money(v * hourCost()) });
    $("lim-" + k + "-hint").textContent = text;
  }
}
async function loadSettings() {
  const r = await api("settings", { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) { fail("settings-error", t("settings_failed")); return; }
  S = await r.json();
  for (const k of LIMIT_KEYS) {
    const i = $("lim-" + k);
    i.value = String(S.values[k]); i.min = String(S.range[k].min); i.max = String(S.range[k].max);
    i.step = S.range[k].integer ? "1" : "any"; i.inputMode = S.range[k].integer ? "numeric" : "decimal";
    i.dataset.source = S.saved.includes(k) ? "screen" : "file";
    i.oninput = settingsHints;
  }
  $("settings-section").dataset.saved = S.saved.join(",");
  settingsHints();
  const cpu = S.spec.vcpu < 1 ? "1/" + Math.round(1 / S.spec.vcpu) : String(S.spec.vcpu);
  $("size").dataset.type = S.instanceType;
  $("size").textContent = t("size", { type: S.instanceType, cpu, memory: S.spec.memoryGiB, disk: S.spec.diskGB, cost: hourCost().toFixed(3) });
  show("settings-disabled", S.disabled);
}
async function saveSettings(init) {
  fail("settings-error", "");
  $("settings-state").textContent = "";
  const r = await api("settings", init);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) { fail("settings-error", body.error || t("failed", { status: r.status })); return; }
  $("settings-state").textContent = body.stops ? t("settings_stops", { reason: t("reason_" + body.stops) }) : t("settings_saved");
  await loadSettings();
  refresh();
}
$("settings-form").onsubmit = (e) => {
  e.preventDefault();
  const limits = {};
  for (const k of LIMIT_KEYS) { const v = $("lim-" + k).value.trim(); limits[k] = v === "" ? null : Number(v); }
  saveSettings(json("PUT", { limits }));
};
$("settings-reset").onclick = () => saveSettings({ method: "DELETE" });
let historyTimer;
let historyStates = false;
async function loadHistory() {
  clearTimeout(historyTimer);
  if (document.hidden) return;
  const q = new URLSearchParams({ q: $("history-q").value.trim(), repo: $("history-repo").value, state: $("history-state").value });
  const r = await api("history?" + q, { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) { fail("history-error", t("history_failed")); historyTimer = setTimeout(loadHistory, 60000); return; }
  fail("history-error", "");
  const h = await r.json();
  if (!historyStates) {
    historyStates = true;
    $("history-state").append(...STATES.map((v) => new Option(t("state_" + v), v)));
  }
  const chosen = $("history-repo").value;
  $("history-repo").replaceChildren(new Option(t("all_repos"), ""), ...h.repos.map((x) => new Option(x, x)));
  $("history-repo").value = chosen;
  $("history-section").dataset.count = String(h.sessions.length);
  $("history-count").textContent = h.total ? t("history_count", { shown: h.sessions.length, total: h.total }) : t("history_empty");
  $("history-list").replaceChildren(...h.sessions.map(sessionItem));
  if (h.total && !h.sessions.length) $("history-count").textContent = t("history_no_match");
  historyTimer = setTimeout(loadHistory, 60000);
}
function stateOf(x) {
  if (["preparing", "queued", "starting", "running"].includes(x.status)) return "running";
  if (x.status === "waiting") return "waiting";
  if (x.status === "failed" || (x.error && !x.pr)) return "failed";
  return x.pr ? x.pr.state : "idle";
}
function sessionItem(x) {
  const li = document.createElement("li");
  li.dataset.thread = x.threadId;
  const st = stateOf(x);
  li.dataset.state = st;
  const b = document.createElement("button");
  b.type = "button";
  b.className = "session";
  b.disabled = Boolean(x.gone);
  const title = document.createElement("strong");
  title.textContent = x.title || x.threadId;
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.textContent = t("state_" + st);
  const meta = document.createElement("small");
  meta.append(badge, [x.repo, x.branch, x.pr ? "PR #" + x.pr.number : null, t("history_updated", { time: time(x.updatedAt) })].filter(Boolean).join(t("dot")));
  b.append(title, meta);
  const notes = [x.gone ? t("history_gone") : null, x.error, x.worktreeRemoved ? t("history_removed") : null, x.pr && x.pr.state !== "open" && !x.gone ? t("history_ended") : null].filter(Boolean);
  for (const n of notes) { const p = document.createElement("small"); p.textContent = n; b.append(p); }
  b.onclick = () => openSession(x.threadId, b);
  li.append(b);
  if (/^\\/[^/\\\\]/.test(x.threadPath || "")) {
    const a = document.createElement("a");
    a.className = "read";
    a.href = x.threadPath;
    a.textContent = t("history_read");
    li.append(a);
  }
  return li;
}
async function openSession(id, b) {
  b.disabled = true;
  fail("history-error", "");
  const r = await api("history/open", json("POST", { threadId: id }));
  const body = await r.json().catch(() => ({}));
  b.disabled = false;
  if (!r.ok) { fail("history-error", body.error || t("session_failed", { status: r.status })); return; }
  if ((body.phase === "running" || body.unit) && body.path) { openT3(body.path); return; }
  goPath = body.path || "/";
  $("history-count").textContent = t("history_starting");
  refresh();
}
let historyInput;
$("history-q").oninput = () => { clearTimeout(historyInput); historyInput = setTimeout(loadHistory, 300); };
$("history-repo").onchange = loadHistory;
$("history-state").onchange = loadHistory;
$("history-form").onsubmit = (e) => { e.preventDefault(); loadHistory(); };
document.addEventListener("visibilitychange", () => { if (!document.hidden) { loadHistory(); loadMcp(); } });
window.addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });
loadHistory();
loadTokens();
showConnected();
loadModel();
loadSettings();
refresh();
</script>
</body>
</html>`;

const PAGES: Record<Lang, string> = { en: build("en"), ja: build("ja") };
export const page = (lang: Lang) => PAGES[lang];
