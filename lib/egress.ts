// コンテナから外へ出る HTTPS のうち、GitHub と Anthropic へのものを Worker で受け、認証を付けて送り直す。
// コンテナには値の代わりに目印（PLACEHOLDER）だけを置く。Claude Code とその Bash は、何を使っても値を読めない。
// Cloudflare の文書の「Securely inject credentials」の作り
// （developers.cloudflare.com/containers/configuration/outbound-traffic/）。
//
// 目印の付いた要求だけを差し替える。コンテナの中で本人がログインした Claude.ai や、本人が自分で渡したトークンは触らない。
// 要求の URL は、コンテナが決める Host から作られる。なので許したホストかを確かめ、送り先も自分で組み立てる。
// 転送は redirect: "manual" にし、別のホストへの転送に認証を付けない
import type { ClaudeAuth } from "./claude-auth";
import type { MAIN_CONTAINER } from "./container";
import { narrow, githubNodeRepos, type NodeRepos, type Scope } from "./egress-scope";
import { isUnitId } from "./fleet";

/** Worker の入口が中継の要求を見分ける印。外から来た要求には props が無い。前の版が起こしたコンテナも送ってくるので、値と形を変えない */
export const EGRESS_PROP = "actionEgress";
const CONTAINER_PROP = "actionContainer";
const MAIN: typeof MAIN_CONTAINER = "main";

/** 要求を出したコンテナの id。本番で Sandbox の名前を読めるかは確かめていないので、読めないときの null を残す（docs/10） */
export type EgressFrom = { container: string | null };

/** Sandbox の Durable Object が intercept に付ける props。name は Sandbox の名前で、getSandbox に渡したコンテナの id と同じ */
export const egressProps = (name: string | undefined): Record<string, unknown> => ({ [EGRESS_PROP]: 1, ...(name === undefined ? {} : { [CONTAINER_PROP]: name }) });

/** 外から来た要求なら null。ヘッダと本文はコンテナの中のプロセスが偽れるので、id は props からだけ読む */
export function egressFrom(props: unknown): EgressFrom | null {
  if (typeof props !== "object" || props === null) return null;
  const p = props as Record<string, unknown>;
  if (p[EGRESS_PROP] !== 1) return null;
  const id = p[CONTAINER_PROP];
  return { container: typeof id === "string" && (id === MAIN || isUnitId(id)) ? id : null };
}

export const EGRESS_HOSTS = ["github.com", "api.github.com", "uploads.github.com", "api.anthropic.com"] as const;
const GITHUB_HOSTS = new Set<string>(["github.com", "api.github.com", "uploads.github.com"]);

/**
 * Claude Code の形の検査を通る長さと文字にする。値ではない。
 * 頭と残りを分けて書くのは、test/no-private-values.test.ts の秘密の値の検査に当てないため
 */
export const CLAUDE_PLACEHOLDER = {
  "api-key": "sk-ant-api03-" + "action-placeholder-the-worker-adds-the-real-key-0000000000",
  "setup-token": "sk-ant-oat01-" + "action-placeholder-the-worker-adds-the-real-token-000000000",
} as const;

/** GitHub の目印。預かったトークンの owner を入れ、Worker がその owner のものを選ぶ。owner を決めないものは _any */
export const githubPlaceholder = (owner: string | null) => `action-github-placeholder-${owner?.toLowerCase() ?? "_any"}`;
const GITHUB_PLACEHOLDER = /^action-github-placeholder-(_any|[a-z0-9][a-z0-9-]{0,38})$/;

/** コンテナに渡す Claude の環境変数。値の代わりに目印を入れる */
export const claudePlaceholderEnv = (a: Pick<ClaudeAuth, "kind"> | null): Record<string, string> =>
  !a ? {} : a.kind === "setup-token" ? { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_PLACEHOLDER["setup-token"] } : { ANTHROPIC_API_KEY: CLAUDE_PLACEHOLDER["api-key"] };

