import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Step = { dom: string; api: string; path?: string; error?: string; lastError?: string | null };
export type Server = { name: string; url: string; savedAt: number; tools: { name: string; allowed: boolean; readOnly: boolean }[]; token?: string };
export type Panel = { key: { savedAt: number } | null; github: { owner: string; default: boolean }[]; rows: string[]; servers: Server[] };

const dir = process.env.FAKE_DIR!;
const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
const args = process.argv.slice(2);
if (args[0] === "--session") args.splice(0, 2);
appendFileSync(join(dir, "calls.log"), `${args.join(" ")}\n`);
const code = args[0] === "eval" ? await Bun.stdin.text() : "";

const failOn = process.env.FAKE_FAIL;
if (failOn && `${args.join(" ")}\n${code}`.includes(failOn)) {
  const n = Number(read("failed") || 0) + 1;
  writeFileSync(join(dir, "failed"), String(n));
  const at = (process.env.FAKE_FAIL_AT ?? "all").split(",");
  if (at.includes("all") || at.includes(String(n))) {
    appendFileSync(join(dir, "failures.log"), `${n}: ${args.join(" ")}\n`);
    process.exit(1);
  }
}

const panel: Panel = { key: null, github: [], rows: [], servers: [], ...JSON.parse(read("panel.json") || process.env.FAKE_PANEL || "{}") };
const savePanel = () => writeFileSync(join(dir, "panel.json"), JSON.stringify(panel));
const submitted = (form: string, values: Record<string, string>) => appendFileSync(join(dir, "submitted.log"), `${JSON.stringify({ form, ...values })}\n`);

const clicked = read("clicked") !== "";
const steps = JSON.parse(read("steps.json") || "[]") as Step[];
const seen = Number(read("seen") || 0);
const idle: Step = { dom: "stopped", api: "stopped", path: process.env.FAKE_PATH, error: process.env.FAKE_ERROR };
const world: Step = clicked && steps.length ? steps[Math.min(Math.max(seen - 1, 0), steps.length - 1)] : idle;

const composer = read("composer");
const sent = Number(read("sent") || 0);
const attempts = Number(read("attempts") || 0);
function submit() {
  writeFileSync(join(dir, "attempts"), String(attempts + 1));
  if (attempts < Number(process.env.FAKE_DROP_SEND ?? 0) || !composer.trim()) return;
  writeFileSync(join(dir, "composer"), "");
  writeFileSync(join(dir, "sent"), String(sent + 1));
}

const saves = process.env.FAKE_SAVE !== "ignored";
const forms: Record<string, (v: Record<string, string>) => void> = {
  "key-form": () => {
    panel.key = { savedAt: Date.now() };
  },
  "gh-form": (v) => {
    panel.github = [...panel.github.filter((g) => g.owner !== v["gh-owner"]), { owner: v["gh-owner"], default: !panel.github.length }];
  },
  "mcp-form": (v) => {
    const server: Server = { name: v["mcp-name"], url: v["mcp-url"], savedAt: Date.now(), tools: [{ name: "read", allowed: true, readOnly: true }] };
    if (process.env.FAKE_LEAK) server.token = v["mcp-token"];
    panel.servers = [...panel.servers.filter((s) => s.name !== server.name), server];
  },
};
const fields: Record<string, string> = {};
const field = (id: string) => ({
  get value() {
    return fields[id] ?? "";
  },
  set value(v: string) {
    fields[id] = v;
  },
  hidden: true,
  textContent: "",
  requestSubmit() {
    const own = Object.fromEntries(Object.entries(fields).filter(([k]) => k.startsWith(id.replace(/-form$/, ""))));
    submitted(id, own);
    if (saves) forms[id]?.(own);
    savePanel();
  },
});

function act(selector: string) {
  const m = /^(.*) button\[data-action=(\w+)\]$/.exec(selector);
  if (!m || !panel.rows.includes(m[1])) return false;
  if (!saves) return true;
  const owner = /data-owner="([^"]*)"/.exec(m[1])?.[1];
  if (m[2] === "delete") {
    panel.rows = panel.rows.filter((r) => r !== m[1]);
    if (owner !== undefined) panel.github = panel.github.filter((g) => g.owner !== owner);
  }
  if (m[2] === "default" && owner !== undefined) panel.github = panel.github.map((g) => ({ ...g, default: g.owner === owner }));
  savePanel();
  return true;
}

async function evaluate(code: string) {
  const looksAtPage = code.includes("location.pathname");
  if (clicked && steps.length && looksAtPage) writeFileSync(join(dir, "seen"), String(seen + 1));
  const now = clicked && steps.length && looksAtPage ? steps[Math.min(seen, steps.length - 1)] : world;
  const path = now.path ?? "/action";
  const main = path.startsWith("/action") ? { dataset: { phase: now.dom } } : null;
  if (code.includes("contenteditable") && attempts > 0 && process.env.FAKE_AFTER_SEND === "unreadable") process.exit(1);
  const terminal = process.env.FAKE_TERMINAL ? { focus: () => void (document.activeElement = terminal) } : null;
  const document = {
    activeElement: null as unknown,
    body: { innerText: process.env.FAKE_WORKED ?? "" },
    documentElement: { outerHTML: "<html></html>" },
    getElementById: field,
    querySelector: (q: string) => {
      if (q === "main") return main;
      if (q.includes("contenteditable")) return { innerText: `${composer}\n` };
      if (q.includes("t3-ghostty-input")) return terminal;
      if (panel.rows.includes(q)) return {};
      if (/ button\[data-action=\w+\]$/.test(q)) return { click: () => act(q) };
      return null;
    },
    querySelectorAll: (q: string) =>
      q === "button" ? [{ ariaLabel: "Submit message", disabled: !composer.trim() }] : q.includes("t3-ghostty-input") && terminal ? [terminal] : [],
  };
  const status = { phase: now.api, lastError: now.lastError ?? null, marks: { ready: 1 }, key: panel.key, github: panel.github };
  const failing = process.env.FAKE_TURN === "fails";
  const metrics = { turns: { active: 0, waiting: 0, completed: failing ? 0 : sent, failed: failing ? sent : 0 } };
  const body = (url: string) => (url.includes("/metrics") ? metrics : url.includes("/api/mcp") ? { servers: panel.servers, calls: [] } : status);
  const fetch = async (url: string) => ({ text: async () => JSON.stringify(body(url)) });
  return new Function("document", "location", "fetch", "code", "return eval(code)")(document, { pathname: path }, fetch, code);
}

switch (args[0]) {
  case "get":
    console.log(args[1] === "url" ? (/^[a-z]+:/.test(world.path ?? "") ? world.path : `${process.env.AC_URL}${world.path ?? "/action"}`) : (world.error ?? ""));
    break;
  case "click":
    writeFileSync(join(dir, "clicked"), args[1]);
    if (args[1] === "#key-delete" && saves) {
      panel.key = null;
      savePanel();
    } else act(args[1]);
    break;
  case "find":
    if (args[2] === "textbox" && args[3] === "fill") writeFileSync(join(dir, "composer"), args[4]);
    else if (args.includes("Submit message")) submit();
    else if (!args.includes("Claude Haiku") && !args.includes("New thread")) process.exit(1);
    break;
  case "press":
    if (args[1] === "Enter") submit();
    break;
  case "eval":
    console.log(JSON.stringify(await evaluate(code)));
    break;
}
