// t3 の画面、API、WebSocket を、コンテナへそのまま中継する。動いていなければ起こさない
import { isAppPage, withChatScript } from "./chat-script";
import { MAIN_CONTAINER } from "./container";
import { msg, render, type Lang } from "./messages";
import { downstreamResponse, isWebSocket, upstreamRequest } from "./proxy";

type Sandbox = { running(): Promise<boolean>; fetch(port: number, req: Request): Promise<Response> };
export type RelayDeps = {
  lang: Lang;
  ledger: { access(): Promise<{ bearer: string } | null>; suspect(): Promise<void> };
  sandbox(id: string): Promise<Sandbox>;
};

const wantsPage = (req: Request) => req.method === "GET" && !isWebSocket(req) && (req.headers.get("accept") ?? "").includes("text/html");
const text = (body: string, status: number) => new Response(body, { status, headers: { "content-type": "text/plain; charset=UTF-8" } });

function mainDown(req: Request, lang: Lang) {
  if (wantsPage(req)) return new Response(null, { status: 302, headers: { location: "/yonabe" } });
  return text(render(msg("stopped"), lang), 503);
}

export async function relay(req: Request, d: RelayDeps): Promise<Response> {
  const access = await d.ledger.access();
  if (!access) return mainDown(req, d.lang);
  const sandbox = await d.sandbox(MAIN_CONTAINER);
  // sandbox.fetch は止まったコンテナを起こしてしまうので、先に確かめる
  if (!(await sandbox.running())) {
    await d.ledger.suspect();
    return mainDown(req, d.lang);
  }
  try {
    const res = await sandbox.fetch(3780, upstreamRequest(req, access.bearer));
    if (res.status === 101) return res;
    const out = downstreamResponse(res);
    return isAppPage(req, res) ? withChatScript(out, d.lang) : out;
  } catch (e) {
    console.error(`relay: ${e instanceof Error ? e.message : e}`);
    await d.ledger.suspect();
    return text(render(msg("container_unreachable"), d.lang), 502);
  }
}
