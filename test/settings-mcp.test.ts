// 設定のチャットの MCP（lib/settings-mcp.ts、lib/settings-chat.ts）。要求を出したコンテナが設定の台のときだけ答えることと、道具の中身を見る
import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { egressFrom, egressProps } from "../lib/egress";
import { fileLimits, LIMIT_RANGE, type Overrides } from "../lib/limits";
import { parseName } from "../lib/mcp-servers";
import { CALLS_PER_MINUTE, isSettingsMcp, NOT_THE_SETTINGS_CHAT, READ_TOOLS, SETTINGS_MCP_NAME, SETTINGS_MCP_PATH, SETTINGS_UNIT, SettingsDesk, settingsManagedMcp, settingsPayload, type SettingsSource } from "../lib/settings-chat";
import { Changes, PROPOSE_TOOLS, type Proposal } from "../lib/settings-change";
import { settingsMcp, type SettingsBackend } from "../lib/settings-mcp";
import { root } from "./files";

const URL_ = `https://mcp-gateway.internal${SETTINGS_MCP_PATH}`;
const file = fileLimits({});
const source: SettingsSource = {
  limits: async () => ({ values: { ...file, idleMinutes: 20 }, file, saved: ["idleMinutes"], range: LIMIT_RANGE, disabled: false }),
  containers: 2,
  model: async () => null,
  servers: async () => [
    { name: "notes", url: "https://mcp.example.com/mcp", savedAt: 1, runs: false, tools: [{ name: "search", readOnly: true, allowed: true }], auth: "token" as const },
    { name: "keyed", url: "https://mcp.example.com/mcp?api_key=in-the-query", savedAt: 2, runs: false, tools: [], auth: "token" as const },
  ],
  credentials: async () => ({ claude: { kind: "api-key", savedAt: 5 }, github: [{ owner: null, kind: "classic", savedAt: 6, isDefault: true }] }),
  status: async () => ({ session: null, usage: { month: "2026-12", usedMs: 0, limitMs: 1 }, limits: { idleMs: 1, apiIdleMs: 1, maxSessionMs: 1 }, runs: { running: 0, queued: 0, limit: 2, queueLimit: 20 }, runContainers: 0, claudeHold: null }) as never,
};
function changes() {
  const kept = { list: [] as Proposal[], overrides: { idleMinutes: 20 } as Overrides, set: [] as Overrides[] };
  const c = new Changes(
    { get: async () => kept.list, put: async (l) => void (kept.list = l) },
    {
      limits: async () => ({ values: { ...file, ...kept.overrides }, file, overrides: kept.overrides }),
      model: async () => null,
      server: async (name) => (await source.servers()).find((s) => s.name === name) ?? null,
      setLimits: async (o) => (kept.set.push(o), (kept.overrides = o), { ok: true }),
      setModel: async () => ({ ok: true }),
      updateMcp: async () => ({ ok: true }),
    },
    async () => {},
  );
  return { c, kept };
}
function backend(c = changes().c) {
  const calls: string[] = [];
  const desk = new SettingsDesk(source, c);
  const b: SettingsBackend = { settingsTool: async (from, tool, args) => (calls.push(`${from.container}:${tool}`), desk.call(from, tool, args)) };
  return { b, calls };
}
const from = (container: string | undefined) => egressFrom(egressProps(container))!;
async function ask(container: string | undefined, method: string, params: object = {}, b = backend().b) {
  const req = new Request(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  const res = await settingsMcp(req, from(container), b);
  const text = await res.text();
  const line = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? "{}");
  return { status: res.status, body: JSON.parse(line) as { id?: number; result?: any; error?: { code: number; message: string } } };
}
const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } };

test("設定の台からは、initialize と道具の一覧に答える。読む道具と、案を作る道具だけがある", async () => {
  const init = await ask(SETTINGS_UNIT, "initialize", INIT);
  expect(init.status).toBe(200);
  expect(init.body.result.serverInfo.name).toBe(SETTINGS_MCP_NAME);
  const list = await ask(SETTINGS_UNIT, "tools/list");
  const tools = list.body.result.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
  expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...PROPOSE_TOOLS].sort());
  expect(tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name).sort()).toEqual([...READ_TOOLS].sort());
  expect(tools.filter((t) => /set_|update_|delete_|remove_|approve|token|secret|key/.test(t.name))).toEqual([]);
});

test("設定の台でないコンテナと、id を読めない要求は、道具の一覧も返さずに断る。台帳も呼ばない", async () => {
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const c of ["main", "run-abc123", "chat-abc123", "settings2", "Settings", undefined]) {
      const { b, calls } = backend();
      for (const [method, params] of [["initialize", INIT], ["tools/list", {}], ["tools/call", { name: "get_settings", arguments: {} }]] as const) {
        const r = await ask(c, method, params, b);
        expect([c, method, r.status, r.body.id, r.body.error?.message, r.body.result]).toEqual([c, method, 200, 7, NOT_THE_SETTINGS_CHAT, undefined]);
      }
      expect([c, calls]).toEqual([c, []]);
    }
  } finally {
    warned.mockRestore();
  }
});

