// 設定のチャットが出す変更の案（#8、docs/11-settings-chat.md）。道具は案を作るだけで、設定は変えない。
// 変えるのは、本人が /action/changes/<id> の画面で押したときだけ。案には、数、決まった名前、今ある道具の名前だけを入れ、モデルの書いた文は入れない
import { LIMIT_KEYS, LIMIT_RANGE, type LimitKey, type LimitValues, type Overrides } from "./limits";
import { isToolName, parseName, type PublicServer } from "./mcp-servers";
import { msg, type Msg, type Text } from "./messages";
import { DEFAULT_MODEL, MODEL_CHOICES } from "./runs";

export const CHANGE_TTL_MS = 10 * 60_000;
export const MAX_PENDING = 10;
const KEEP = 30;
/** 設定のチャットから上げられるのは、設定ファイルの値のこの倍まで。その上は画面で本人が入れる */
export const RAISE_FACTOR = 2;

export const PROPOSE_TOOLS = ["propose_limits", "propose_default_model", "propose_mcp_tools"] as const;
export type ProposeTool = (typeof PROPOSE_TOOLS)[number];
export const isProposeTool = (v: string): v is ProposeTool => (PROPOSE_TOOLS as readonly string[]).includes(v);

export type Change =
  | { kind: "limits"; values: Partial<Record<LimitKey, number | null>> }
  | { kind: "model"; model: string | null }
  | { kind: "mcp-tools"; server: string; url: string; savedAt: number; allow: string[]; disallow: string[]; runs: boolean | null };
/** 画面に出す1行。値は台帳が今の設定から作る */
export type Row = { item: "limit" | "model" | "tool" | "runs"; key: string; before: string | number | boolean; after: string | number | boolean };
export type ChangeState = "pending" | "applied" | "rejected" | "expired" | "failed";
/**
 * nonce は、承認の画面のフォームにだけ出す値。道具の答えにも一覧にも入れない。会話が知っている id だけでは、承認の POST を作れない。
 * claimedAt は、当てている途中の印。当て終わるまで、同じ案への別の要求は何もしない
 */
export type Proposal = { id: string; nonce: string; at: number; change: Change; state: Exclude<ChangeState, "expired">; decidedAt: number | null; claimedAt: number | null; rows: Row[] | null; error: Text | null };
export type ChangeView = { id: string; kind: Change["kind"]; server: string | null; state: ChangeState; at: number; expiresAt: number; rows: Row[]; error: Text | null; path: string };

export const isChangeId = (v: unknown): v is string => typeof v === "string" && /^chg_[0-9a-f]{24}$/.test(v);
const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
/** 当てている途中で Durable Object が入れ替わったときに、案が待ちのまま固まらないようにする */
const CLAIM_MS = 60_000;
export const changePath = (id: string) => `/action/changes/${id}`;

export type LimitState = { values: LimitValues; file: LimitValues; overrides: Overrides };
export type Target = {
  limits(): Promise<LimitState>;
  model(): Promise<string | null>;
  server(name: string): Promise<PublicServer | null>;
  setLimits(o: Overrides): Promise<{ ok: true } | { ok: false; error: Text }>;
  setModel(model: string | null): Promise<{ ok: true } | { ok: false; error: Text }>;
  updateMcp(name: string, p: { tools?: string[]; runs?: boolean }): Promise<{ ok: true } | { ok: false; error: Text }>;
};
export type ChangeStore = { get(): Promise<Proposal[]>; put(list: Proposal[]): Promise<void> };

type Checked<T> = { ok: true; value: T } | { ok: false; error: Msg };
const no = (error: Msg) => ({ ok: false as const, error });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** 決めていない名前の引数があれば、値を見ずに断る。鍵やトークンを引数に入れても、案には残らない */
const only = (input: unknown, keys: readonly string[]): input is Record<string, unknown> => isRecord(input) && Object.keys(input).every((k) => keys.includes(k));

/** 上げられる上の限度。設定ファイルの値から数え、今の上書きからは数えない。2回に分けても、その上へは上げられない */
export const raiseCaps = (file: LimitValues): LimitValues => Object.fromEntries(LIMIT_KEYS.map((k) => [k, Math.min(LIMIT_RANGE[k].max, file[k] * RAISE_FACTOR)])) as LimitValues;

