// 設定のチャットの台（#8、docs/11）。台帳と台を別々の Durable Object として動かし、設定の台に渡すもの、設定の MCP が答える相手、run とつなぎが設定の台に行かないことを見る
import { beforeEach, expect, test } from "bun:test";
import { api, boxOf, clock, cutStarts, endTurn, github, MIN, node, pass, phaseOf, post, put, reset, run, stored, threadOf, until, type Thread } from "./cluster";
import { monthOf } from "../../lib/limits";

const { egressFrom, egressProps } = await import("../../lib/egress");
const { settingsMcp } = await import("../../lib/settings-mcp");
const { gateway } = await import("../../lib/mcp-gateway");
const { EXTERNAL_MCP_CLOSED, NOT_THE_SETTINGS_CHAT, SETTINGS_MCP_NAME, SETTINGS_MCP_PATH, SETTINGS_UNIT } = await import("../../lib/settings-chat");
type Backend = Parameters<typeof settingsMcp>[2];

type Answer = { ok: boolean; error?: { code: string; args?: Record<string, unknown> } };
const ledger = node("main") as unknown as Backend & {
  openSettingsChat(): Promise<Answer>;
  settingsChatView(): Promise<{ phase: string; environment: string | null; error: unknown }>;
  setMcp(s: { name: string; url: string; token: string; tools: { name: string; readOnly: boolean }[] }): Promise<{ ok: boolean }>;
  openRepo(name: string): Promise<Answer>;
  openSession(thread: string): Promise<{ ok: boolean; unit?: true }>;
  egressSecrets(from: { container: string | null }): Promise<{ github: unknown[]; claude: unknown }>;
  setLimits(input: Record<string, number>): Promise<{ ok: boolean }>;
  listMcp(): Promise<{ calls: unknown[]; servers: { name: string; runs: boolean; tools: { name: string; allowed: boolean }[] }[] }>;
  settings(): Promise<{ values: Record<string, number>; saved: string[] }>;
  defaultModel(): Promise<string | null>;
  settingsChangeForm(id: string): Promise<{ view: { state: string }; nonce: string } | null>;
  settingsChanges(): Promise<{ id: string; kind: string }[]>;
  decideSettingsChange(id: string, approve: boolean, nonce: unknown): Promise<{ state: string; error: unknown } | "refused" | null>;
};
/** 承認の画面のフォームと同じく、その案の nonce を付けて決める */
const decide = async (id: string, approve: boolean) => ledger.decideSettingsChange(id, approve, (await ledger.settingsChangeForm(id))?.nonce);
const UNIT = `container:${SETTINGS_UNIT}`;
const TOKEN = "upstream-" + "t".repeat(24);
const units = () => Object.keys(stored<Record<string, unknown>>("boxes") ?? {});
const box = () => boxOf(SETTINGS_UNIT);
const mcpOf = (id: string) => boxOf(id).given.get("mcp")?.ACTION_MCP;
const onlySettings = JSON.stringify({ managedMcpServers: { [SETTINGS_MCP_NAME]: { type: "http", url: `https://mcp-gateway.internal${SETTINGS_MCP_PATH}` } } });

