// 設定のチャットが出す変更の案（lib/settings-change.ts）と、承認の画面（lib/change-page.ts）。案だけでは変わらないこと、上げられる限度、承認のときの検査し直しを見る
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { changePage } from "../lib/change-page";
import { checkOverrides, effectiveLimits, fileLimits, LIMIT_RANGE, type Overrides } from "../lib/limits";
import type { PublicServer } from "../lib/mcp-servers";
import { render, type Msg } from "../lib/messages";
import { DEFAULT_MODEL, MODEL_CHOICES } from "../lib/runs";
import { CHANGE_TTL_MS, Changes, changePath, isChangeId, MAX_PENDING, PROPOSE_TOOLS, raiseCaps, type ChangeView, type Proposal, type ProposeTool, type Target } from "../lib/settings-change";
import { root, sourceFiles } from "./files";

const MIN = 60_000;
const notes = (): PublicServer => ({
  name: "notes",
  url: "https://mcp.example.com/mcp",
  auth: "token",
  savedAt: 1,
  runs: false,
  tools: [
    { name: "search", readOnly: true, allowed: true },
    { name: "write", readOnly: false, allowed: false },
    { name: "delete", readOnly: false, allowed: false },
  ],
});

function world(env: Record<string, unknown> = {}) {
  const w = {
    env,
    overrides: {} as Overrides,
    model: null as string | null,
    servers: new Map([["notes", notes()]]),
    list: [] as Proposal[],
    now: 1_800_000_000_000,
    events: [] as string[],
    applied: [] as string[],
    values: () => effectiveLimits(w.env, w.overrides),
    hold: null as Promise<void> | null,
    entered: null as (() => void) | null,
  };
  const target: Target = {
    limits: async () => ({ values: w.values(), file: fileLimits(w.env), overrides: { ...w.overrides } }),
    model: async () => w.model,
    server: async (name) => w.servers.get(name) ?? null,
    setLimits: async (o) => {
      const c = checkOverrides(o);
      if (!c.ok) return c;
      w.overrides = c.value;
      w.applied.push("limits");
      return { ok: true };
    },
    setModel: async (m) => {
      w.entered?.();
      if (w.hold) await w.hold;
      w.model = m;
      w.applied.push("model");
      return { ok: true };
    },
    updateMcp: async (name, p) => {
      const s = w.servers.get(name)!;
      w.servers.set(name, { ...s, runs: p.runs ?? s.runs, tools: p.tools ? s.tools.map((t) => ({ ...t, allowed: p.tools!.includes(t.name) })) : s.tools });
      w.applied.push("mcp");
      return { ok: true };
    },
  };
  const changes = new Changes(
    { get: async () => structuredClone(w.list), put: async (l) => void (w.list = structuredClone(l)) },
    target,
    async (e, d) => void w.events.push(`${e}:${d.kind}${d.state ? `:${d.state}` : ""}`),
    () => w.now,
  );
  const made = async (tool: ProposeTool, input: unknown): Promise<ChangeView> => {
    const r = await changes.propose(tool, input);
    if (!r.ok) throw new Error(`refused: ${r.error.code}`);
    return r.view;
  };
  const refused = async (tool: ProposeTool, input: unknown): Promise<Msg> => {
    const r = await changes.propose(tool, input);
    if (r.ok) throw new Error("accepted");
    return r.error;
  };
  const nonceOf = (id: string) => w.list.find((p) => p.id === id)?.nonce ?? "f".repeat(32);
  /** 承認の画面のフォームと同じく、その案の nonce を付けて決める */
  const decide = (id: string, approve: boolean) => changes.decide(id, approve, nonceOf(id));
  return { w, changes, made, refused, decide, nonceOf };
}