function checkLimits(input: unknown, now: LimitState): Checked<Change> {
  if (!only(input, LIMIT_KEYS)) return no(msg("change_arguments_invalid"));
  const caps = raiseCaps(now.file);
  const values: Partial<Record<LimitKey, number | null>> = {};
  for (const k of LIMIT_KEYS) {
    const v = input[k];
    if (v === undefined) continue;
    const r = LIMIT_RANGE[k];
    if (v === null) {
      if (now.overrides[k] !== undefined) values[k] = null;
      continue;
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v < r.min || v > r.max || (r.integer && !Number.isInteger(v))) return no(msg(r.integer ? "limit_out_of_range_integer" : "limit_out_of_range", { name: k, min: r.min, max: r.max }));
    if (v === now.values[k]) continue;
    if (v > now.values[k] && v > caps[k]) return no(msg("change_raise_too_high", { name: k, max: caps[k] }));
    values[k] = v;
  }
  return Object.keys(values).length ? { ok: true, value: { kind: "limits", values } } : no(msg("change_empty"));
}

function checkModel(input: unknown, current: string | null): Checked<Change> {
  if (!only(input, ["model"]) || !("model" in input)) return no(msg("change_arguments_invalid"));
  const model = input.model;
  if (model !== null && !(MODEL_CHOICES as readonly unknown[]).includes(model)) return no(msg("change_model_invalid"));
  return (model ?? DEFAULT_MODEL) === (current ?? DEFAULT_MODEL) ? no(msg("change_empty")) : { ok: true, value: { kind: "model", model: model as string | null } };
}

const toolNames = (v: unknown): string[] | null => (v === undefined ? [] : Array.isArray(v) && v.every(isToolName) ? [...new Set(v as string[])] : null);

async function checkMcpTools(input: unknown, target: Target): Promise<Checked<Change>> {
  if (!only(input, ["server", "allow", "disallow", "runs"])) return no(msg("change_arguments_invalid"));
  const name = parseName(input.server);
  const s = typeof name === "string" ? await target.server(name) : null;
  if (!s) return no(msg("mcp_server_not_found"));
  const allow = toolNames(input.allow);
  const disallow = toolNames(input.disallow);
  if (!allow || !disallow || allow.some((t) => disallow.includes(t)) || [...allow, ...disallow].some((t) => !s.tools.some((x) => x.name === t))) return no(msg("mcp_server_tools_invalid"));
  if (input.runs !== undefined && typeof input.runs !== "boolean") return no(msg("mcp_server_runs_invalid"));
  const change: Change = { kind: "mcp-tools", server: s.name, url: s.url, savedAt: s.savedAt, allow, disallow, runs: input.runs === undefined ? null : input.runs };
  return mcpRows(change, s).length ? { ok: true, value: change } : no(msg("change_empty"));
}

function mcpRows(c: Extract<Change, { kind: "mcp-tools" }>, s: PublicServer): Row[] {
  const allowed = (t: string) => s.tools.some((x) => x.name === t && x.allowed);
  const rows: Row[] = [...c.allow.map((t) => ({ item: "tool" as const, key: t, before: allowed(t), after: true })), ...c.disallow.map((t) => ({ item: "tool" as const, key: t, before: allowed(t), after: false }))];
  if (c.runs !== null) rows.push({ item: "runs", key: c.server, before: s.runs, after: c.runs });
  return rows.filter((r) => r.before !== r.after);
}

/** 登録し直したサーバ（URL か保存の時刻が違う）は、案を出したときのサーバと同じとは限らないので、当てない */
const sameServer = (c: Extract<Change, { kind: "mcp-tools" }>, s: PublicServer | null): s is PublicServer => s !== null && s.url === c.url && s.savedAt === c.savedAt;

export class Changes {
  constructor(
    private readonly store: ChangeStore,
    private readonly target: Target,
    private readonly note: (event: string, data: Record<string, unknown>) => Promise<unknown>,
    private readonly clock: () => number = Date.now,
  ) {}

  private stateOf(p: Proposal): ChangeState {
    return p.state === "pending" && this.clock() - p.at >= CHANGE_TTL_MS ? "expired" : p.state;
  }

  /** 今の設定と比べた行。変わらない行は出さない。案が古くて当てられないときは null */
  private async rows(c: Change): Promise<Row[] | null> {
    if (c.kind === "limits") {
      const now = await this.target.limits();
      return LIMIT_KEYS.filter((k) => c.values[k] !== undefined).map((k) => ({ item: "limit" as const, key: k, before: now.values[k], after: c.values[k] ?? now.file[k] }));
    }
    if (c.kind === "model") return [{ item: "model", key: "defaultModel", before: (await this.target.model()) ?? DEFAULT_MODEL, after: c.model ?? DEFAULT_MODEL }];
    const s = await this.target.server(c.server);
    return sameServer(c, s) ? mcpRows(c, s) : null;
  }

