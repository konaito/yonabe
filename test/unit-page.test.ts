// 止まった台の画面（lib/unit-page.ts、client/unit.js）と、/action から t3 を開く操作を、偽の DOM で動かす。
// 本物のブラウザでは scripts/routing-check.sh が見る
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { page } from "../lib/page";
import { missingPage, unitPage, WATCH_EVERY_MS, WATCH_LIMIT_MS, type UnitPhase } from "../lib/unit-page";

const ENV = [8, 4, 4, 4, 12].map((n) => "a".repeat(n)).join("-");
type Reply = { status: number; body: unknown };

class El {
  [key: string]: any;
  dataset: Record<string, string> = {};
  textContent = "";
  value = "";
  disabled = false;
  children: El[] = [];
  listeners: Record<string, () => Promise<void> | void> = {};
  constructor(public hidden = false) {}
  addEventListener(type: string, f: () => Promise<void> | void) {
    this.listeners[type] = f;
  }
  append(...nodes: El[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: El[]) {
    this.children = nodes;
  }
  setAttribute() {}
}

afterEach(() => setSystemTime());

/** 1つのタブ。sessionStorage は読み込み直しても残る */
function tab(storage: Map<string, string> | null = new Map()) {
  let now = Date.UTC(2026, 11, 18);
  setSystemTime(now);
  const reloads: number[] = [];
  const calls: string[] = [];
  let timers: (() => void)[] = [];
  let replies: { view: Reply; start: Reply } = { view: { status: 200, body: { phase: "starting" } }, start: { status: 200, body: { ok: true } } };
  let els = new Map<string, El>();
  let main = new El();
  const blocked = () => {
    throw new Error("blocked");
  };
  async function load(phase: UnitPhase) {
    const html = await unitPage(ENV, phase, "en").text();
    els = new Map([...html.matchAll(/<[a-z0-9]+[^>]* id="([^"]+)"[^>]*>/g)].map((m) => [m[1], new El(/ hidden>/.test(m[0]))]));
    main = new El();
    main.dataset.unitPhase = phase;
    timers = [];
    const w = {
      document: { getElementById: (id: string) => els.get(id) ?? null, querySelector: () => main },
      location: { reload: () => void reloads.push(now) },
      sessionStorage: storage ? { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) } : { getItem: blocked, setItem: blocked, removeItem: blocked },
      setTimeout: (f: () => void) => void timers.push(f),
      fetch: async (path: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        const r = init?.method === "POST" ? replies.start : replies.view;
        return { ok: r.status < 400, status: r.status, json: async () => r.body };
      },
    };
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1];
    new Function("window", script)(w);
    await settle();
  }
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };
  return {
    load,
    reloads,
    calls,
    storage,
    phase: () => main.dataset.unitPhase,
    $: (id: string) => els.get(id)!,
    reply(r: Partial<typeof replies>) {
      replies = { ...replies, ...r };
    },
    async press(id: string) {
      await els.get(id)!.listeners.click();
      await settle();
    },
    /** 予約した見回りを1回動かす */
    async tick(ms = WATCH_EVERY_MS) {
      now += ms;
      setSystemTime(now);
      const due = timers;
      timers = [];
      for (const f of due) f();
      await settle();
    },
    waiting: () => timers.length,
  };
}

test("止まった台の画面は、開いただけでは台を起こさず、読みにも行かない。「起こす」を押すと起こして待ち、起きたら1回だけ読み込み直す", async () => {
  const t = tab();
  await t.load("stopped");
  expect([t.phase(), t.$("start").hidden, t.calls, t.waiting()]).toEqual(["stopped", false, [], 0]);
  await t.press("start");
  expect(t.calls).toEqual([`POST /action/api/environments/${ENV}/start`]);
  expect([t.phase(), t.$("start").hidden]).toEqual(["starting", true]);
  await t.tick();
  expect(t.reloads).toHaveLength(0);
  t.reply({ view: { status: 200, body: { phase: "running" } } });
  await t.tick();
  expect(t.reloads).toHaveLength(1);
  expect(t.waiting()).toBe(0);
});

test("読み込み直した後も同じ画面が出たら、2回目は読み込み直さずにボタンを出す。押した後は、また1回だけ読み込み直せる", async () => {
  const t = tab();
  t.reply({ view: { status: 200, body: { phase: "running" } } });
  await t.load("starting");
  expect(t.reloads).toHaveLength(1);
  await t.load("starting");
  expect(t.reloads).toHaveLength(1);
  expect([t.phase(), t.$("reload").hidden, t.waiting()]).toEqual(["waited", false, 0]);
  await t.load("starting");
  expect(t.reloads).toHaveLength(2);
  await t.load("starting");
  expect(t.reloads).toHaveLength(2);
});

