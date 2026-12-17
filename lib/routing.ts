// ブラウザの要求を、どのコンテナの t3 へ送るかを決める。見分けるのは t3 の environmentId（会話の URL の1つ目の区切り）。
// まだどこからも呼ばない。コンテナが会話ごとに分かれたら routes/[...path].ts から使う
import source from "../client/environment.js?raw";
import { isWebSocket } from "./proxy";

export const ENV_QUERY = "yonabe-env";
export const ENV_HEADER = "x-yonabe-env";
export const ENV_COOKIE = "yonabe-env";
const ENV_STORE = "yonabe-env";

/** t3 が初めて起動したときに作る UUID。形をゆるめると、/settings/… や /draft/… まで environmentId に見える */
const ENV_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const isEnvironmentId = (v: string) => ENV_ID.test(v);

type Explicit = "query" | "header" | "path";
export type Route =
  | { to: "container"; env: string; by: Explicit | "referer" | "cookie" }
  | { to: "entry" }
  /** 名指しされたコンテナが一覧に無い。env が null なら、値の形が違う */
  | { to: "missing"; env: string | null; by: Explicit };

const envInPath = (pathname: string): string | null => {
  const [, first, second] = pathname.split("/");
  const env = first === "threads" ? second : first;
  return env && ENV_ID.test(env) ? env : null;
};

function envInReferer(req: Request): string | null {
  const referer = req.headers.get("referer");
  if (!referer || !URL.canParse(referer)) return null;
  const from = new URL(referer);
  return from.host === new URL(req.url).host ? envInPath(from.pathname) : null;
}

const envsInCookie = (req: Request): string[] =>
  (req.headers.get("cookie") ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${ENV_COOKIE}=`))
    .map((pair) => pair.slice(ENV_COOKIE.length + 1))
    .filter((env) => ENV_ID.test(env));

/** known は、いまあるコンテナの environmentId。入口のコンテナの分も入れる */
export function route(req: Request, known: { has(env: string): boolean }): Route {
  const url = new URL(req.url);
  const ws = isWebSocket(req);
  const marks = ws ? url.searchParams.getAll(ENV_QUERY) : [req.headers.get(ENV_HEADER)].filter((v) => v !== null);
  if (marks.length) {
    const by = ws ? "query" : "header";
    const env = marks.length === 1 && ENV_ID.test(marks[0]) ? marks[0] : null;
    return env && known.has(env) ? { to: "container", env, by } : { to: "missing", env, by };
  }
  const named = envInPath(url.pathname);
  if (named) return known.has(named) ? { to: "container", env: named, by: "path" } : { to: "missing", env: named, by: "path" };

  const referer = [{ env: envInReferer(req), by: "referer" as const }];
  const cookie = envsInCookie(req).map((env) => ({ env, by: "cookie" as const }));
  // ブラウザの再読み込みは、ページを初めて開いたときの Referer を送る。その後に画面の中で移った先は入らず、前のコンテナの会話が残る
  const pageLoad = req.headers.get("sec-fetch-dest") === "document";
  for (const { env, by } of pageLoad ? [...cookie, ...referer] : [...referer, ...cookie]) if (env && known.has(env)) return { to: "container", env, by };
  return { to: "entry" };
}

/** スクリプトが付けた印を、t3 へ渡す前に外す。Cookie と Referer は upstreamRequest が落とす */
export function withoutMark(req: Request): Request {
  const url = new URL(req.url);
  const pairs = url.search.slice(1).split("&");
  const kept = pairs.filter((pair) => !new URLSearchParams(pair).has(ENV_QUERY));
  if (kept.length === pairs.length && !req.headers.has(ENV_HEADER)) return req;
  if (kept.length < pairs.length) url.search = kept.join("&");
  const out = new Request(url.href, req);
  out.headers.delete(ENV_HEADER);
  return out;
}

const embed = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

/** named は、URL の道が environmentId を名指ししているとき true。そのときは、タブの控えと違っても読み込み直さない */
export function environmentScript(env: string, named: boolean): string {
  if (!ENV_ID.test(env)) throw new Error("not an environmentId");
  const on = { env, named, form: ENV_ID.source, query: ENV_QUERY, header: ENV_HEADER, cookie: ENV_COOKIE, store: ENV_STORE };
  return `(() => {\n${source}\npinEnvironment(window, ${embed(on)});\n})();`;
}

/** t3 のアプリの画面の応答（lib/chat-script.ts の isAppPage）に、Cookie と、t3 より先に動くスクリプトを足す */
export function withEnvironment(req: Request, res: Response, env: string): Response {
  const url = new URL(req.url);
  const script = `<script>${environmentScript(env, envInPath(url.pathname) === env)}</script>`;
  const headers = new Headers(res.headers);
  // 中身がコンテナごとに変わる。t3 の版が同じだと ETag も同じで、304 が返ると別のコンテナの画面が使われる
  for (const h of ["content-length", "etag", "last-modified"]) headers.delete(h);
  headers.append("set-cookie", `${ENV_COOKIE}=${env}; Path=/; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`);
  return new HTMLRewriter().on("head", { element: (e) => void e.prepend(script, { html: true }) }).transform(new Response(res.body, { status: res.status, statusText: res.statusText, headers }));
}