/**
 * 値を預けたときに t3 を起こす exec に渡す環境変数。目印と、目印で呼ぶと Worker が断る要求を Claude Code に送らせない設定。
 * 断る道の機能はもともと動かないので、止めても使える機能は変わらない。/login した人には渡さない（docs/03）
 */
export const claudeLaunchEnv = (a: Pick<ClaudeAuth, "kind"> | null): Record<string, string> =>
  !a ? {} : { ...claudePlaceholderEnv(a), DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_ARTIFACT: "1" };

// 預かった Claude の値を付ける method と道。ここに無い道で目印を使う要求は断り、コンテナのコマンドが預かった値で
// 推論のほかの API（claude.ai のコネクタの一覧、ファイル、組織の管理など）に届かないようにする。
// 下の2つの GET は、組織の管理者が Claude Code にかける制限を配る
// （code.claude.com/docs/en/server-managed-settings）。付けないと、その制限を外したまま動くことがある
const CLAUDE_ROUTES = new Set([
  "POST /v1/messages",
  "POST /v1/messages/count_tokens",
  "GET /api/claude_code/settings",
  "GET /api/claude_code/policy_limits",
]);
/**
 * Claude Code 2.1.347 が目印を付けて起動のたびに呼び、claudeLaunchEnv の設定では止まらない道。断った記録をログに出さない。
 * 設定で止める道（claudeLaunchEnv）とここに無い道は今までどおり出し、設定が届かなくなったときと、新しい版が呼び始めた道に気づけるようにする（docs/03）
 */
const QUIET_REFUSALS = new Set(["GET /api/claude_cli/bootstrap", "GET /api/claude_code_penguin_mode"]);
const quietRefusal = (req: Request) => {
  const url = new URL(req.url);
  if (url.protocol !== "https:" || url.hostname !== "api.anthropic.com" || url.port) return false;
  return QUIET_REFUSALS.has(`${req.method} ${url.pathname}`);
};
/**
 * Messages API から MCP につなぐ機能は、mcp-client- の beta の header が無いと使えない。受け付ける beta は認証の種類で変わり、
 * setup-token では確かめられないので、mcp- で始まるものは全部断る。Claude Code 2.1.347 は推論の要求にどれも付けない（docs/03）
 */
const MCP_BETA = /(^|[,\s])mcp-/i;

export type EgressSecrets = {
  claude: ClaudeAuth | null;
  github: { owner: string | null; token: string }[];
  /** main 以外の台。github はその台の repo に使う1本だけで、値を付ける行き先を lib/egress-scope.ts で絞る */
  scope?: Scope;
};

const same = (a: string | null, b: string | null) => (a === null || b === null ? a === b : a.toLowerCase() === b.toLowerCase());

function githubToken(g: EgressSecrets["github"], owner: string): string | null {
  const find = (o: string | null) => g.find((t) => same(t.owner, o))?.token ?? null;
  return owner === "_any" ? find(null) : (find(owner) ?? find(null));
}

/** Authorization の値の目印を、tokenOf が目印の owner から選んだ値にする。目印でなければ null（触らない） */
function swapGitHubAuth(value: string, tokenOf: (owner: string) => string | null): string | null {
  const m = /^(Basic|token|Bearer)\s+(\S+)$/i.exec(value.trim());
  if (!m) return null;
  const [, scheme, cred] = m;
  if (scheme.toLowerCase() === "basic") {
    let decoded: string;
    try {
      decoded = atob(cred);
    } catch {
      return null;
    }
    const i = decoded.indexOf(":");
    if (i < 0) return null;
    const p = GITHUB_PLACEHOLDER.exec(decoded.slice(i + 1));
    const token = p && tokenOf(p[1]);
    return token ? `Basic ${btoa(`${decoded.slice(0, i)}:${token}`)}` : null;
  }
  const p = GITHUB_PLACEHOLDER.exec(cred);
  const token = p && tokenOf(p[1]);
  return token ? `${scheme} ${token}` : null;
}

