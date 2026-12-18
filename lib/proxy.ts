import { isMcpPath, isRunsPath } from "./access";
// t3 への中継で、ヘッダーをどう書き換えるか
const DROP = /^(cf-|x-forwarded-|x-real-ip$|true-client-ip$|cookie$|host$|origin$|referer$|authorization$|x-void-)/i;

/**
 * 別のサイトのページからの要求か。Access の Cookie はブラウザが付けるので、Origin を見ないと
 * よそのページから WebSocket や POST を送れてしまう
 */
export function crossOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin) return origin !== new URL(req.url).origin;
  const safe = (req.method === "GET" || req.method === "HEAD") && !isWebSocket(req);
  return !safe;
}

/**
 * t3 へ中継してよい道か。/api/runs と /api/mcp の下は Yonabe の API だけのもので、t3 へは流さない。
 * /api/runs の Access アプリのサービストークンは /api/runs の下に通るので、決めていない道や method が
 * 中継に落ちると、サービストークンで t3 に届いてしまう
 */
export const relayable = (pathname: string) => !isRunsPath(pathname) && !isMcpPath(pathname);

/**
 * MCP の要求を、別のサイトのページが送ったか。MCP のクライアントはサーバや CLI から Origin なしで送るので、Origin が無いものは通す。
 * ブラウザは別のサイトへの POST に Origin を必ず付けるので、本人の Cookie を使わせる攻撃はここで止まる
 */
export const foreignOrigin = (req: Request) => {
  const origin = req.headers.get("origin");
  return origin !== null && origin !== new URL(req.url).origin;
};

export const isWebSocket = (req: Request) => req.headers.get("upgrade")?.toLowerCase() === "websocket";

/** Access の JWT や Cookie をコンテナへ渡さず、t3 の bearer を付ける */
export function upstreamRequest(req: Request, bearer: string): Request {
  const u = new URL(req.url);
  const headers = new Headers();
  req.headers.forEach((v, k) => {
    if (!DROP.test(k)) headers.set(k, v);
  });
  headers.set("authorization", `Bearer ${bearer}`);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(`http://localhost:3780${u.pathname}${u.search}`, {
    method: req.method,
    headers,
    redirect: "manual",
    ...(hasBody ? { body: req.body, duplex: "half" } : {}),
  } as RequestInit);
}

/**
 * コンテナの応答から外す見出し。t3 の Cookie はブラウザに置かず、CORS の * も外す。
 * service-worker-allowed は Service Worker の scope を台本の置き場より広げ、clear-site-data は本人の t3 の下書きや Access の Cookie を消せる。t3 はどちらも返さない
 */
export const DROPPED_FROM_CONTAINER = ["set-cookie", "access-control-allow-origin", "access-control-expose-headers", "keep-alive", "connection", "service-worker-allowed", "clear-site-data"];

export function downstreamResponse(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const h of DROPPED_FROM_CONTAINER) headers.delete(h);
  // 別のサイトの枠に埋めさせない。t3 は PDF の表示などで同じ origin の道を iframe で開くので、'none' にしない。t3 が付けた方針は弱めない
  headers.append("content-security-policy", "frame-ancestors 'self'");
  if (!headers.has("x-frame-options")) headers.set("x-frame-options", "SAMEORIGIN");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
