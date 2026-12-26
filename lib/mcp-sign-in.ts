// OAuth でログインする MCP のサーバの、ログインの途中の控え、トークンの更新、取り消し（docs/07-mcp-gateway.md）。
// Workspace の Durable Object の中だけで動く。トークン、client secret、PKCE の verifier は box（AES-GCM）でだけ置く。
// Notion は、入れ替わる前の refresh token をもう一度使うと、ログインごと取り消す。なので更新は、サーバごとに1つしか同時に走らせない
import { open, seal } from "./crypto";
import { authorizeUrl, checkIssuer, discover, errorCode, exchange, pasted, refresh, register, revoke, type OAuthClient, type OAuthTarget, type Tokens } from "./mcp-oauth";
import { presetScope, type McpServer, type OAuthServer, type SignIn } from "./mcp-servers";
import { AppError, msg, type Msg } from "./messages";

type Kv = Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">;
type Secrets = { client: OAuthClient | null; access: string | null; refresh: string | null };
type Pending = { name: string; url: string; at: number; browser: string; redirectUri: string; target: OAuthTarget; box: string };

export type Credential = { ok: true; token: string; rev: string } | { ok: false; reason: string };
export type Callback = { state: string | null; code: string | null; iss: string | null; error: string | null; browser: string | null; redirectUri: string };
export type Signed = { name: string; url: string; target: OAuthTarget; client: OAuthClient; tokens: Tokens };

export const PENDING_MS = 10 * 60_000;
const MAX_PENDING = 20;
/** 認可サーバに届かないときと、新しいトークンも断られたときに、次の更新まで空ける時間 */
const PAUSE_MS = 60_000;
const PENDING = "mcpSignIn:";
export const serverKey = (name: string) => `mcpServer:${name}`;

const random = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const sha256 = async (s: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, "0")).join("");
export const isBrowserId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
export const newBrowserId = random;

const ended = (name: string) => `action app: the sign-in for the MCP server "${name}" has ended. The owner has to press Reconnect next to it on the action page. Trying again does not help.`;
export const refusedAgain = (name: string) => `action app: the MCP server "${name}" refused the sign-in (401) even after it was renewed. Try again in a minute. If it keeps failing, the owner can press Reconnect on the action page.`;
const gone = "action app: no such MCP server. It may have been removed on the action page.";

export class McpSignIn {
  private readonly renewing = new Map<string, Promise<Credential & { final?: boolean }>>();
  private readonly pausedUntil = new Map<string, number>();
  private readonly renewedOnRefusal = new Map<string, number>();

  constructor(
    private readonly kv: Kv,
    private readonly secret: string,
    private readonly send: typeof fetch,
  ) {}

  private async secretsOf(s: OAuthServer): Promise<Secrets> {
    return JSON.parse(await open(s.box, this.secret, "mcp-oauth")) as Secrets;
  }
  private async find(name: string): Promise<OAuthServer | null> {
    const s = await this.kv.get<McpServer>(serverKey(name));
    return s?.auth === "oauth" ? s : null;
  }

  async record({ target, client, tokens }: Pick<Signed, "target" | "client" | "tokens">): Promise<{ auth: "oauth"; box: string; signIn: SignIn }> {
    const secrets: Secrets = { client, access: tokens.access, refresh: tokens.refresh };
    return {
      auth: "oauth",
      box: await seal(JSON.stringify(secrets), this.secret, "mcp-oauth"),
      signIn: { rev: crypto.randomUUID(), state: "ok", reason: null, renewAt: tokens.renewAt, expiresAt: tokens.expiresAt, target },
    };
  }

  private async clientOf(s: OAuthServer | null, target: OAuthTarget): Promise<OAuthClient | null> {
    return s && s.signIn.target.server.issuer === target.server.issuer ? (await this.secretsOf(s)).client : null;
  }