test("案を作っただけでは設定は変わらない。承認すると変わり、やめると変わらない", async () => {
  const { w, changes, decide, made } = world();
  const a = await made("propose_limits", { idleMinutes: 20 });
  expect(isChangeId(a.id)).toBe(true);
  expect(a).toMatchObject({ kind: "limits", state: "pending", path: changePath(a.id), expiresAt: w.now + CHANGE_TTL_MS, rows: [{ item: "limit", key: "idleMinutes", before: 15, after: 20 }] });
  expect([w.values().idleMinutes, w.applied]).toEqual([15, []]);
  expect((await changes.pending()).map((p) => p.id)).toEqual([a.id]);

  expect(await decide(a.id, false)).toMatchObject({ state: "rejected", rows: [{ before: 15, after: 20 }] });
  expect([w.values().idleMinutes, w.applied]).toEqual([15, []]);
  expect(await changes.pending()).toEqual([]);

  const b = await made("propose_limits", { idleMinutes: 20 });
  expect(await decide(b.id, true)).toMatchObject({ state: "applied", error: null });
  expect([w.values().idleMinutes, w.applied]).toEqual([20, ["limits"]]);
  expect(w.events).toEqual(["settings-change-proposed:limits", "settings-change-decided:limits:rejected", "settings-change-proposed:limits", "settings-change-decided:limits:applied"]);
});

test("決めた案をもう一度押しても、何も起きない。無い id と形の違う id は null", async () => {
  const { w, changes, decide, made } = world();
  const a = await made("propose_limits", { idleMinutes: 20 });
  await decide(a.id, true);
  w.overrides = {};
  expect(await decide(a.id, true)).toMatchObject({ state: "applied" });
  expect(await decide(a.id, false)).toMatchObject({ state: "applied" });
  expect([w.values().idleMinutes, w.applied]).toEqual([15, ["limits"]]);
  for (const id of ["chg_" + "0".repeat(24), "chg_1", "../x", ""]) expect([id, await decide(id, true), await changes.view(id)]).toEqual([id, null, null]);
});

test("フォームの値（nonce）が無いか違う要求では、承認もやめるもできない。値は、道具の答えにも一覧にも入らない", async () => {
  const { w, changes, made, nonceOf } = world();
  const a = await made("propose_limits", { idleMinutes: 20 });
  const b = await made("propose_limits", { idleMinutes: 21 });
  const nonce = nonceOf(a.id);
  expect(nonce).toMatch(/^[0-9a-f]{32}$/);
  expect(nonceOf(b.id)).not.toBe(nonce);
  for (const bad of [undefined, null, "", "0".repeat(32), nonce.slice(1), `${nonce}0`, nonce.toUpperCase(), a.id, nonceOf(b.id), [nonce], { nonce }]) {
    expect([bad, await changes.decide(a.id, true, bad), await changes.decide(a.id, false, bad)]).toEqual([bad, "refused", "refused"]);
  }
  expect([w.values().idleMinutes, w.applied, (await changes.view(a.id))!.state, w.events.filter((e) => e.includes("decided"))]).toEqual([15, [], "pending", []]);
  expect(JSON.stringify([a, await changes.view(a.id), await changes.pending()])).not.toContain(nonce);
  expect(await changes.form(a.id)).toMatchObject({ nonce, view: { id: a.id, state: "pending" } });
  expect(await changes.form("chg_" + "0".repeat(24))).toBeNull();
  expect(await changes.decide(a.id, true, nonce)).toMatchObject({ state: "applied" });
  expect(w.values().idleMinutes).toBe(20);
});

test("当てている途中に届いた同じ案への要求は、何もしない。その間に決めた別の案の結果は消えない", async () => {
  const { w, changes, decide, made } = world();
  const model = await made("propose_default_model", { model: MODEL_CHOICES.find((m) => m !== DEFAULT_MODEL)! });
  const limits = await made("propose_limits", { idleMinutes: 20 });
  let release = () => {};
  w.hold = new Promise<void>((r) => (release = r));
  const entered = new Promise<void>((r) => (w.entered = r));
  const first = decide(model.id, true);
  await entered;
  expect(await decide(model.id, true)).toMatchObject({ state: "pending" });
  expect(await decide(model.id, false)).toMatchObject({ state: "pending" });
  expect(await decide(limits.id, true)).toMatchObject({ state: "applied" });
  expect(w.applied).toEqual(["limits"]);
  release();
  expect(await first).toMatchObject({ state: "applied" });
  expect(w.applied).toEqual(["limits", "model"]);
  expect([(await changes.view(limits.id))!.state, (await changes.view(model.id))!.state]).toEqual(["applied", "applied"]);
});