/**
 * コンテナからの要求を、送り直す要求に変える。許さないものは Response（403）を返す。
 * 目印を本物に替えられなかったときは、目印を消して送る（目印のまま GitHub や Anthropic に出さない）。
 * 台（s.scope あり）の GitHub への要求は、attach を渡したときだけ、その台の1本を付ける。照合は relay が narrow で行う
 */
export function authorize(req: Request, s: EgressSecrets, attach = s.scope === undefined): Request | Response {
  const url = new URL(req.url);
  if (url.protocol !== "https:" || !(EGRESS_HOSTS as readonly string[]).includes(url.hostname) || (url.port && url.port !== "443")) {
    return new Response("action app: this host is not relayed\n", { status: 403 });
  }
  const upstream = new URL(`https://${url.hostname}${url.pathname}${url.search}`);
  const headers = new Headers(req.headers);
  if (GITHUB_HOSTS.has(url.hostname)) {
    const auth = headers.get("authorization");
    if (auth) {
      const unit = s.github[0]?.token ?? null;
      const swapped = !attach ? null : s.scope ? swapGitHubAuth(auth, () => unit) : swapGitHubAuth(auth, (owner) => githubToken(s.github, owner));
      if (swapped) headers.set("authorization", swapped);
      else if (hasGitHubPlaceholder(auth)) headers.delete("authorization");
    }
  } else {
    const key = headers.get("x-api-key") === CLAUDE_PLACEHOLDER["api-key"];
    const token = headers.get("authorization") === `Bearer ${CLAUDE_PLACEHOLDER["setup-token"]}`;
    if ((key || token) && !CLAUDE_ROUTES.has(`${req.method} ${upstream.pathname}`)) {
      return new Response("action app: the saved Claude credential is only used for model requests from Claude Code\n", { status: 403 });
    }
    if ((key || token) && MCP_BETA.test(headers.get("anthropic-beta") ?? "")) {
      return new Response("action app: MCP features of the Messages API are refused with the saved Claude credential\n", { status: 403 });
    }
    if (key) {
      if (s.claude?.kind === "api-key") headers.set("x-api-key", s.claude.value);
      else headers.delete("x-api-key");
    }
    if (token) {
      if (s.claude?.kind === "setup-token") headers.set("authorization", `Bearer ${s.claude.value}`);
      else headers.delete("authorization");
    }
  }
  return new Request(upstream, { method: req.method, headers, body: req.body, redirect: "manual" });
}

function atobIncludes(auth: string): boolean {
  const m = /^Basic\s+(\S+)$/i.exec(auth.trim());
  if (!m) return false;
  try {
    return atob(m[1]).includes("action-github-placeholder-");
  } catch {
    return false;
  }
}
const hasGitHubPlaceholder = (auth: string) => auth.includes("action-github-placeholder-") || atobIncludes(auth);

// repo と organization の設定を変える操作。コンテナの中の歯止め（container/hooks/guard.mjs の API_SETTINGS と graphqlBlocked）と
// 同じ範囲を、回り道のできない Worker でも断る。ブランチの保護と ruleset をコンテナの中から外せないので、GitHub の側の保護が効き続ける。
// マージと ref の書き換えは、本人が t3 の画面から使うので、ここでは断らない（docs/03）
const SETTINGS_PATH =
  /^\/repos\/[^/]+\/[^/]+\/?$|^\/repos\/[^/]+\/[^/]+\/(collaborators|hooks|rulesets|secrets|environments|actions\/(permissions|variables|runners|secrets)|keys|invitations|transfer|vulnerability-alerts|automated-security-fixes|private-vulnerability-reporting|pages|teams|properties|autolinks|dependabot|codespaces|interaction-limits|rename|immutable-releases|code-scanning\/default-setup|branches\/.+\/protection)\b|^\/orgs\/|^\/teams\/|^\/enterprises\/|^\/user\/(keys|gpg_keys|ssh_signing_keys)\b|^\/authorizations\b/;
