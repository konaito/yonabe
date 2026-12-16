// 外部の MCP のサーバに OAuth でログインするための、認可サーバとのやりとり（docs/07-mcp-gateway.md の「OAuth でログインするサーバ」）。
// 応答の本文は、エラーにもログにも入れない。SDK のエラーの文には本文がそのまま入るので、code だけを取り出す
import {
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  IssuerMismatchError,
  OAuthError,
  refreshAuthorization,
  registerClient,
  RegistrationRejectedError,
  resourceUrlFromServerUrl,
  selectClientAuthMethod,
  startAuthorization,
  validateAuthorizationResponseIssuer,
  type AuthorizationServerMetadata,
  type ClientAuthMethod,
  type OAuthTokens,
} from "@modelcontextprotocol/client";
import { CLIENT_INFO, readText } from "./mcp-gateway";
import { parseUrl } from "./mcp-servers";
import { AppError, msg, type Msg } from "./messages";

export type AuthServer = Pick<
  AuthorizationServerMetadata,
  | "issuer"
  | "authorization_endpoint"
  | "token_endpoint"
  | "registration_endpoint"
  | "response_types_supported"
  | "grant_types_supported"
  | "code_challenge_methods_supported"
  | "token_endpoint_auth_methods_supported"
  | "authorization_response_iss_parameter_supported"
> & { revocation_endpoint?: string };

export type OAuthTarget = { server: AuthServer; resource: string; scope: string | null };

/** from は、client id の出どころ。registered は Yonabe が登録したもの、pasted はサービスの側で作って画面に貼ったもの（Gmail など） */
export type OAuthClient = { from: "registered" | "pasted"; id: string; secret: string | null; method: ClientAuthMethod; redirectUri: string; expiresAt: number | null };

export type Tokens = { access: string; refresh: string | null; renewAt: number | null; expiresAt: number | null };

const TIMEOUT_MS = 20_000;
const MAX_BODY = 256 * 1024;
const RENEW_EARLY_MS = 5 * 60_000;
const MIN_RENEW_MS = 30_000;
const NO_BODY = new Set([204, 205, 304]);
/**
 * 認可サーバごとに、同意の URL に足す値。Google は access_type=offline のときだけ refresh token を返し、
 * 2回目からの許可でも返させるには prompt=consent も要る（developers.google.com/identity/protocols/oauth2/web-server）
 */
const AUTHORIZE_EXTRA: Record<string, Record<string, string>> = { "https://accounts.google.com": { access_type: "offline", prompt: "consent" } };
/** 同じ要求を送り直しても通らないもの（RFC 6749 の 5.2、RFC 8707 の 2） */
const FINAL = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "unsupported_grant_type", "invalid_request", "invalid_scope", "invalid_target", "access_denied"]);

const isPublic = (url: unknown) => typeof parseUrl(url) === "string";
export const errorCode = (v: unknown) => (typeof v === "string" && /^[a-z0-9_.-]{1,60}$/i.test(v) ? v : "unknown_error");

function connection(send: typeof fetch) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const unreachable = () => {
    throw new AppError(msg("mcp_oauth_unreachable"));
  };
  const raw = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    if (!isPublic(url)) throw new AppError(msg("mcp_oauth_url_refused"));
    const headers = new Headers(init.headers);
    headers.set("user-agent", "yonabe");
    return Promise.resolve(send(url, { ...init, headers, redirect: "manual", signal })).catch(unreachable);
  };
  const net = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const r = await raw(input, init);
    const text = await readText(r.body, MAX_BODY).catch(unreachable);
    if (text === null) throw new AppError(msg("mcp_oauth_unreadable"));
    return new Response(NO_BODY.has(r.status) ? null : text, { status: r.status, headers: r.headers });
  };
  return { raw, net };
}

const failureOf = (e: unknown, otherwise: Msg): AppError => (e instanceof AppError ? e : new AppError(otherwise));

async function askChallenge(url: string, send: typeof fetch) {
  const r = await connection(send).raw(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: CLIENT_INFO } }),
  });
  await r.body?.cancel();
  return r.status === 401 ? extractWWWAuthenticateParams(r) : {};
}