test("当てている途中で止まった案は、1分たてばもう一度決められる", async () => {
  const { w, decide, made } = world();
  const a = await made("propose_limits", { idleMinutes: 20 });
  w.list[0].claimedAt = w.now;
  w.now += 59_999;
  expect(await decide(a.id, true)).toMatchObject({ state: "pending" });
  expect(w.applied).toEqual([]);
  w.now += 1;
  expect(await decide(a.id, true)).toMatchObject({ state: "applied" });
  expect(w.applied).toEqual(["limits"]);
});

test("上げられるのは、設定ファイルの値の2倍まで。承認した後に頼み直しても、その上へは上げられない", async () => {
  const { w, changes, decide, made, refused } = world();
  const file = fileLimits({});
  expect(raiseCaps(file)).toEqual({ monthlyHours: 80, sessionHours: 12, idleMinutes: 30, apiIdleMinutes: 6, parallelRuns: 4, runMinutes: 60 });
  for (const k of Object.keys(LIMIT_RANGE) as (keyof typeof LIMIT_RANGE)[]) expect([k, raiseCaps(file)[k] <= LIMIT_RANGE[k].max]).toEqual([k, true]);

  expect(await refused("propose_limits", { idleMinutes: 31 })).toEqual({ code: "change_raise_too_high", args: { name: "idleMinutes", max: 30 } });
  expect(await refused("propose_limits", { monthlyHours: 744 })).toEqual({ code: "change_raise_too_high", args: { name: "monthlyHours", max: 80 } });
  expect(await refused("propose_limits", { idleMinutes: 20, sessionHours: 13 })).toMatchObject({ code: "change_raise_too_high" });
  expect(w.list).toEqual([]);

  const a = await made("propose_limits", { idleMinutes: 30, monthlyHours: 80 });
  await decide(a.id, true);
  expect([w.values().idleMinutes, w.values().monthlyHours]).toEqual([30, 80]);
  expect(await refused("propose_limits", { idleMinutes: 31 })).toMatchObject({ code: "change_raise_too_high", args: { max: 30 } });
  expect(await refused("propose_limits", { idleMinutes: 60 })).toMatchObject({ code: "change_raise_too_high" });
  expect(await refused("propose_limits", { monthlyHours: 160 })).toMatchObject({ code: "change_raise_too_high", args: { max: 80 } });
  expect([w.values().idleMinutes, w.values().monthlyHours]).toEqual([30, 80]);
});

test("下げるのは画面の下限まで。本人が画面で2倍より上にした値も、下げる向きなら受ける。範囲の外は断る", async () => {
  const { w, changes, decide, made, refused } = world();
  w.overrides = { monthlyHours: 200 };
  expect(await refused("propose_limits", { monthlyHours: 201 })).toMatchObject({ code: "change_raise_too_high" });
  const a = await made("propose_limits", { monthlyHours: 150, idleMinutes: 1 });
  await decide(a.id, true);
  expect([w.values().monthlyHours, w.values().idleMinutes]).toEqual([150, 1]);

  expect(await refused("propose_limits", { idleMinutes: 0 })).toMatchObject({ code: "limit_out_of_range_integer" });
  expect(await refused("propose_limits", { idleMinutes: 1.5 })).toMatchObject({ code: "limit_out_of_range_integer" });
  expect(await refused("propose_limits", { parallelRuns: 5 })).toMatchObject({ code: "limit_out_of_range_integer" });
  expect(await refused("propose_limits", { sessionHours: "8" })).toMatchObject({ code: "limit_out_of_range" });
  expect(await refused("propose_limits", {})).toEqual({ code: "change_empty" });
  expect(await refused("propose_limits", { idleMinutes: 1 })).toEqual({ code: "change_empty" });
});

