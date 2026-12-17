// 画面の「MCP のサーバ」の script を、偽の DOM と偽の API で動かす。本物のブラウザでは scripts/mcp-oauth-check.sh が見る
import { expect, test } from "bun:test";
import { page } from "../lib/page";

const GMAIL = "https://gmailmcp.googleapis.com/mcp/v1self";

class El {
  [key: string]: any;
  dataset: Record<string, string> = {};
  children: El[] = [];
  value = "";
  textContent = "";
  disabled = false;
  validationMessage = "";
  constructor(public hidden = false) {}
  append(...nodes: El[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: El[]) {
    this.children = nodes;
  }
  setCustomValidity(text: string) {
    this.validationMessage = text;
  }
  setAttribute() {}
  scrollIntoView() {}
  focus() {}
}

const server = (name: string, url: string) => ({ name, url, auth: "oauth", savedAt: 0, runs: false, tools: [], signIn: { state: "ok", reason: null } });
const settle = () => new Promise((r) => setTimeout(r, 0));

async function open(...servers: ReturnType<typeof server>[]) {
  const markup = page("en");
  const els = new Map([...markup.matchAll(/<[a-z]+[^>]* id="([^"]+)"[^>]*>/g)].map((m) => [m[1], new El(/ hidden>/.test(m[0]))]));
  const sent: Record<string, string>[] = [];
  let reply: { ok: boolean; status: number; body: unknown } = { ok: true, status: 200, body: { authorizeUrl: "https://accounts.example.com/authorize" } };
  const fetch = async (path: string, init?: RequestInit) => {
    if (path === "/yonabe/api/mcp") return { ok: true, status: 200, json: async () => ({ servers, calls: [] }) };
    if (path !== "/yonabe/api/mcp/connect") return { ok: false, status: 503, json: async () => ({}) };
    sent.push(JSON.parse(String(init?.body)));
    return { ok: reply.ok, status: reply.status, json: async () => reply.body };
  };
  const listeners: Record<string, () => void> = {};
  const main = new El();
  const env = {
    document: {
      documentElement: { lang: "en" },
      hidden: false,
      getElementById: (id: string) => els.get(id) ?? null,
      querySelector: () => main,
      createElement: () => new El(),
      addEventListener: (name: string, f: () => void) => (listeners[name] = f),
    },
    window: { addEventListener() {} },
    location: { origin: "https://yonabe.example.com", pathname: "/yonabe", hash: "", href: "https://yonabe.example.com/yonabe" },
    navigator: { language: "en-US" },
    fetch,
    setTimeout: () => 0,
    clearTimeout() {},
  };
  new Function(...Object.keys(env), markup.split("<script>\n")[1].split("</script>")[0])(...Object.values(env));
  await settle();
  const $ = (id: string) => els.get(id)!;
  return {
    $,
    sent,
    servers,
    location: env.location,
    buttons: () => ($("mcp-presets").hidden ? [] : $("mcp-presets").children.map((b) => b.dataset.preset)),
    press: (preset: string) => $("mcp-presets").children.find((b) => b.dataset.preset === preset)!.onclick(),
    type(id: string, value: string) {
      $(id).value = value;
      $(id).oninput?.();
    },
    /** ブラウザは、disabled でない欄に断る理由があると、onsubmit を呼ばない */
    async connect() {
      const name = $("mcp-client-name");
      if (!name.disabled && name.validationMessage) return "blocked";
      await $("mcp-client").onsubmit({ preventDefault() {} });
      return "sent";
    },
    async comeBack() {
      listeners.visibilitychange();
      await settle();
    },
    refuseRegistration: () => (reply = { ok: false, status: 400, body: { code: "mcp_oauth_no_registration", error: "x" } }),
    accept: () => (reply = { ok: true, status: 200, body: { authorizeUrl: "https://accounts.example.com/authorize" } }),
  };
}

test("Gmail をつないだ後も、Gmail のボタンが出る。つないだ Notion のボタンは消える", async () => {
  expect((await open()).buttons()).toEqual(["notion", "gmail"]);
  expect((await open(server("gmail", GMAIL))).buttons()).toEqual(["notion", "gmail"]);
  expect((await open(server("gmail-work", GMAIL), server("notion", "https://mcp.notion.com/mcp"))).buttons()).toEqual(["gmail"]);
});

test("1つ目の Gmail は、名前を打たずに gmail でつなげる", async () => {
  const p = await open();
  p.press("gmail");
  expect([p.$("mcp-client").hidden, p.$("mcp-client-name-field").hidden, p.$("mcp-client-name").value]).toEqual([false, false, "gmail"]);
  p.type("mcp-client-id", "id-1");
  p.type("mcp-client-secret", "secret-1");
  expect(await p.connect()).toBe("sent");
  expect(p.sent).toEqual([{ name: "gmail", url: GMAIL, clientId: "id-1", clientSecret: "secret-1" }]);
});

test("2つ目の Gmail は、名前の続きを打つまで送らず、いまある名前でも送らない", async () => {
  const work = await open(server("gmail-work", GMAIL));
  work.press("gmail");
  expect(work.$("mcp-client-name").value).toBe("gmail-");
  const p = await open(server("gmail", GMAIL));
  p.press("gmail");
  expect(p.$("mcp-client-name").value).toBe("gmail-");
  expect(await p.connect()).toBe("blocked");
  for (const name of ["gmail", " gmail ", "", "Gmail-Work", "gmail work", "x".repeat(33)]) {
    p.type("mcp-client-name", name);
    expect([name, await p.connect()]).toEqual([name, "blocked"]);
  }
  expect(p.sent).toEqual([]);
  p.type("mcp-client-name", "gmail-work");
  expect(await p.connect()).toBe("sent");
  expect(p.sent.map((s) => [s.name, s.url])).toEqual([["gmail-work", GMAIL]]);
  expect(p.location.href).toBe("https://accounts.example.com/authorize");
});

test("Google の画面から戻って一覧を読み直しても、打った名前は残り、増えた名前は断る", async () => {
  const p = await open(server("gmail", GMAIL));
  p.press("gmail");
  p.type("mcp-client-name", "gmail-work");
  await p.comeBack();
  expect(p.$("mcp-client-name").value).toBe("gmail-work");
  p.servers.push(server("gmail-work", GMAIL));
  await p.comeBack();
  expect([p.$("mcp-client-name").value, await p.connect()]).toEqual(["gmail-work", "blocked"]);
});

test("名前が決まっているつなぎ直しでは、名前を聞かず、同じ名前で送る", async () => {
  const p = await open(server("gmail", GMAIL));
  p.press("gmail");
  p.refuseRegistration();
  p.$("mcp-list").children[0].children.at(-1)!.children.find((b) => b.dataset.action === "reconnect")!.onclick();
  await settle();
  expect([p.$("mcp-client").hidden, p.$("mcp-client-name-field").hidden]).toEqual([false, true]);
  p.accept();
  expect(await p.connect()).toBe("sent");
  expect(p.sent.map((s) => s.name)).toEqual(["gmail", "gmail"]);
});