function pick(m: AuthorizationServerMetadata): AuthServer {
  const revocation = (m as { revocation_endpoint?: unknown }).revocation_endpoint;
  return {
    issuer: m.issuer,
    authorization_endpoint: m.authorization_endpoint,
    token_endpoint: m.token_endpoint,
    registration_endpoint: m.registration_endpoint,
    response_types_supported: m.response_types_supported,
    grant_types_supported: m.grant_types_supported,
    code_challenge_methods_supported: m.code_challenge_methods_supported,
    token_endpoint_auth_methods_supported: m.token_endpoint_auth_methods_supported,
    authorization_response_iss_parameter_supported: m.authorization_response_iss_parameter_supported,
    ...(typeof revocation === "string" ? { revocation_endpoint: revocation } : {}),
  };
}

/** scope を渡すと、401 の応答と保護リソースの文書が挙げる値の代わりに使う */
export async function discover(url: string, send: typeof fetch, scope: string | null = null): Promise<OAuthTarget> {
  const unsupported = msg("mcp_oauth_unsupported");
  try {
    const challenge = await askChallenge(url, send);
    const { net } = connection(send);
    const described = await discoverOAuthProtectedResourceMetadata(url, { resourceMetadataUrl: challenge.resourceMetadataUrl }, net).catch((e) => {
      if (e instanceof AppError) throw e;
      return null;
    });
    if (described && !checkResourceAllowed({ requestedResource: url, configuredResource: described.resource })) throw new AppError(unsupported);
    const found = await discoverAuthorizationServerMetadata(described?.authorization_servers?.[0] ?? new URL(url).origin, { fetchFn: net });
    if (!found?.response_types_supported.includes("code") || !found.code_challenge_methods_supported?.includes("S256")) throw new AppError(unsupported);
    const server = pick(found);
    for (const endpoint of [server.authorization_endpoint, server.token_endpoint, server.registration_endpoint, server.revocation_endpoint])
      if (endpoint !== undefined && !isPublic(endpoint)) throw new AppError(msg("mcp_oauth_url_refused"));
    const asked = scope ?? challenge.scope ?? described?.scopes_supported?.join(" ");
    const withOffline = asked && found.scopes_supported?.includes("offline_access") && !asked.split(" ").includes("offline_access") ? `${asked} offline_access` : asked;
    return { server, resource: described?.resource ?? resourceUrlFromServerUrl(url).href, scope: withOffline || null };
  } catch (e) {
    throw failureOf(e, unsupported);
  }
}

/** 指定が無いときの既定は client_secret_basic（RFC 8414 の 2） */
const preferredMethod = (supported: string[] = ["client_secret_basic"]): ClientAuthMethod =>
  supported.includes("none") ? "none" : supported.includes("client_secret_basic") ? "client_secret_basic" : "client_secret_post";

export async function register({ server, scope }: OAuthTarget, redirectUri: string, send: typeof fetch): Promise<OAuthClient> {
  if (!server.registration_endpoint) throw new AppError(msg("mcp_oauth_no_registration"));
  const supported = server.token_endpoint_auth_methods_supported;
  try {
    const made = await registerClient(server.issuer, {
      metadata: server,
      clientMetadata: {
        client_name: "Yonabe",
        redirect_uris: [redirectUri],
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"].filter((g) => server.grant_types_supported?.includes(g) ?? true),
        token_endpoint_auth_method: preferredMethod(supported),
        application_type: redirectUri.startsWith("https:") ? "web" : "native",
        ...(scope ? { scope } : {}),
      },
      fetchFn: connection(send).net,
    });
    const expires = made.client_secret_expires_at;
    return {
      from: "registered",
      id: made.client_id,
      secret: made.client_secret ?? null,
      method: selectClientAuthMethod(made, supported ?? []),
      redirectUri,
      expiresAt: expires ? expires * 1000 : null,
    };
  } catch (e) {
    throw failureOf(e, e instanceof RegistrationRejectedError ? msg("mcp_oauth_registration_refused", { status: e.status }) : msg("mcp_oauth_unreadable"));
  }
}

/** secret を貼ったクライアントは、none を選ばない。指定が無いときの既定は client_secret_basic（RFC 8414 の 2） */
export function pasted({ server }: OAuthTarget, c: { id: string; secret: string }, redirectUri: string): OAuthClient {
  const supported = server.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
  const method = supported.includes("client_secret_basic") ? "client_secret_basic" : supported.includes("client_secret_post") ? "client_secret_post" : null;
  if (!method) throw new AppError(msg("mcp_oauth_unsupported"));
  return { from: "pasted", id: c.id, secret: c.secret, method, redirectUri, expiresAt: null };
}

