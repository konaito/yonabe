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
const world: Step = clicked ? steps[Math.min(Math.max(seen - 1, 0), steps.length - 1)] : { dom: "stopped", api: "stopped" };

async function evaluate(code: string) {
  const looksAtPage = code.includes("location.pathname");
  if (clicked && looksAtPage) writeFileSync(join(dir, "seen"), String(seen + 1));
  const now = clicked && looksAtPage ? steps[Math.min(seen, steps.length - 1)] : world;
  const path = now.path ?? "/yonabe";
  const main = path.startsWith("/yonabe") ? { dataset: { phase: now.dom } } : null;
  const document = {
    querySelector: (q: string) => (q === "main" ? main : null),
    querySelectorAll: (q: string) => (q === "button" ? [{}] : []),
  };
  const status = { phase: now.api, lastError: now.lastError ?? null, marks: { ready: 1 } };
  const fetch = async () => ({ text: async () => JSON.stringify(status) });
  return new Function("document", "location", "fetch", `return (${code})`)(document, { pathname: path }, fetch);
}

switch (args[0]) {
  case "get":
    console.log(args[1] === "url" ? `${process.env.AC_URL}${world.path ?? "/yonabe"}` : (world.error ?? ""));
    break;
  case "click":
    writeFileSync(join(dir, "clicked"), args[1]);
    break;
  case "eval":
    console.log(JSON.stringify(await evaluate(await Bun.stdin.text())));
    break;
}