const SETTINGS_MUTATION = new RegExp(
  "\\b(" +
    [
      "updateRepository", "archiveRepository", "unarchiveRepository", "transferRepository", "deleteRepository",
      "(create|update|delete)BranchProtectionRule", "(create|update|delete)RepositoryRuleset", "updateRepositoryWebCommitSignoffSetting",
      "(add|update|remove)RepositoryCollaborator", "updateTeamsRepository", "(create|update|delete)Environment",
    ].join("|") +
    ")\\b",
);

/** repo の設定を変える要求なら、断る理由を返す。GraphQL は本文を読むので、読んだ本文も返す */
export async function settingsChange(req: Request): Promise<{ refuse: boolean; body?: string }> {
  const url = new URL(req.url);
  if (url.hostname !== "api.github.com" || req.method === "GET" || req.method === "HEAD") return { refuse: false };
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).replace(/\/{2,}/g, "/").toLowerCase();
  } catch {
    return { refuse: true };
  }
  if (path === "/graphql" || path === "/graphql/") {
    // JSON の \u エスケープで名前を隠せるので、生の本文でなく query の文字列を見る。読めない本文は送らない
    if (req.headers.get("content-encoding")) return { refuse: true };
    const body = await req.text();
    let query: unknown;
    try {
      query = (JSON.parse(body) as { query?: unknown }).query;
    } catch {
      return { refuse: true };
    }
    return { refuse: typeof query !== "string" || SETTINGS_MUTATION.test(query), body };
  }
  // GitHub は /repositories/<id> と /organizations/<id> でも同じ操作を受けるので、/repos と /orgs の形にそろえてから見る
  const canonical = path.replace(/^\/repositories\/\d+(?=\/|$)/, "/repos/_/_").replace(/^\/organizations\/\d+(?=\/|$)/, "/orgs/_");
  return { refuse: SETTINGS_PATH.test(canonical) };
}

/** 中継の本体。Worker の入口が、Sandbox の Durable Object から渡した props の付いた要求だけをここへ回す */
export async function relay(
  req: Request,
  from: EgressFrom,
  secrets: (from: EgressFrom) => Promise<EgressSecrets>,
  nodeRepos: (token: string, ids: string[]) => ReturnType<NodeRepos> = githubNodeRepos,
): Promise<Response> {
  const check = await settingsChange(req);
  if (check.refuse) return new Response("action app: changing repository or organization settings from the container is refused\n", { status: 403 });
  const read = check.body === undefined ? req : new Request(req.url, { method: req.method, headers: req.headers, body: check.body });
  const s = await secrets(from);
  const url = new URL(req.url);
  const auth = GITHUB_HOSTS.has(url.hostname) ? req.headers.get("authorization") : null;
  const placeholder = auth !== null && hasGitHubPlaceholder(auth);
  let attach: boolean | undefined;
  if (s.scope && placeholder) {
    const unit = s.github[0]?.token;
    const n = await narrow(read, check.body, s.scope, (ids) => (unit ? nodeRepos(unit, ids) : Promise.reject(new Error("no token"))));
    if (n.kind !== "attach") console.warn(`egress narrowed: ${from.container} ${req.method} ${url.hostname}${n.what}`.slice(0, 200));
    if (n.kind === "refuse") return new Response(n.message, { status: 403 });
    attach = n.kind === "attach";
  }
  const next = authorize(read, s, attach);
  if (next instanceof Response) {
    if (!quietRefusal(req)) console.warn(`egress refused: ${req.method} ${url.hostname}${url.pathname}`.slice(0, 200));
    return next;
  }
  const sent = next.headers.get("authorization");
  if (from.container === null && placeholder && sent && sent !== auth) console.warn(`egress unscoped: ${req.method} ${url.hostname}${url.pathname}`.slice(0, 200));
  return fetch(next, { redirect: "manual" });
}