  private async viewOf(p: Proposal): Promise<ChangeView> {
    const state = this.stateOf(p);
    const rows = p.rows ?? (state === "pending" ? await this.rows(p.change) : null) ?? [];
    return { id: p.id, kind: p.change.kind, server: p.change.kind === "mcp-tools" ? p.change.server : null, state, at: p.at, expiresAt: p.at + CHANGE_TTL_MS, rows, error: p.error, path: changePath(p.id) };
  }

  async propose(tool: ProposeTool, input: unknown): Promise<{ ok: true; view: ChangeView } | { ok: false; error: Msg }> {
    const c = tool === "propose_limits" ? checkLimits(input, await this.target.limits()) : tool === "propose_default_model" ? checkModel(input, await this.target.model()) : await checkMcpTools(input, this.target);
    if (!c.ok) return c;
    const list = await this.store.get();
    if (list.filter((p) => this.stateOf(p) === "pending").length >= MAX_PENDING) return no(msg("change_too_many", { max: MAX_PENDING }));
    const p: Proposal = { id: `chg_${hex(12)}`, nonce: hex(16), at: this.clock(), change: c.value, state: "pending", decidedAt: null, claimedAt: null, rows: null, error: null };
    await this.store.put([p, ...list].slice(0, KEEP));
    await this.note("settings-change-proposed", { id: p.id, kind: p.change.kind });
    return { ok: true, view: await this.viewOf(p) };
  }

  async view(id: string): Promise<ChangeView | null> {
    const p = isChangeId(id) ? (await this.store.get()).find((x) => x.id === id) : null;
    return p ? this.viewOf(p) : null;
  }

  /** 承認の画面だけが読む。nonce を返すのはここだけ */
  async form(id: string): Promise<{ view: ChangeView; nonce: string } | null> {
    const p = isChangeId(id) ? (await this.store.get()).find((x) => x.id === id) : null;
    return p ? { view: await this.viewOf(p), nonce: p.nonce } : null;
  }

  async pending(): Promise<ChangeView[]> {
    return Promise.all((await this.store.get()).filter((p) => this.stateOf(p) === "pending").map((p) => this.viewOf(p)));
  }

  /**
   * 画面のフォームだけが呼ぶ。フォームの値（nonce）が合わなければ "refused" で、何も変えない。待っている案でなければ何もしない。
   * 当てる前に、今の設定で検査し直す。当てている間に届いた別の案の決定を消さないよう、書く前に控えを読み直す
   */
  async decide(id: string, approve: boolean, nonce: unknown): Promise<ChangeView | "refused" | null> {
    const list = await this.store.get();
    const p = isChangeId(id) ? list.find((x) => x.id === id) : null;
    if (!p) return null;
    if (typeof nonce !== "string" || nonce !== p.nonce) return "refused";
    if (this.stateOf(p) !== "pending" || (p.claimedAt !== null && this.clock() - p.claimedAt < CLAIM_MS)) return this.viewOf(p);
    p.claimedAt = this.clock();
    await this.store.put(list);
    const rows = await this.rows(p.change);
    const done = async (state: Proposal["state"], error: Text | null) => {
      const now = await this.store.get();
      const cur = now.find((x) => x.id === p.id) ?? p;
      Object.assign(cur, { state, rows, error, decidedAt: this.clock(), claimedAt: null });
      await this.store.put(now.includes(cur) ? now : [cur, ...now]);
      await this.note("settings-change-decided", { id: p.id, kind: p.change.kind, state });
      return this.viewOf(cur);
    };
    if (!approve) return done("rejected", null);
    if (rows === null || !rows.some((r) => r.before !== r.after)) return done("failed", msg("change_stale"));
    const r = await this.apply(p.change);
    return r.ok ? done("applied", null) : done("failed", r.error);
  }

  private async apply(c: Change): Promise<{ ok: true } | { ok: false; error: Text }> {
    if (c.kind === "model") return this.target.setModel(c.model);
    if (c.kind === "limits") {
      const now = await this.target.limits();
      const again = checkLimits(c.values, now);
      if (!again.ok) return again;
      const next: Overrides = { ...now.overrides };
      for (const k of LIMIT_KEYS) {
        const v = c.values[k];
        if (v === null) delete next[k];
        else if (v !== undefined) next[k] = v;
      }
      return this.target.setLimits(next);
    }
    const s = await this.target.server(c.server);
    if (!sameServer(c, s)) return no(msg("change_stale"));
    const tools = s.tools.filter((t) => (t.allowed || c.allow.includes(t.name)) && !c.disallow.includes(t.name)).map((t) => t.name);
    return this.target.updateMcp(c.server, { tools, ...(c.runs === null ? {} : { runs: c.runs }) });
  }
}
