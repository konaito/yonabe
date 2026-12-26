// 設定のチャット（#8、docs/11-settings-chat.md）。専用の台 settings の T3 Code の会話から、action の設定を読む。
// 道具に答えるのは台帳で、要求を出したコンテナが settings のときだけ答える。台帳は、この台に run、つなぎ、repo を置かない
import type { Payload, Pushed } from "./box";
import type { EgressFrom } from "./egress";
import { LIMIT_KEYS, type LIMIT_RANGE, type LimitValues } from "./limits";
import type { PublicServer } from "./mcp-servers";
import { MCP_GATEWAY_HOST } from "./mcp-servers";
import { render } from "./messages";
import { publicStatus, type StatusSource } from "./meta";
import { DEFAULT_MODEL, MODEL_CHOICES } from "./runs";
import { isProposeTool, raiseCaps, type Changes, type ChangeView } from "./settings-change";

export const SETTINGS_UNIT = "settings";
export const isSettingsUnit = (id: string | null | undefined): boolean => id === SETTINGS_UNIT;
/** コンテナの id は Sandbox が登録のときに決めた props から読む。読めない要求（null）は、どの台から来たか分からないので通さない */
export const fromSettingsUnit = (from: EgressFrom): boolean => isSettingsUnit(from.container);

/** Claude Code に見える名前。道具は mcp__action-settings__get_settings のようになる */
export const SETTINGS_MCP_NAME = "action-settings";
/** 画面で登録するサーバの名前（lib/mcp-servers.ts の SERVER_NAME）に当たらない道にする */
export const SETTINGS_MCP_PATH = "/_action/settings";
export const isSettingsMcp = (url: URL): boolean => url.hostname === MCP_GATEWAY_HOST && url.pathname === SETTINGS_MCP_PATH;
/** 設定の台の managed settings に置く分。外部の MCP の名前は入れない */
export const settingsManagedMcp = () => ({ managedMcpServers: { [SETTINGS_MCP_NAME]: { type: "http", url: `https://${MCP_GATEWAY_HOST}${SETTINGS_MCP_PATH}` } } });

/** 設定の台に置く値。GitHub のトークンの目印、外部の MCP、repo の環境変数は渡さない */
export const settingsPayload = (what: Pushed): Payload =>
  what === "github" ? { what, github: { default: null, tokens: [] } } : what === "mcp" ? { what, names: [], settings: true } : { what, repos: [], clear: true, strict: false };

export const READ_TOOLS = ["get_settings", "list_mcp_servers", "get_credentials", "get_status", "get_change"] as const;
export type ReadTool = (typeof READ_TOOLS)[number];
/** 道具の結果。文はコンテナの claude が読むので英語だけ */
export type ToolResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

export const CALLS_PER_MINUTE = 60;
const PAGE = "the action page (/action)";
/** 設定の台から外部の MCP の中継へ送った要求に返す。設定の台の会話は list_mcp_servers でサーバの名前を読めるので、名前を置かないだけでは届く */
export const EXTERNAL_MCP_CLOSED = "action app: external MCP servers are closed in the settings chat. Use them from another conversation.";
/** URL のクエリには鍵が入っていることがある。画面には出すが、モデルには渡さない */
const withoutQuery = (url: string) => {
  const u = new URL(url);
  return u.search ? `${u.origin}${u.pathname}?…` : url;
};
export const NOT_THE_SETTINGS_CHAT = `action app: these tools only answer the settings chat. Open it with "Open the settings chat" on ${PAGE}.`;

export type Credentials = {
  claude: { kind: string; savedAt: number } | null;
  github: { owner: string | null; kind: string; savedAt: number; isDefault: boolean }[];
};
export type SettingsSource = {
  limits(): Promise<{ values: LimitValues; file: LimitValues; saved: string[]; range: typeof LIMIT_RANGE; disabled: boolean }>;
  containers: number;
  model(): Promise<string | null>;
  servers(): Promise<PublicServer[]>;
  credentials(): Promise<Credentials>;
  status(): Promise<StatusSource>;
};

/** 案の道具の答え。設定はまだ変わっていないことと、決めるのは本人だけであることを、毎回伝える */
const NEXT =
  "Nothing has changed yet. Give the user approveAt as a link: it is a path on the same site as this chat, and the change is also listed on the action page (/action). Only the user can approve it, by pressing the button on that page. Do not try to open or submit that page yourself, and do not say the setting changed until get_change returns state \"applied\".";
const changeValue = (v: ChangeView) => ({ id: v.id, state: v.state, changes: v.rows, expiresAt: v.expiresAt, ...(v.error ? { error: render(v.error, "en") } : {}) });

export class SettingsDesk {
  /** Durable Object が入れ替わると数え直す */
  private minute = { at: 0, calls: 0 };
  constructor(
    private readonly source: SettingsSource,
    private readonly changes: Changes,
  ) {}

  async call(from: EgressFrom, tool: string, args: unknown): Promise<ToolResult> {
    if (!fromSettingsUnit(from)) return { ok: false, error: NOT_THE_SETTINGS_CHAT };
    const now = Date.now();
    if (now - this.minute.at >= 60_000) this.minute = { at: now, calls: 0 };
    if (++this.minute.calls > CALLS_PER_MINUTE) return { ok: false, error: `action app: too many calls to the settings tools (${CALLS_PER_MINUTE} a minute). Wait a minute and try again.` };
    if (tool === "get_settings") return { ok: true, value: await this.settings() };
    if (tool === "list_mcp_servers") return { ok: true, value: { servers: (await this.source.servers()).map((s) => ({ ...s, url: withoutQuery(s.url) })), changeOn: PAGE } };
    if (tool === "get_credentials") return { ok: true, value: await this.credentials() };
    if (tool === "get_status") return { ok: true, value: publicStatus(await this.source.status(), await this.source.model()) };
    if (isProposeTool(tool)) {
      const r = await this.changes.propose(tool, args);
      return r.ok ? { ok: true, value: { ...changeValue(r.view), approveAt: r.view.path, next: NEXT } } : { ok: false, error: `action app: ${render(r.error, "en")}.` };
    }
    if (tool === "get_change") {
      const id = typeof args === "object" && args !== null ? (args as { id?: unknown }).id : null;
      const v = typeof id === "string" ? await this.changes.view(id) : null;
      return v ? { ok: true, value: changeValue(v) } : { ok: false, error: `action app: ${render({ code: "change_not_found" }, "en")}.` };
    }
    return { ok: false, error: `action app: the settings tools have no tool named "${tool.slice(0, 64)}".` };
  }

  private async settings() {
    const [l, chosen] = await Promise.all([this.source.limits(), this.source.model()]);
    const caps = raiseCaps(l.file);
    return {
      limits: Object.fromEntries(LIMIT_KEYS.map((k) => [k, { value: l.values[k], configFile: l.file[k], setOnPage: l.saved.includes(k), min: l.range[k].min, max: l.range[k].max, chatCanRaiseTo: caps[k] }])),
      containers: { max: this.source.containers, changeIn: "action.config.json (limits.containers), then deploy again" },
      disabled: l.disabled,
      defaultModel: { model: chosen ?? DEFAULT_MODEL, chosenOnPage: chosen !== null, choices: [...MODEL_CHOICES] },
      changeOn: PAGE,
    };
  }

  private async credentials() {
    const c = await this.source.credentials();
    return { ...c, values: "never returned", changeOn: PAGE };
  }
}