test("null は設定ファイルの値に戻す。名指ししなかった上書きは残る", async () => {
  const { w, changes, decide, made, refused } = world();
  w.overrides = { idleMinutes: 5, runMinutes: 10 };
  expect(await refused("propose_limits", { sessionHours: null })).toEqual({ code: "change_empty" });
  const a = await made("propose_limits", { idleMinutes: null });
  expect(a.rows).toEqual([{ item: "limit", key: "idleMinutes", before: 5, after: 15 }]);
  await decide(a.id, true);
  expect(w.overrides).toEqual({ runMinutes: 10 });
});

test("承認のときに検査し直す。案の後に設定ファイルの値が下がって、2倍を超えるなら当てない", async () => {
  const { w, changes, decide, made } = world();
  const a = await made("propose_limits", { idleMinutes: 30 });
  w.env.IDLE_MINUTES = "10";
  expect(await decide(a.id, true)).toMatchObject({ state: "failed", error: { code: "change_raise_too_high", args: { name: "idleMinutes", max: 20 } } });
  expect([w.values().idleMinutes, w.applied]).toEqual([10, []]);

  const b = await made("propose_limits", { idleMinutes: 20 });
  w.overrides = { idleMinutes: 20 };
  expect(await decide(b.id, true)).toMatchObject({ state: "failed", error: { code: "change_stale" } });
  expect(w.applied).toEqual([]);
});

test("案は10分で切れる。切れた案は承認しても当たらず、待ちの一覧にも出ない", async () => {
  const { w, changes, decide, made } = world();
  const a = await made("propose_limits", { idleMinutes: 20 });
  w.now += CHANGE_TTL_MS - 1;
  expect((await changes.view(a.id))!.state).toBe("pending");
  w.now += 1;
  expect((await changes.view(a.id))!.state).toBe("expired");
  expect(await changes.pending()).toEqual([]);
  expect(await decide(a.id, true)).toMatchObject({ state: "expired" });
  expect([w.values().idleMinutes, w.applied]).toEqual([15, []]);
  expect(CHANGE_TTL_MS).toBe(10 * MIN);
});

test("待っている案は10件まで。決めるか切れると、また作れる", async () => {
  const { w, changes, decide, made, refused } = world();
  const ids: string[] = [];
  for (let i = 0; i < MAX_PENDING; i++) ids.push((await made("propose_limits", { idleMinutes: 16 + i })).id);
  expect(new Set(ids).size).toBe(MAX_PENDING);
  expect(await refused("propose_limits", { idleMinutes: 14 })).toEqual({ code: "change_too_many", args: { max: MAX_PENDING } });
  await decide(ids[0], false);
  await made("propose_limits", { idleMinutes: 14 });
  expect(await refused("propose_limits", { idleMinutes: 13 })).toMatchObject({ code: "change_too_many" });
  w.now += CHANGE_TTL_MS;
  await made("propose_limits", { idleMinutes: 13 });
  expect(w.list.length).toBeLessThanOrEqual(30);
});

test("決めていない名前の引数は、値を見ずに断る。鍵やトークンの形の値は、案にも、断る文にも残らない", async () => {
  const { w, refused } = world();
  const secrets = ["ghp_" + "a".repeat(36), "github_pat_" + "b".repeat(40), "sk-ant-api03-" + "k".repeat(40)];
  for (const s of secrets) {
    const errors = [
      await refused("propose_limits", { idleMinutes: 20, token: s }),
      await refused("propose_limits", { [s]: 20 }),
      await refused("propose_limits", { idleMinutes: s }),
      await refused("propose_default_model", { model: s }),
      await refused("propose_default_model", { model: MODEL_CHOICES[1], key: s }),
      await refused("propose_mcp_tools", { server: s }),
      await refused("propose_mcp_tools", { server: "notes", allow: [s] }),
      await refused("propose_mcp_tools", { server: "notes", allow: ["write"], token: s }),
    ];
    for (const e of errors) expect([render(e, "en") + render(e, "ja") + JSON.stringify(e)].some((text) => text.includes(s))).toBe(false);
  }
  for (const input of [null, undefined, "x", 3, [], [{ idleMinutes: 20 }]]) for (const tool of PROPOSE_TOOLS) expect([tool, (await refused(tool, input)).code]).toEqual([tool, "change_arguments_invalid"]);
  expect([w.list, w.applied, w.events]).toEqual([[], [], []]);
});