async function opened() {
  expect(await ledger.openSettingsChat()).toEqual({ ok: true });
  await until("settings running", () => phaseOf(UNIT) === "running");
}
async function mainUp() {
  expect((await api.start()).ok).toBe(true);
  await until("main running", () => phaseOf("main") === "running");
}
async function ask(container: string | undefined, name: string, args: Record<string, unknown> = {}) {
  const req = new Request(`https://mcp-gateway.internal${SETTINGS_MCP_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = await settingsMcp(req, egressFrom(egressProps(container))!, ledger);
  const text = await res.text();
  const body = JSON.parse(text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? "{}")) as { result?: { structuredContent?: any; isError?: boolean }; error?: { message: string } };
  return { text, value: body.result?.structuredContent, refused: body.error?.message ?? null };
}
const registered = async () => expect((await ledger.setMcp({ name: "notes", url: "https://mcp.example.com/mcp/", token: TOKEN, tools: [{ name: "search", readOnly: true }] })).ok).toBe(true);

beforeEach(() => reset({ MAX_CONTAINERS: "3" }));

test("押すと設定の台だけが起きる。会話は起こさず、行き先はその台の environmentId になる", async () => {
  expect(await ledger.settingsChatView()).toMatchObject({ phase: "stopped", environment: null });
  await opened();
  expect(units()).toEqual([SETTINGS_UNIT]);
  expect(await ledger.settingsChatView()).toEqual({ phase: "running", environment: box().home.environment, error: null });
  expect([phaseOf("main"), boxOf("main").boots]).toEqual(["none", 0]);
  expect(box().log.filter((l) => l.startsWith("t3 thread"))).toEqual([]);
  expect(Object.keys(box().home.threads)).toEqual([]);
});

test("設定の台に置く MCP は設定の MCP だけ。外部の MCP を足しても、動いている設定の台には配らない", async () => {
  await registered();
  expect((await ledger.openRepo("octo/app")).ok).toBe(true);
  await until("repo unit running", () => units().some((id) => id.startsWith("chat-")) && phaseOf(`container:${units().find((id) => id.startsWith("chat-"))}`) === "running");
  const other = units().find((id) => id.startsWith("chat-"))!;
  await opened();
  expect(mcpOf(SETTINGS_UNIT)).toBe(onlySettings);
  expect(mcpOf(other)).toContain('"notes"');
  expect(mcpOf(other)).not.toContain(SETTINGS_MCP_NAME);

  const before = box().log.length;
  expect((await ledger.setMcp({ name: "wiki", url: "https://wiki.example.com/mcp/", token: TOKEN, tools: [{ name: "find", readOnly: true }] })).ok).toBe(true);
  expect(mcpOf(other)).toContain('"wiki"');
  expect(mcpOf(SETTINGS_UNIT)).toBe(onlySettings);
  expect(box().log.slice(before)).toEqual([]);
});

test("設定の台には、GitHub のトークンの目印、repo の環境変数、main の ~/.claude の写し、Codex と Antigravity の設定を渡さない", async () => {
  await mainUp();
  boxOf("main").home.providers = { codex: true, antigravity: false };
  boxOf("main").home.claude = { "skills/review/SKILL.md": "review" };
  await pass(MIN);
  await api.stop();
  await until("main stopped", () => phaseOf("main") === "stopped");
  expect(stored("claudeConfig")).toBeDefined();
  expect(stored("t3Providers")).toEqual({ codex: true, antigravity: false });
  expect(await api.setRepoEnv("octo/app", "API_KEY", "value-of-the-key")).toMatchObject({ ok: true });

  await opened();
  expect(box().log).not.toContain("state.mjs claude-apply");
  expect(box().home.claude).toEqual({});
  expect(box().log).not.toContain("repo-env.mjs put");
  expect(JSON.parse(box().given.get("github.mjs apply")!.AGENT_CLOUD_GITHUB)).toEqual({ default: null, tokens: [] });
  expect(box().home.t3Defaults?.at(-1) ?? "").not.toContain("codex");
  expect((await ledger.egressSecrets({ container: SETTINGS_UNIT })).github).toEqual([]);

  const before = box().log.length;
  expect(await api.setRepoEnv("octo/app", "OTHER", "another-value")).toMatchObject({ ok: true });
  expect(box().log.slice(before)).toEqual([]);
  expect([...box().given.values()].map((e) => JSON.stringify(e)).join("\n")).not.toContain("value");
});

test("設定の MCP は、設定の台からの要求にだけ答える。main、run の台、repo の台、id の読めない要求は断る", async () => {
  await mainUp();
  const r = await post();
  await until("run running", () => run(r.id).state === "running");
  await opened();
  expect((await ask(SETTINGS_UNIT, "get_settings")).value.limits.idleMinutes.value).toBe(15);
  for (const c of ["main", r.container, "chat-abc123", undefined]) expect([c, await ask(c, "get_settings")]).toEqual([c, { text: expect.any(String), value: undefined, refused: NOT_THE_SETTINGS_CHAT }]);
});

test("設定の台からは、外部の MCP の中継を使えない。上流へ送らず、呼び出しの記録も付けない。ほかの台は今までどおり通る", async () => {
  await registered();
  await mainUp();
  await opened();
  const sent: string[] = [];
  const upstream = (async (_url: string, init: RequestInit) => {
    const m = JSON.parse(String(init.body));
    sent.push(m.method);
    return Response.json({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "hello" }] } });
  }) as unknown as typeof fetch;
  const through = async (container: string | undefined, method: string) => {
    const req = new Request("https://mcp-gateway.internal/notes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: method === "tools/call" ? { name: "search", arguments: {} } : method === "initialize" ? { protocolVersion: "2025-11-25" } : {} }) });
    const waiting: Promise<unknown>[] = [];
    const res = await gateway(req, egressFrom(egressProps(container))!, ledger as never, (p) => void waiting.push(p), upstream);
    const body = (await res.json()) as { result?: unknown; error?: { message: string } };
    await Promise.all(waiting);
    return body.result ? "ok" : body.error!.message;
  };
  for (const m of ["initialize", "tools/list", "tools/call"]) expect([m, await through(SETTINGS_UNIT, m)]).toEqual([m, EXTERNAL_MCP_CLOSED]);
  expect(sent).toEqual([]);
  expect((await ledger.listMcp()).calls).toEqual([]);
  expect(await through("main", "tools/call")).toBe("ok");
  expect(sent).toEqual(["tools/call"]);
});

test("道具は、保存した鍵とトークンの値を返さない。画面で変えた値は、次の呼び出しで読める", async () => {
  await registered();
  await api.setKey({ kind: "api-key", value: "sk-ant-api03-" + "k".repeat(40) });
  await opened();
  expect((await ledger.setLimits({ idleMinutes: 20 })).ok).toBe(true);
  const all = [await ask(SETTINGS_UNIT, "get_settings"), await ask(SETTINGS_UNIT, "list_mcp_servers"), await ask(SETTINGS_UNIT, "get_credentials"), await ask(SETTINGS_UNIT, "get_status")];
  expect(all.map((a) => a.refused)).toEqual([null, null, null, null]);
  const text = all.map((a) => a.text).join("\n");
  for (const secret of [TOKEN, "ghp_fake", "k".repeat(40), "sk-ant-"]) expect([secret, text.includes(secret)]).toEqual([secret, false]);
  expect(all[0].value.limits.idleMinutes).toMatchObject({ value: 20, setOnPage: true });
  expect(all[1].value.servers.map((s: { name: string }) => s.name)).toEqual(["notes"]);
  expect(all[2].value).toMatchObject({ claude: { kind: "api-key" }, github: [{ owner: null, isDefault: true }] });
  expect(all[3].value).toMatchObject({ container: { phase: "stopped" }, usage: { usedMs: 0 }, defaultModel: "claude-opus-5-5" });
});

test("設定の台の会話が案を作っても、設定は変わらない。画面の決める口を通ると変わる。main と run の台からは案を作れない", async () => {
  await mainUp();
  await opened();
  const made = (await ask(SETTINGS_UNIT, "propose_limits", { idleMinutes: 20 })).value;
  expect(made).toMatchObject({ state: "pending", approveAt: `/action/changes/${made.id}` });
  expect((await ledger.settings()).values.idleMinutes).toBe(15);
  expect((await ledger.settingsChanges()).map((c) => c.id)).toEqual([made.id]);

  for (const c of ["main", "run-abc123", "chat-abc123", undefined]) expect([c, (await ask(c, "propose_limits", { idleMinutes: 21 })).refused]).toEqual([c, NOT_THE_SETTINGS_CHAT]);
  for (const c of ["main", undefined]) expect([c, (await ask(c, "get_change", { id: made.id })).refused]).toEqual([c, NOT_THE_SETTINGS_CHAT]);
  expect((await ledger.settingsChanges()).length).toBe(1);
  expect((await ledger.settings()).values.idleMinutes).toBe(15);

  const { nonce } = (await ledger.settingsChangeForm(made.id))!;
  for (const sent of [undefined, "", made.id, "0".repeat(32)]) expect([sent, await ledger.decideSettingsChange(made.id, true, sent)]).toEqual([sent, "refused"]);
  expect((await ledger.settings()).values.idleMinutes).toBe(15);
  const seen = [made, (await ask(SETTINGS_UNIT, "get_change", { id: made.id })).text, await ledger.settingsChanges()];
  expect(JSON.stringify(seen)).not.toContain(nonce);

  expect(await decide(made.id, true)).toMatchObject({ state: "applied", error: null });
  expect(await ledger.settings()).toMatchObject({ values: { idleMinutes: 20 }, saved: ["idleMinutes"] });
  expect((await ask(SETTINGS_UNIT, "get_change", { id: made.id })).value).toMatchObject({ state: "applied" });
  expect((await ask(SETTINGS_UNIT, "get_settings")).value.limits.idleMinutes).toMatchObject({ value: 20, setOnPage: true, chatCanRaiseTo: 30 });
  expect(await ledger.settingsChanges()).toEqual([]);
});

test("やめた案と、2倍を超える案では、設定は変わらない。2倍まで上げた後に頼み直しても、その上へは上げられない", async () => {
  await opened();
  const a = (await ask(SETTINGS_UNIT, "propose_limits", { monthlyHours: 80 })).value;
  expect(await decide(a.id, false)).toMatchObject({ state: "rejected" });
  expect((await ledger.settings()).values.monthlyHours).toBe(40);

  const high = await ask(SETTINGS_UNIT, "propose_limits", { monthlyHours: 81 });
  expect(high.text).toContain("can raise monthlyHours to 80 at most");
  const b = (await ask(SETTINGS_UNIT, "propose_limits", { monthlyHours: 80 })).value;
  expect(await decide(b.id, true)).toMatchObject({ state: "applied" });
  expect((await ledger.settings()).values.monthlyHours).toBe(80);
  expect((await ask(SETTINGS_UNIT, "propose_limits", { monthlyHours: 160 })).text).toContain("can raise monthlyHours to 80 at most");
  expect((await ledger.settings()).values.monthlyHours).toBe(80);
  expect(await ledger.settingsChanges()).toEqual([]);
});

test("既定のモデルと、外部の MCP の道具の許可も、案と承認で変える", async () => {
  await registered();
  await opened();
  const model = (await ask(SETTINGS_UNIT, "propose_default_model", { model: "claude-sonnet-5-5" })).value;
  expect(await ledger.defaultModel()).toBeNull();
  expect(await decide(model.id, true)).toMatchObject({ state: "applied" });
  expect(await ledger.defaultModel()).toBe("claude-sonnet-5-5");

  const tools = (await ask(SETTINGS_UNIT, "propose_mcp_tools", { server: "notes", disallow: ["search"], runs: true })).value;
  expect(tools.changes).toEqual([
    { item: "tool", key: "search", before: true, after: false },
    { item: "runs", key: "notes", before: false, after: true },
  ]);
  expect((await ledger.listMcp()).servers[0]).toMatchObject({ runs: false, tools: [{ name: "search", allowed: true }] });
  expect(await decide(tools.id, true)).toMatchObject({ state: "applied" });
  expect((await ledger.listMcp()).servers[0]).toMatchObject({ runs: true, tools: [{ name: "search", allowed: false }] });

  const stale = (await ask(SETTINGS_UNIT, "propose_mcp_tools", { server: "notes", allow: ["search"] })).value;
  await pass(1000);
  await registered();
  expect(await decide(stale.id, true)).toMatchObject({ state: "failed", error: { code: "change_stale" } });
  expect((await ledger.listMcp()).servers[0].tools[0]).toMatchObject({ name: "search", allowed: false });
});

test("設定の台も、同時の台数と月の時間に数える。上限に当たれば起こさず、理由を返す", async () => {
  await reset({ MAX_CONTAINERS: "2" });
  await mainUp();
  const r = await post();
  await until("run running", () => run(r.id).state === "running");
  expect(await ledger.openSettingsChat()).toMatchObject({ ok: false, error: { code: "settings_chat_container_limit", args: { max: 2, running: 2 } } });
  expect(units()).toEqual([r.container!]);

  await reset({ MAX_CONTAINERS: "2" });
  put("usage", { month: monthOf(clock()), ms: 1_000 * 60 * MIN });
  expect(await ledger.openSettingsChat()).toMatchObject({ ok: false, error: { code: "month_limit" } });
  expect(units()).toEqual([]);

});

test("台に届かなかったときは理由を返す。台帳が数えた枠は見回りで空き、その後にもう一度押せる", async () => {
  cutStarts(1);
  expect(await ledger.openSettingsChat()).toMatchObject({ ok: false, error: { code: "container_unreachable" } });
  expect(await ledger.settingsChatView()).toMatchObject({ phase: "stopped", environment: null });
  await pass(5 * MIN);
  await opened();
});

test("放っておけば、設定の台は自分で止まる。履歴から開き直せる", async () => {
  await opened();
  const t: Thread = { threadId: "t-settings", title: "上限を見る", branch: "", status: "completed", runCount: 1, reply: "", failure: "", sent: [], killed: 0, updatedAt: clock(), project: "scratch" };
  box().home.threads[t.threadId] = t;
  await until("left alone, the unit stops", () => !units().length, 40 * MIN);
  expect(phaseOf(UNIT)).toBe("stopped");
  expect(await ledger.openSession(t.threadId)).toMatchObject({ ok: true, unit: true });
  await until("settings running again", () => phaseOf(UNIT) === "running");
  expect(mcpOf(SETTINGS_UNIT)).toBe(onlySettings);
});

test("設定の台の会話が PR のブランチを名乗っても、その PR への続きの run は設定の台に置かない", async () => {
  await opened();
  const first = await post();
  await until("run running", () => run(first.id).state === "running");
  github.pulls.push({ number: 77, branch: "feature/price" });
  const t: Thread = { threadId: "t-claims", title: "PR 77", branch: "feature/price", status: "completed", runCount: 1, reply: "", failure: "", sent: [], killed: 0, updatedAt: clock() };
  box().home.threads[t.threadId] = t;
  await until("the row reached the ledger", () => stored(`sess:${t.threadId}`) !== undefined, 10 * MIN);
  expect(stored<{ container: string; repo: string | null }>(`sess:${t.threadId}`)).toMatchObject({ container: SETTINGS_UNIT });

  const next = await api.createRun({ repo: "octo/app", pr: 77, text: "add a test", new: false, source: null, model: null }, "t_1", null);
  expect(next.run?.container).not.toBe(SETTINGS_UNIT);
  for (const id of stored<string[]>("runIds") ?? []) expect([id, run(id).container === SETTINGS_UNIT]).toEqual([id, false]);
  expect(box().log.filter((l) => l.startsWith("t3 thread"))).toEqual([]);
  expect(box().home.threads[t.threadId].sent).toEqual([]);
  endTurn(threadOf(run(first.id)));
});
