// t3 の画面のファイルを、コンテナからでなく Worker の Assets から返すための一覧と headers（GHSA-78gf）。
// コンテナの中の node は、t3 の画面のファイルを書き換えられ、3780番に別のサーバも立てられる。画面をコンテナから返すと、
// その script が /yonabe と同じ origin で動く。一覧は container/t3-client.json（scripts/t3-client.ts が作る）
import lock from "../container/t3-client.json" with { type: "json" };

export type T3ClientLock = { version: string; archive: string; sha256: string; files: [path: string, sha256: string, immutable: 0 | 1][] };

/** Assets の中の置き場。public/_t3/ に置き、要求の道の前に足して読む */
export const T3_CLIENT_DIR = "/_t3";

export type T3File = { path: string; html: boolean; immutable: boolean };
const FILES = new Map<string, T3File>(
  (lock as T3ClientLock).files
    .filter(([p]) => !p.startsWith(".vite/"))
    .map(([p, , immutable]) => [`/${p}`, { path: `/${p}`, html: p.endsWith(".html"), immutable: immutable === 1 }]),
);
export const INDEX: T3File = FILES.get("/index.html")!;
export const t3Version = (lock as T3ClientLock).version;

export const t3File = (pathname: string): T3File | null => FILES.get(pathname) ?? null;

/**
 * t3 のサーバが自分で答える道。t3 0.1.16 で、ほかの道には index.html を返すことを測った（docs/10 の「画面を Worker が返す」）。
 * この外の道はコンテナへ送らない。漏れた道は t3 の機能が止まるだけで、コンテナの答えが画面として出ることはない
 */
const SERVER = /^\/(?:api\/|ws(?:\/|$)|\.well-known\/|mcp(?:\/|$)|oauth\/)/;
export const isServerPath = (pathname: string) => SERVER.test(pathname);

/**
 * コンテナの答えに足す CSP。allow-same-origin を付けないので、文書の origin は null になり、/yonabe/api への書き込みは
 * middleware の crossOrigin が断る。語は t3 が自分の HTML の添付に付けるものと同じで、t3 の方針より緩めない
 */
export const CONTAINER_SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-downloads";

/**
 * コンテナの答えのリダイレクトの行き先として残すか。307 と 308 は、ブラウザが同じ method と本文で、同じ origin のまま送り直す。
 * 行き先が /yonabe/api/ なら、本物の画面の fetch が crossOrigin を通って書き込む。/api/runs と /api/mcp は t3 でなく Worker の口なので、同じく外す。
 * 別の origin を経た送り直しは Origin が null になるので残す
 */
export function keptLocation(location: string, requestUrl: string, workerRoute: (pathname: string) => boolean): boolean {
  if (!URL.canParse(location, requestUrl)) return false;
  const to = new URL(location, requestUrl);
  return to.origin !== new URL(requestUrl).origin || (isServerPath(to.pathname) && !workerRoute(to.pathname));
}

/** 同じ origin の画面が、コンテナの答えを script や style として読む要求。CSP の sandbox は文書にしか効かないので、中継の手前で断る */
const CODE_DESTS = new Set(["script", "worker", "sharedworker", "serviceworker", "style", "audioworklet", "paintworklet", "xslt"]);
export const loadsAsCode = (req: Request) => req.headers.get("sec-fetch-site") === "same-origin" && CODE_DESTS.has(req.headers.get("sec-fetch-dest") ?? "");

/** 画面の移動か。t3 のサーバと同じく、道が無ければ index.html を返す */
export function isNavigation(req: Request): boolean {
  if (req.method !== "GET") return false;
  const dest = req.headers.get("sec-fetch-dest");
  if (dest !== null) return dest === "document" || dest === "iframe" || dest === "frame";
  return (req.headers.get("accept") ?? "").includes("text/html");
}

/** 直す前にコンテナが書き換えた immutable の JS が、ブラウザのキャッシュに残っていれば消す。消したことを Cookie で覚え、1回だけ送る */
export const CACHE_CLEARED_COOKIE = "yonabe-cache-cleared";
const CACHE_CLEARED = "ghsa-78gf";
const cacheCleared = (req: Request) =>
  (req.headers.get("cookie") ?? "")
    .split(";")
    .some((pair) => pair.trim() === `${CACHE_CLEARED_COOKIE}=${CACHE_CLEARED}`);

export type Assets = { fetch(path: string, headers: Headers): Promise<Response> };

/**
 * Assets のファイルを、t3 のサーバと同じ headers で返す。HTML は再検証させて枠に入れさせず、名前にハッシュの付いたファイルは長く持たせる。
 * withValidators が false なら、条件付きの要求を Assets に渡さず、ETag と Last-Modified も返さない（中身を台ごとに変えるとき）
 */
export async function t3Asset(assets: Assets, req: Request, file: T3File, withValidators: boolean): Promise<Response> {
  const ask = new Headers();
  if (withValidators) for (const h of ["if-none-match", "if-modified-since"]) if (req.headers.has(h)) ask.set(h, req.headers.get(h)!);
  const got = await assets.fetch(file.path, ask);
  if (got.status !== 200 && got.status !== 304) {
    console.error(`t3-client: ${file.path} answered ${got.status} from Assets`);
    return new Response(null, { status: 502 });
  }
  const headers = new Headers({ "x-content-type-options": "nosniff" });
  const type = got.headers.get("content-type");
  if (file.html) {
    headers.set("content-type", "text/html; charset=utf-8");
    headers.set("cache-control", "no-cache");
    headers.set("content-security-policy", "frame-ancestors 'none'");
    headers.set("x-frame-options", "DENY");
    if (!cacheCleared(req)) {
      headers.set("clear-site-data", '"cache"');
      headers.append("set-cookie", `${CACHE_CLEARED_COOKIE}=${CACHE_CLEARED}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${new URL(req.url).protocol === "https:" ? "; Secure" : ""}`);
    }
  } else {
    if (type) headers.set("content-type", type);
    headers.set("cache-control", file.immutable ? "public, max-age=31536000, immutable" : "no-cache");
  }
  if (withValidators) for (const h of ["etag", "last-modified"]) if (got.headers.has(h)) headers.set(h, got.headers.get(h)!);
  return new Response(req.method === "HEAD" ? null : got.body, { status: got.status, headers });
}