test("既定のモデルは、一覧にあるモデルか null だけ。今と同じなら案にしない", async () => {
  const { w, changes, decide, made, refused } = world();
  expect(await refused("propose_default_model", { model: "claude-made-up-9" })).toEqual({ code: "change_model_invalid" });
  expect(await refused("propose_default_model", {})).toEqual({ code: "change_arguments_invalid" });
  expect(await refused("propose_default_model", { model: null })).toEqual({ code: "change_empty" });
  expect(await refused("propose_default_model", { model: DEFAULT_MODEL })).toEqual({ code: "change_empty" });
  const other = MODEL_CHOICES.find((m) => m !== DEFAULT_MODEL)!;
  const a = await made("propose_default_model", { model: other });
  expect(a.rows).toEqual([{ item: "model", key: "defaultModel", before: DEFAULT_MODEL, after: other }]);
  expect(w.model).toBeNull();
  await decide(a.id, true);
  expect(w.model).toBe(other);
  const back = await made("propose_default_model", { model: null });
  await decide(back.id, true);
  expect(w.model).toBeNull();
});

test("MCP の道具の許可は、名指しした道具だけが変わる。無い道具と、許すと許さないの両方に入れた道具は断る", async () => {
  const { w, changes, decide, made, refused } = world();
  expect(await refused("propose_mcp_tools", { server: "nope", allow: ["write"] })).toEqual({ code: "mcp_server_not_found" });
  expect(await refused("propose_mcp_tools", { server: "notes", allow: ["missing"] })).toEqual({ code: "mcp_server_tools_invalid" });
  expect(await refused("propose_mcp_tools", { server: "notes", allow: ["write"], disallow: ["write"] })).toEqual({ code: "mcp_server_tools_invalid" });
  expect(await refused("propose_mcp_tools", { server: "notes", runs: "yes" })).toEqual({ code: "mcp_server_runs_invalid" });
  expect(await refused("propose_mcp_tools", { server: "notes", allow: ["search"] })).toEqual({ code: "change_empty" });

  const a = await made("propose_mcp_tools", { server: "notes", allow: ["write", "search"], disallow: ["delete"], runs: true });
  expect(a).toMatchObject({ kind: "mcp-tools", server: "notes" });
  expect(a.rows).toEqual([
    { item: "tool", key: "write", before: false, after: true },
    { item: "runs", key: "notes", before: false, after: true },
  ]);
  expect(w.servers.get("notes")).toEqual(notes());
  await decide(a.id, true);
  expect(w.servers.get("notes")!.tools.map((t) => [t.name, t.allowed])).toEqual([["search", true], ["write", true], ["delete", false]]);
  expect(w.servers.get("notes")!.runs).toBe(true);

  const b = await made("propose_mcp_tools", { server: "notes", disallow: ["search"] });
  await decide(b.id, true);
  expect(w.servers.get("notes")!.tools.filter((t) => t.allowed).map((t) => t.name)).toEqual(["write"]);
  expect(w.servers.get("notes")!.runs).toBe(true);
});

test("案の後に登録し直したサーバ（URL か保存の時刻が違う）には当てない。消したサーバにも当てない", async () => {
  for (const change of [(s: PublicServer) => ({ ...s, url: "https://other.example.com/mcp" }), (s: PublicServer) => ({ ...s, savedAt: 2 }), () => null]) {
    const { w, changes, decide, made } = world();
    const a = await made("propose_mcp_tools", { server: "notes", allow: ["write"] });
    const next = change(w.servers.get("notes")!);
    if (next) w.servers.set("notes", next);
    else w.servers.delete("notes");
    expect((await changes.view(a.id))!.rows).toEqual([]);
    expect(await decide(a.id, true)).toMatchObject({ state: "failed", error: { code: "change_stale" } });
    expect(w.applied).toEqual([]);
  }
});