  /** 登録し直すと前のログインが残るサービスがあるので、つなぎ直しでは、前の client をそのまま使う。貼った client は登録し直せない */
  private async clientFor(target: OAuthTarget, redirectUri: string, prev: OAuthServer | null, given: { id: string; secret: string } | null, from: OAuthServer | null): Promise<OAuthClient> {
    if (given) return pasted(target, given, redirectUri);
    const copied = await this.clientOf(from, target);
    if (copied?.from === "pasted") return { ...copied, redirectUri };
    const kept = await this.clientOf(prev, target);
    if (kept?.from === "pasted") return { ...kept, redirectUri };
    if (kept && kept.redirectUri === redirectUri && (kept.expiresAt === null || kept.expiresAt > Date.now() + PENDING_MS)) return kept;
    return register(target, redirectUri, this.send);
  }

  async start(
    p: { name: string; url: string; redirectUri: string; browser: string; client?: { id: string; secret: string } | null },
    prev: McpServer | null,
    from: McpServer | null = null,
  ): Promise<{ ok: true; authorizeUrl: string } | { ok: false; error: Msg }> {
    try {
      const target = await discover(p.url, this.send, presetScope(p.url));
      const same = (s: McpServer | null) => (s?.auth === "oauth" && s.url === p.url ? s : null);
      const client = await this.clientFor(target, p.redirectUri, same(prev), p.client ?? null, same(from));
      const state = random();
      const { url, verifier } = await authorizeUrl(target, client, state);
      const next: Pending = { name: p.name, url: p.url, at: Date.now(), browser: await sha256(p.browser), redirectUri: p.redirectUri, target, box: await seal(JSON.stringify({ client, verifier }), this.secret, "mcp-oauth") };
      const key = PENDING + (await sha256(state));
      const waiting = [...(await this.kv.list<Pending>({ prefix: PENDING }))].sort(([, a], [, b]) => b.at - a.at);
      for (const [k, v] of waiting.filter(([, v], i) => i >= MAX_PENDING - 1 || v.at + PENDING_MS <= Date.now())) await this.kv.delete(k);
      await this.kv.put(key, next);
      return { ok: true, authorizeUrl: url };
    } catch (e) {
      if (e instanceof AppError) return { ok: false, error: e.msg };
      throw e;
    }
  }

  async finish(c: Callback): Promise<({ ok: true } & Signed) | { ok: false; error: Msg }> {
    const invalid = { ok: false as const, error: msg("mcp_oauth_state_invalid") };
    if (!c.state || !isBrowserId(c.browser)) return invalid;
    const key = PENDING + (await sha256(c.state));
    const browser = await sha256(c.browser);
    const p = await this.kv.get<Pending>(key);
    if (!p) return invalid;
    await this.kv.delete(key);
    if (p.at + PENDING_MS <= Date.now() || p.browser !== browser || p.redirectUri !== c.redirectUri) return invalid;
    try {
      checkIssuer(p.target.server, c.iss);
      if (c.error === "client_user_mismatch") return { ok: false, error: msg("mcp_oauth_client_user_mismatch") };
      if (c.error !== null) return { ok: false, error: c.error === "access_denied" ? msg("mcp_oauth_denied") : msg("mcp_oauth_refused", { reason: errorCode(c.error) }) };
      if (!c.code || c.code.length > 4096) return invalid;
      const { client, verifier } = JSON.parse(await open(p.box, this.secret, "mcp-oauth")) as { client: OAuthClient; verifier: string };
      const tokens = await exchange(p.target, client, { code: c.code, verifier, iss: c.iss }, this.send);
      return { ok: true, name: p.name, url: p.url, target: p.target, client, tokens };
    } catch (e) {
      if (e instanceof AppError) return { ok: false, error: e.msg };
      throw e;
    }
  }

  private async current(s: OAuthServer): Promise<Credential> {
    const { access } = await this.secretsOf(s);
    return s.signIn.state === "ok" && access !== null ? { ok: true, token: access, rev: s.signIn.rev } : { ok: false, reason: ended(s.name) };
  }

