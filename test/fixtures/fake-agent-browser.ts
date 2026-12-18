import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Step = { dom: string; api: string; path?: string; error?: string; lastError?: string | null };

const dir = process.env.FAKE_DIR!;
const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
const args = process.argv.slice(2);
if (args[0] === "--session") args.splice(0, 2);
appendFileSync(join(dir, "calls.log"), `${args.join(" ")}\n`);

const clicked = read("clicked") !== "";
const steps = JSON.parse(read("steps.json")) as Step[];
const seen = Number(read("seen") || 0);
const world: Step = clicked ? steps[Math.min(Math.max(seen - 1, 0), steps.length - 1)] : { dom: "stopped", api: "stopped", path: process.env.FAKE_PATH };

const composer = read("composer");
const sent = Number(read("sent") || 0);
const attempts = Number(read("attempts") || 0);
function submit() {
  writeFileSync(join(dir, "attempts"), String(attempts + 1));
  if (attempts < Number(process.env.FAKE_DROP_SEND ?? 0) || !composer.trim()) return;
  writeFileSync(join(dir, "composer"), "");
  writeFileSync(join(dir, "sent"), String(sent + 1));
}

async function evaluate(code: string) {
  const looksAtPage = code.includes("location.pathname");
  if (clicked && looksAtPage) writeFileSync(join(dir, "seen"), String(seen + 1));
  const now = clicked && looksAtPage ? steps[Math.min(seen, steps.length - 1)] : world;
  const path = now.path ?? "/yonabe";
  const main = path.startsWith("/yonabe") ? { dataset: { phase: now.dom } } : null;
  if (code.includes("contenteditable") && attempts > 0 && process.env.FAKE_AFTER_SEND === "unreadable") process.exit(1);
  const terminal = process.env.FAKE_TERMINAL ? { focus: () => void (document.activeElement = terminal) } : null;
  const document = {
    activeElement: null as unknown,
    body: { innerText: "" },
    querySelector: (q: string) =>
      q === "main" ? main : q.includes("contenteditable") ? { innerText: `${composer}\n` } : q.includes("t3-ghostty-input") ? terminal : null,
    querySelectorAll: (q: string) =>
      q === "button" ? [{ ariaLabel: "Submit message", disabled: !composer.trim() }] : q.includes("t3-ghostty-input") && terminal ? [terminal] : [],
  };
  const status = { phase: now.api, lastError: now.lastError ?? null, marks: { ready: 1 } };
  const failing = process.env.FAKE_TURN === "fails";
  const metrics = { turns: { active: 0, waiting: 0, completed: failing ? 0 : sent, failed: failing ? sent : 0 } };
  const fetch = async (url: string) => ({ text: async () => JSON.stringify(url.includes("/metrics") ? metrics : status) });
  return new Function("document", "location", "fetch", `return (${code})`)(document, { pathname: path }, fetch);
}

switch (args[0]) {
  case "get":
    console.log(args[1] === "url" ? `${process.env.AC_URL}${world.path ?? "/yonabe"}` : (world.error ?? ""));
    break;
  case "click":
    writeFileSync(join(dir, "clicked"), args[1]);
    break;
  case "find":
    if (args[2] === "textbox" && args[3] === "fill") writeFileSync(join(dir, "composer"), args[4]);
    else if (args.includes("Submit message")) submit();
    else if (!args.includes("Claude Haiku")) process.exit(1);
    break;
  case "press":
    if (args[1] === "Enter") submit();
    break;
  case "eval":
    console.log(JSON.stringify(await evaluate(await Bun.stdin.text())));
    break;
}