const NONCE = "ab".repeat(16);
const view = (over: Partial<ChangeView> = {}): ChangeView => ({ id: "chg_" + "a".repeat(24), kind: "limits", server: null, state: "pending", at: 1, expiresAt: 2, rows: [{ item: "limit", key: "idleMinutes", before: 15, after: 20 }], error: null, path: "/x", ...over });

test("承認の画面は script を持たない。待っている案にだけ、承認とやめるのフォームを出す", () => {
  for (const lang of ["en", "ja"] as const) {
    const pending = changePage(view(), lang, NONCE);
    expect(pending).not.toMatch(/<script|javascript:|\son[a-z]+=/i);
    expect(pending).toContain('<main data-state="pending" data-kind="limits">');
    expect(pending).toContain('<form method="post">');
    expect(pending.match(/<button[^>]*name="decision" value="(approve|reject)"/g)).toHaveLength(2);
    expect(pending).toContain(`<input type="hidden" name="nonce" value="${NONCE}">`);
    expect(pending.split(NONCE)).toHaveLength(2);
    expect(pending).toContain('<tr data-item="limit" data-key="idleMinutes">');
    expect(pending).toMatch(/<td data-before>15<\/td><td data-after>20<\/td>/);
    for (const state of ["applied", "rejected", "expired", "failed"] as const) {
      const done = changePage(view({ state, error: state === "failed" ? { code: "change_stale" } : null }), lang, NONCE);
      expect([state, done.includes(NONCE)]).toEqual([state, false]);
      expect([state, done.includes("<form"), done.includes("<button"), done.includes(`data-state="${state}"`)]).toEqual([state, false, false, true]);
      expect([state, done.includes('role="alert"')]).toEqual([state, state === "failed"]);
    }
  }
  expect(changePage(view(), "ja", NONCE)).toContain("承認して変える");
  expect(changePage(view(), "en", NONCE)).toContain("Approve and change");
});

test("承認の画面は、行の値を escape して出す。サーバと道具の名前は文に差し込む", () => {
  const html = changePage(view({ kind: "mcp-tools", server: "notes", rows: [{ item: "tool", key: '<img src=x onerror="1">', before: false, after: true }, { item: "runs", key: "notes", before: false, after: true }, { item: "model", key: "defaultModel", before: "a&b", after: "<b>" }] }), "en", NONCE);
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<b>");
  expect(html).toContain("Tool &#60;img src=x onerror=&#34;1&#34;&#62; of the MCP server notes");
  expect(html).toContain("API runs may use the MCP server notes");
  expect(html).toMatch(/<td data-before>Not allowed<\/td><td data-after>Allowed<\/td>/);
  expect(html).toContain("<td data-before>a&#38;b</td><td data-after>&#60;b&#62;</td>");
});

test("設定を変える口は画面の道だけ。道具の入口（外向きの通信の中継）からは、決める口を呼ばない", () => {
  const read = (f: string) => readFileSync(join(root, f), "utf8");
  for (const f of ["lib/settings-mcp.ts", "lib/settings-chat.ts", "middleware/00.egress.ts"]) expect([f, /\.decide\(|decideSettingsChange|\.form\(|settingsChangeForm|nonce/i.test(read(f))]).toEqual([f, false]);
  expect(read("routes/action/changes/[id].ts")).toContain("decideSettingsChange");
  expect(read("routes/action/api/changes.ts")).not.toMatch(/nonce|settingsChangeForm/);
  const forms = ["routes", "lib", "middleware", "durable-objects"].flatMap((d) => sourceFiles(d)).filter((f) => read(f).includes("settingsChangeForm("));
  expect(forms.sort()).toEqual(["durable-objects/workspace.ts", "routes/action/changes/[id].ts"]);
  const callers = ["routes", "lib", "middleware", "durable-objects"].flatMap((d) => sourceFiles(d)).filter((f) => read(f).includes("decideSettingsChange("));
  expect(callers.sort()).toEqual(["durable-objects/workspace.ts", "routes/action/changes/[id].ts"]);
});