test("断るときも、401 と 403 は返さない。通知には 202、POST でなければ 405", async () => {
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const note = await settingsMcp(new Request(URL_, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }), from("main"), backend().b);
    expect(note.status).toBe(202);
    expect((await settingsMcp(new Request(URL_, { method: "GET" }), from("main"), backend().b)).status).toBe(405);
    const broken = await settingsMcp(new Request(URL_, { method: "POST", body: "{" }), from("main"), backend().b);
    expect(broken.status).toBe(202);
  } finally {
    warned.mockRestore();
  }
});

test("台帳の側でも、要求を出したコンテナを確かめ直す", async () => {
  const desk = new SettingsDesk(source, changes().c);
  for (const c of ["main", "run-abc123", undefined]) expect(await desk.call(from(c), "get_settings", {})).toEqual({ ok: false, error: NOT_THE_SETTINGS_CHAT });
  expect((await desk.call(from(SETTINGS_UNIT), "get_settings", {})).ok).toBe(true);
  expect(await desk.call(from(SETTINGS_UNIT), "set_limits", {})).toMatchObject({ ok: false });
});

test("get_settings は、いまの値、設定ファイルの値、画面で変えたか、画面の範囲、台数、既定のモデルを返す", async () => {
  const r = await ask(SETTINGS_UNIT, "tools/call", { name: "get_settings", arguments: {} });
  const v = r.body.result.structuredContent;
  expect(v.limits.idleMinutes).toEqual({ value: 20, configFile: file.idleMinutes, setOnPage: true, min: LIMIT_RANGE.idleMinutes.min, max: LIMIT_RANGE.idleMinutes.max, chatCanRaiseTo: file.idleMinutes * 2 });
  expect(v.limits.monthlyHours).toMatchObject({ value: file.monthlyHours, setOnPage: false });
  expect(Object.keys(v.limits).sort()).toEqual(Object.keys(LIMIT_RANGE).sort());
  expect(v.containers.max).toBe(2);
  expect(v.defaultModel).toMatchObject({ chosenOnPage: false });
  expect(v.defaultModel.choices).toContain(v.defaultModel.model);
});

test("list_mcp_servers と get_credentials は、値を返さない", async () => {
  const servers = (await ask(SETTINGS_UNIT, "tools/call", { name: "list_mcp_servers", arguments: {} })).body.result.structuredContent;
  expect(servers.servers[0]).toEqual(await source.servers().then((s) => s[0]));
  expect(servers.servers[1].url).toBe("https://mcp.example.com/mcp?…");
  expect(JSON.stringify(servers)).not.toContain("in-the-query");
  const creds = (await ask(SETTINGS_UNIT, "tools/call", { name: "get_credentials", arguments: {} })).body.result.structuredContent;
  expect(creds.claude).toEqual({ kind: "api-key", savedAt: 5 });
  expect(creds.github).toEqual([{ owner: null, kind: "classic", savedAt: 6, isDefault: true }]);
  expect(creds.values).toBe("never returned");
});

test("案の道具は、案の id と承認の画面の道を返すだけで、設定を変えない。設定の台でなければ、案も作らない", async () => {
  const { c, kept } = changes();
  const { b } = backend(c);
  const made = (await ask(SETTINGS_UNIT, "tools/call", { name: "propose_limits", arguments: { idleMinutes: 25 } }, b)).body.result;
  expect(made.isError).toBeUndefined();
  const v = made.structuredContent;
  expect(v).toMatchObject({ state: "pending", approveAt: `/action/changes/${v.id}`, changes: [{ item: "limit", key: "idleMinutes", before: 20, after: 25 }] });
  expect(v.next).toContain("Only the user can approve");
  expect([kept.list.length, kept.set]).toEqual([1, []]);
  expect(JSON.stringify(made)).not.toContain(kept.list[0].nonce);
  const state = (await ask(SETTINGS_UNIT, "tools/call", { name: "get_change", arguments: { id: v.id } }, b)).body.result.structuredContent;
  expect(state).toMatchObject({ id: v.id, state: "pending" });
  expect([kept.list.length, kept.set]).toEqual([1, []]);

  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const container of ["main", "run-abc123", undefined]) {
      const r = await ask(container, "tools/call", { name: "propose_limits", arguments: { idleMinutes: 26 } }, b);
      expect([container, r.body.error?.message]).toEqual([container, NOT_THE_SETTINGS_CHAT]);
    }
  } finally {
    warned.mockRestore();
  }
  expect(kept.list.length).toBe(1);
});