const info = (c: OAuthClient) => ({ client_id: c.id, ...(c.secret === null ? {} : { client_secret: c.secret }), token_endpoint_auth_method: c.method });

export async function authorizeUrl(t: OAuthTarget, client: OAuthClient, state: string): Promise<{ url: string; verifier: string }> {
  const r = await startAuthorization(t.server.issuer, {
    metadata: t.server,
    clientInformation: info(client),
    redirectUrl: client.redirectUri,
    scope: t.scope ?? undefined,
    state,
    resource: t.resource,
  });
  for (const [k, v] of Object.entries(AUTHORIZE_EXTRA[t.server.issuer] ?? {})) r.authorizationUrl.searchParams.set(k, v);
  return { url: r.authorizationUrl.href, verifier: r.codeVerifier };
}

function tokensOf(t: OAuthTokens): Tokens {
  if (!/^bearer$/i.test(t.token_type) || !/^[\x21\x23-\x5b\x5d-\x7e]{8,16384}$/.test(t.access_token)) throw new AppError(msg("mcp_oauth_unreadable"));
  const life = t.expires_in !== undefined && t.expires_in > 0 ? t.expires_in * 1000 : null;
  const now = Date.now();
  return {
    access: t.access_token,
    refresh: t.refresh_token || null,
    expiresAt: life === null ? null : now + life,
    renewAt: life === null ? null : now + Math.max(life - Math.min(RENEW_EARLY_MS, life / 2), MIN_RENEW_MS),
  };
}

/** エラーの応答も、発行者を確かめてから読む（MCP の認可の仕様 2026-07-28） */
export function checkIssuer(server: AuthServer, iss: string | null): void {
  try {
    validateAuthorizationResponseIssuer({ iss: iss ?? undefined, expectedIssuer: server.issuer, issParameterSupported: server.authorization_response_iss_parameter_supported === true });
  } catch (e) {
    throw e instanceof IssuerMismatchError ? new AppError(msg("mcp_oauth_issuer_mismatch")) : e;
  }
}

export async function exchange(t: OAuthTarget, client: OAuthClient, p: { code: string; verifier: string; iss: string | null }, send: typeof fetch): Promise<Tokens> {
  try {
    return tokensOf(
      await exchangeAuthorization(t.server.issuer, {
        metadata: t.server,
        clientInformation: info(client),
        authorizationCode: p.code,
        iss: p.iss ?? undefined,
        codeVerifier: p.verifier,
        redirectUri: client.redirectUri,
        resource: t.resource,
        fetchFn: connection(send).net,
      }),
    );
  } catch (e) {
    if (e instanceof OAuthError && e.code === "invalid_client" && client.from === "pasted") throw new AppError(msg("mcp_oauth_client_refused"));
    throw failureOf(e, e instanceof OAuthError ? msg("mcp_oauth_exchange_refused", { reason: errorCode(e.code) }) : msg("mcp_oauth_unreadable"));
  }
}

export type Refreshed = { ok: true; tokens: Tokens } | { ok: false; final: boolean; reason: string };

export async function refresh(t: OAuthTarget, client: OAuthClient, refreshToken: string, send: typeof fetch): Promise<Refreshed> {
  try {
    const r = await refreshAuthorization(t.server.issuer, { metadata: t.server, clientInformation: info(client), refreshToken, resource: t.resource, fetchFn: connection(send).net });
    return { ok: true, tokens: tokensOf(r) };
  } catch (e) {
    const reason = e instanceof OAuthError ? errorCode(e.code) : "unreachable";
    return { ok: false, final: FINAL.has(reason), reason };
  }
}

/** RFC 7009。知らないトークンにも 200 が返るので、200 は「もう使えない」という意味になる */
export async function revoke(server: AuthServer, client: OAuthClient, token: { value: string; kind: "refresh_token" | "access_token" }, send: typeof fetch): Promise<boolean> {
  if (!server.revocation_endpoint) return false;
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
  const body = new URLSearchParams({ token: token.value, token_type_hint: token.kind });
  if (client.method === "client_secret_basic" && client.secret !== null) headers.set("authorization", `Basic ${btoa(`${client.id}:${client.secret}`)}`);
  else {
    body.set("client_id", client.id);
    if (client.method === "client_secret_post" && client.secret !== null) body.set("client_secret", client.secret);
  }
  try {
    return (await connection(send).net(server.revocation_endpoint, { method: "POST", headers, body })).ok;
  } catch {
    return false;
  }
}