test("読み込み直して t3 の画面に届いた後は、控えが残っていても、後で同じ台の起動中の画面に来たときに1回読み込み直す", async () => {
  const t = tab();
  t.reply({ view: { status: 200, body: { phase: "running" } } });
  await t.load("starting");
  expect(t.reloads).toHaveLength(1);
  await t.tick(30 * 60_000);
  await t.load("starting");
  expect(t.reloads).toHaveLength(2);
  await t.load("starting");
  expect([t.reloads.length, t.phase()]).toEqual([2, "waited"]);
});

test("sessionStorage を使えないタブでは、読み込み直さずにボタンを出す", async () => {
  const t = tab(null);
  t.reply({ view: { status: 200, body: { phase: "running" } } });
  await t.load("starting");
  expect([t.reloads, t.phase()]).toEqual([[], "waited"]);
});

test("上限で起こせないときは、理由を出して止まったまま待たない", async () => {
  const t = tab();
  await t.load("stopped");
  t.reply({ start: { status: 409, body: { error: "The limit of 2 running containers is reached. Stop one and try again", code: "container_limit" } } });
  await t.press("start");
  expect([t.phase(), t.$("error").textContent, t.$("start").hidden, t.waiting()]).toEqual(["stopped", "The limit of 2 running containers is reached. Stop one and try again", false, 0]);
});

test("待つのは20分まで。止めている途中なら止まり終えるまで待ち、止まったらボタンを出す。起動に失敗したら理由を出す", async () => {
  const t = tab();
  await t.load("starting");
  let ticks = 0;
  while (t.waiting() && ticks < 1000) {
    await t.tick();
    ticks++;
  }
  expect(ticks).toBe(Math.ceil(WATCH_LIMIT_MS / WATCH_EVERY_MS));
  expect([t.phase(), t.reloads]).toEqual(["waited", []]);

  const s = tab();
  s.reply({ view: { status: 200, body: { phase: "stopping" } } });
  await s.load("starting");
  expect([s.phase(), s.$("start").hidden, s.waiting()]).toEqual(["stopping", true, 1]);
  s.reply({ view: { status: 200, body: { phase: "stopped", error: "Could not start: x" } } });
  await s.tick();
  expect([s.phase(), s.$("start").hidden, s.$("error").textContent, s.waiting()]).toEqual(["stopped", false, "Could not start: x", 0]);
});

test("見つからない会話の画面は、スクリプトを持たず、履歴への道だけを出す", async () => {
  const res = missingPage("ja");
  const html = await res.text();
  expect(res.status).toBe(404);
  expect(html).toContain('data-unit-phase="missing"');
  expect(html).not.toContain("<script");
  expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
  expect(unitPage(ENV, "stopped", "en").headers.get("content-security-policy")).toMatch(/script-src 'nonce-[0-9a-f]{32}'/);
});

test("/action から t3 を開くときは、タブの控えと Cookie を消して入口（main）を開く", async () => {
  const markup = page("en");
  const els = new Map([...markup.matchAll(/<[a-z]+[^>]* id="([^"]+)"[^>]*>/g)].map((m) => [m[1], new El(/ hidden>/.test(m[0]))]));
  const storage = new Map([["action-env", ENV], ["action-env-reloaded", "1"], ["other", "x"]]);
  const cookies: string[] = [];
  const location = { origin: "https://action.example.com", protocol: "https:", pathname: "/action", hash: "", href: "https://action.example.com/action" };
  const env = {
    document: {
      documentElement: { lang: "en" },
      hidden: false,
      getElementById: (id: string) => els.get(id) ?? null,
      querySelector: () => new El(),
      createElement: () => new El(),
      addEventListener() {},
      set cookie(line: string) {
        cookies.push(line);
      },
    },
    window: { addEventListener() {} },
    location,
    navigator: { language: "en-US" },
    sessionStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) },
    fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    setTimeout: () => 0,
    clearTimeout() {},
    Option: El,
  };
  new Function(...Object.keys(env), markup.split("<script>\n")[1].split("</script>")[0])(...Object.values(env));
  let prevented = false;
  els.get("open")!.onclick({ preventDefault: () => (prevented = true) });
  expect(prevented).toBe(true);
  expect(location.href).toBe("/#no-project");
  expect([...storage.keys()]).toEqual(["other"]);
  expect(cookies).toEqual(["action-env=; Path=/; Max-Age=0; SameSite=Lax; Secure"]);
});