test("案の道具が断るときは、道具のエラーとして英語の理由を返す。決めていない引数は、入口の検査で止まる", async () => {
  const { c, kept } = changes();
  const { b, calls } = backend(c);
  const high = (await ask(SETTINGS_UNIT, "tools/call", { name: "propose_limits", arguments: { idleMinutes: 31 } }, b)).body.result;
  expect(high.isError).toBe(true);
  expect(JSON.parse(high.content[0].text).error).toBe("action app: The settings chat can raise idleMinutes to 30 at most, twice the value in the config file. To go higher, enter it on the action page.");
  const secret = "ghp_" + "a".repeat(36);
  const before = calls.length;
  const extra = await ask(SETTINGS_UNIT, "tools/call", { name: "propose_limits", arguments: { idleMinutes: 25, token: secret } }, b);
  expect(JSON.stringify(extra.body)).not.toContain(secret);
  expect(extra.body.result?.isError ?? Boolean(extra.body.error)).toBe(true);
  expect(calls.length).toBe(before);
  const model = await ask(SETTINGS_UNIT, "tools/call", { name: "propose_default_model", arguments: { model: secret } }, b);
  expect(JSON.stringify(model.body)).not.toContain(secret);
  const missing = (await ask(SETTINGS_UNIT, "tools/call", { name: "get_change", arguments: { id: "chg_" + "0".repeat(24) } }, b)).body.result;
  expect(JSON.parse(missing.content[0].text).error).toBe("action app: There is no such settings change.");
  expect([kept.list, kept.set]).toEqual([[], []]);
});

test("道具の呼び出しは、1分あたりの回数で止める", async () => {
  const desk = new SettingsDesk(source, changes().c);
  for (let i = 0; i < CALLS_PER_MINUTE; i++) expect((await desk.call(from(SETTINGS_UNIT), "get_credentials", {})).ok).toBe(true);
  const over = await desk.call(from(SETTINGS_UNIT), "get_credentials", {});
  expect(over).toMatchObject({ ok: false });
  expect((over as { error: string }).error).toContain("too many calls");
});

test("設定の MCP の名前は画面から登録できず、道は外部の MCP の中継の道と重ならない", () => {
  expect(parseName(SETTINGS_MCP_NAME)).toEqual({ error: { code: "mcp_server_name_invalid" } });
  expect(parseName("notes")).toBe("notes");
  expect(isSettingsMcp(new URL(URL_))).toBe(true);
  for (const u of [`https://mcp-gateway.internal/${SETTINGS_MCP_NAME}`, `https://mcp-gateway.internal${SETTINGS_MCP_PATH}/`, `https://api.github.com${SETTINGS_MCP_PATH}`, "https://mcp-gateway.internal/notes"]) expect([u, isSettingsMcp(new URL(u))]).toEqual([u, false]);
  expect(/^\/([a-z0-9-]{1,32})\/?$/.test(SETTINGS_MCP_PATH)).toBe(false);
  expect(readFileSync(join(root, "lib/mcp-gateway.ts"), "utf8")).toContain("/^\\/([a-z0-9-]{1,32})\\/?$/");
});

test("設定の台に置くのは設定の MCP だけ。GitHub のトークンの目印、外部の MCP、repo の環境変数は渡さない", () => {
  expect(settingsManagedMcp()).toEqual({ managedMcpServers: { [SETTINGS_MCP_NAME]: { type: "http", url: URL_ } } });
  expect(settingsPayload("github")).toEqual({ what: "github", github: { default: null, tokens: [] } });
  expect(settingsPayload("mcp")).toEqual({ what: "mcp", names: [], settings: true });
  expect(settingsPayload("env")).toEqual({ what: "env", repos: [], clear: true, strict: false });
});

test("コンテナの hook は、設定の MCP の名前で設定の台を見分ける。名前を変えるときは3か所をそろえる", () => {
  for (const f of ["container/agent-context.sh", "scripts/project-link-check.sh", "scripts/settings-chat-check.sh"]) expect([f, readFileSync(join(root, f), "utf8").includes(`"${SETTINGS_MCP_NAME}`) || readFileSync(join(root, f), "utf8").includes(`\\"${SETTINGS_MCP_NAME}`)]).toEqual([f, true]);
  expect(readFileSync(join(root, "container/agent-context.sh"), "utf8")).toContain(`grep -q '"${SETTINGS_MCP_NAME}"' /etc/claude-code/managed-settings.d/50-action-mcp.json`);
  expect(readFileSync(join(root, "lib/container.ts"), "utf8")).toContain("f=$d/50-action-mcp.json");
  expect(readFileSync(join(root, "container/project-hook.sh"), "utf8")).toContain(`mcp__${SETTINGS_MCP_NAME}__`);
  for (const f of ["scripts/settings-chat-check.sh", "scripts/project-link-check.sh"]) expect([f, readFileSync(join(root, f), "utf8").includes(`https://mcp-gateway.internal${SETTINGS_MCP_PATH}`)]).toEqual([f, true]);
});

test("入口は外向きの通信の中継だけ。routes には置かず、外部の MCP の中継より先に見る", () => {
  const mw = readFileSync(join(root, "middleware/00.egress.ts"), "utf8");
  expect(mw.indexOf("isSettingsMcp(url)")).toBeGreaterThan(mw.indexOf("if (!from) return next()"));
  expect(mw.indexOf("isSettingsMcp(url)")).toBeLessThan(mw.indexOf("return gateway("));
  const used = new Bun.Glob("{routes,pages}/**/*.ts").scanSync({ cwd: root });
  for (const f of used) expect([f, /settings-mcp|settingsTool\(/.test(readFileSync(join(root, f), "utf8"))]).toEqual([f, false]);
});