  async credential(s: OAuthServer): Promise<Credential> {
    const { state, renewAt, expiresAt, rev } = s.signIn;
    if (state !== "ok" || renewAt === null || Date.now() < renewAt) return this.current(s);
    const r = await this.renewOnce(s.name, rev);
    if (!r.ok && !r.final && expiresAt !== null && Date.now() < expiresAt) return this.current(s);
    return r;
  }

  /** サーバが 401 を返したとき。ほかの呼び出しが先に更新していれば、そのトークンを渡す */
  async renew(name: string, rev: string): Promise<Credential> {
    const s = await this.find(name);
    if (!s) return { ok: false, reason: gone };
    if (s.signIn.rev !== rev || s.signIn.state !== "ok") return this.current(s);
    if (Date.now() < (this.renewedOnRefusal.get(name) ?? 0) + PAUSE_MS) return { ok: false, reason: refusedAgain(name) };
    const r = await this.renewOnce(name, rev);
    if (r.ok) this.renewedOnRefusal.set(name, Date.now());
    return r;
  }

  private renewOnce(name: string, rev: string) {
    const running = this.renewing.get(name);
    if (running) return running;
    const next = this.renewNow(name, rev).finally(() => this.renewing.delete(name));
    this.renewing.set(name, next);
    return next;
  }

  private async renewNow(name: string, rev: string): Promise<Credential & { final?: boolean }> {
    const s = await this.find(name);
    if (!s) return { ok: false, reason: gone, final: true };
    if (s.signIn.rev !== rev) return this.current(s);
    const later = { ok: false as const, reason: `action app: could not renew the sign-in for the MCP server "${name}", because its sign-in service did not answer. Try again in a minute.` };
    if (Date.now() < (this.pausedUntil.get(name) ?? 0)) return later;
    const old = await this.secretsOf(s);
    const r = old.client && old.refresh ? await refresh(s.signIn.target, old.client, old.refresh, this.send) : { ok: false as const, final: true, reason: "no_refresh_token" };
    if (!r.ok && !r.final) {
      this.pausedUntil.set(name, Date.now() + PAUSE_MS);
      return later;
    }
    const client = !r.ok && (r.reason === "invalid_client" || r.reason === "unauthorized_client") ? null : old.client;
    const next: Pick<OAuthServer, "box" | "signIn"> = r.ok
      ? await this.record({ target: s.signIn.target, client: old.client!, tokens: r.tokens })
      : {
          box: await seal(JSON.stringify({ client, access: null, refresh: null } satisfies Secrets), this.secret, "mcp-oauth"),
          signIn: { ...s.signIn, rev: crypto.randomUUID(), state: "reconnect", reason: r.reason, renewAt: null, expiresAt: null },
        };
    const now = await this.find(name);
    if (!now || now.signIn.rev !== rev) {
      if (r.ok && !now) await this.forget({ ...s, ...next });
      return now ? this.current(now) : { ok: false, reason: gone, final: true };
    }
    await this.kv.put(serverKey(name), { ...now, ...next });
    return r.ok ? { ok: true, token: r.tokens.access, rev: next.signIn.rev } : { ok: false, reason: ended(name), final: true };
  }

  /** サービスの側のログインを取り消す。取り消せたか。口が無いか、届かなければ false */
  async forget(s: OAuthServer): Promise<boolean> {
    const { client, access, refresh: kept } = await this.secretsOf(s);
    return this.cancel(s.signIn.target, client, { access, refresh: kept });
  }
  async cancel(target: OAuthTarget, client: OAuthClient | null, t: Pick<Secrets, "access" | "refresh">): Promise<boolean> {
    if (t.refresh === null && t.access === null) return true;
    if (!client) return false;
    return revoke(target.server, client, t.refresh !== null ? { value: t.refresh, kind: "refresh_token" } : { value: t.access!, kind: "access_token" }, this.send);
  }
  async clientId(s: OAuthServer): Promise<string | null> {
    return (await this.secretsOf(s)).client?.id ?? null;
  }
}
