// 写しの画面に足すスクリプト（client/transcript.js）と、/yonabe の履歴の「起こさずに読む」を、偽の DOM で動かす。
// 本物のブラウザでは scripts/transcript-read-check.sh が見る
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readText } from "../lib/messages";
import { page } from "../lib/page";

const ENV = [8, 4, 4, 4, 12].map((n) => "a".repeat(n)).join("-");
const EVERY = 3_000;
const LIMIT = 20 * 60_000;
const API = `/yonabe/api/environments/${ENV}`;
const text = readText("en");
const source = readFileSync(join(import.meta.dir, "../client/transcript.js"), "utf8");

class El {
  [key: string]: any;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: (El | string)[] = [];
  listeners: Record<string, () => Promise<void> | void> = {};
  own = "";
  value = "";
  constructor(public tag = "div") {}
  get textContent(): string {
    return this.own + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(v: string) {
    this.children = [];
    this.own = v;
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
    if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-(.)/g, (_, c) => c.toUpperCase())] = v;
  }
  append(...kids: (El | string)[]) {
    this.children.push(...kids);
  }
  prepend(...kids: (El | string)[]) {
    this.children.unshift(...kids);
  }
  addEventListener(type: string, f: () => Promise<void> | void) {
    this.listeners[type] = f;
  }
  all(): El[] {
    return this.children.flatMap((c) => (typeof c === "string" ? [] : [c, ...c.all()]));
  }
}

afterEach(() => setSystemTime());

type Reply = { status: number; body: unknown } | "offline";
function open(on: Record<string, unknown> = {}) {
  let now = Date.UTC(2026, 11, 22);
  setSystemTime(now);
  const document = { head: new El(), body: new El(), createElement: (tag: string) => new El(tag) };
  const calls: string[] = [];
  const went: string[] = [];
  let timers: (() => void)[] = [];
  const reply: { start: Reply; view: Reply } = { start: { status: 200, body: { ok: true } }, view: { status: 200, body: { phase: "starting" } } };
  const w = {
    document,
    location: { assign: (to: string) => void went.push(to) },
    setTimeout: (f: () => void) => void timers.push(f),
    fetch: async (path: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      const r = init?.method === "POST" ? reply.start : reply.view;
      if (r === "offline") throw new Error("offline");
      return { ok: r.status < 400, status: r.status, json: async () => r.body };
    },
  };
  new Function("w", "on", `${source}\nreadTranscript(w, on);`)(w, { env: ENV, path: `/${ENV}/t`, copiedAt: now, partial: false, halted: null, lang: "en", text, every: EVERY, limit: LIMIT, ...on });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const bar = document.body.children[0] as El;
  const button = bar.all().find((e) => e.tag === "button")!;
  return {
    bar,
    button,
    calls,
    went,
    reply,
    waiting: () => timers.length,
    async press() {
      await button.listeners.click();
      await settle();
    },
    async tick(ms = EVERY) {
      setSystemTime((now += ms));
      const due = timers;
      timers = [];
      for (const f of due) f();
      await settle();
    },
  };
}

test("開いただけでは、台を起こさず、要求も予約もしない", () => {
  const t = open();
  expect([t.calls, t.waiting(), t.bar.dataset.phase, t.button.disabled]).toEqual([[], 0, "stopped", undefined]);
});

test("「起こして続ける」は1回だけ起こし、起きたら同じ会話の普通の画面へ移って、もう読まない", async () => {
  const t = open();
  await t.press();
  expect([t.calls, t.bar.dataset.phase, t.button.disabled]).toEqual([[`POST ${API}/start`], "starting", true]);
  await t.tick();
  expect(t.went).toEqual([]);
  t.reply.view = { status: 200, body: { phase: "running" } };
  await t.tick();
  expect([t.went, t.waiting(), t.calls.filter((c) => c.startsWith("POST")).length]).toEqual([[`/${ENV}/t`], 0, 1]);
});

test("起こせないときは理由を出し、もう一度押せる", async () => {
  const cases: [Partial<ReturnType<typeof open>["reply"]>, string][] = [
    [{ start: { status: 409, body: { error: "over the monthly limit" } } }, "over the monthly limit"],
    [{ start: { status: 500, body: null } }, text.failed],
    [{ start: "offline" }, text.unreachable],
    [{ view: { status: 200, body: { phase: "stopped", error: "no disk" } } }, "no disk"],
  ];
  for (const [reply, reason] of cases) {
    const t = open();
    Object.assign(t.reply, reply);
    await t.press();
    await t.tick();
    expect([t.bar.dataset.phase, t.button.disabled, t.waiting()]).toEqual(["stopped", false, 0]);
    expect(t.bar.textContent).toContain(reason);
  }
});

test("起きないまま時間が過ぎたら、読むのをやめる", async () => {
  const t = open();
  t.reply.view = "offline";
  await t.press();
  for (let i = 0; i < 1000 && t.waiting(); i++) await t.tick();
  expect(t.waiting()).toBe(0);
  expect(t.calls.length).toBeLessThanOrEqual(LIMIT / EVERY + 2);
  expect(t.bar.textContent).toContain(text.waited);
});

test("写しの時刻と、何の途中で止まったかを出す", () => {
  expect(open().bar.textContent).toContain("Dec 22, 2026");
  expect(open({ partial: true }).bar.textContent).toContain(text.partial);
  for (const halted of ["question", "approval", "working"] as const) expect(open({ halted }).bar.textContent).toContain(text[`halted_${halted}`]);
  expect(open().bar.textContent).not.toContain("It stopped");
});

function historyRow(x: Record<string, unknown>): El {
  const markup = page("en");
  const els = new Map([...markup.matchAll(/<[a-z]+[^>]* id="([^"]+)"[^>]*>/g)].map((m) => [m[1], new El()]));
  const env = {
    document: { documentElement: { lang: "en" }, hidden: true, getElementById: (id: string) => els.get(id) ?? null, querySelector: () => new El(), createElement: (tag: string) => new El(tag), addEventListener() {} },
    window: { addEventListener() {} },
    location: { origin: "https://yonabe.example.com", protocol: "https:", pathname: "/yonabe", hash: "", href: "" },
    navigator: { language: "en-US" },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    setTimeout: () => 0,
    clearTimeout() {},
    Option: El,
  };
  const row = new Function(...Object.keys(env), `${markup.split("<script>\n")[1].split("</script>")[0]}\nreturn sessionItem;`)(...Object.values(env));
  return row({ threadId: "t", title: "x", status: "completed", updatedAt: 1, pr: null, ...x });
}

test("履歴の行から、起こさずに読む画面へ行ける。t3 から消えた会話も同じ。別のホストへの道は出さない", () => {
  const link = (x: Record<string, unknown>) => historyRow(x).all().find((e) => e.tag === "a")?.href;
  expect(link({ threadPath: `/threads/${ENV}/t` })).toBe(`/threads/${ENV}/t`);
  expect(link({ threadPath: `/${ENV}/t`, gone: true })).toBe(`/${ENV}/t`);
  for (const threadPath of [null, undefined, "", "//evil.example.com/x", "/\\evil.example.com", "https://evil.example.com"]) expect([threadPath, link({ threadPath })]).toEqual([threadPath, undefined]);
});
