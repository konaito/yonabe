// t3 の画面、API、WebSocket を、コンテナへそのまま中継する。動いていなければ起こさない
import { defineHandler } from "void";
import { workspace } from "../durable-objects/workspace";
import { containerOf, MAIN_CONTAINER } from "../lib/container";
import { isAppPage, withChatScript } from "../lib/chat-script";
import { downstreamResponse, isWebSocket, relayable, upstreamRequest } from "../lib/proxy";
import { errorBody, msg, pickLang, render } from "../lib/messages";

const relay = defineHandler(async (c) => {
  const req = c.req.raw;
  const lang = pickLang(c.req.header("accept-language"));
  if (!relayable(new URL(req.url).pathname)) return c.json(errorBody(msg("no_route"), lang), 404);
  const ws = workspace();
  const access = await ws.access();
  const down = () => {
    if (req.method === "GET" && !isWebSocket(req) && (req.headers.get("accept") ?? "").includes("text/html")) return c.redirect("/yonabe", 302);
    return c.text(render(msg("stopped"), lang), 503);
  };
  if (!access) return down();
  const sandbox = await containerOf(MAIN_CONTAINER).openSandbox();
  // sandbox.fetch は止まったコンテナを起こしてしまうので、先に確かめる
  if (!(await sandbox.running())) {
    await ws.suspect();
    return down();
  }
  try {
    const res = await sandbox.fetch(3780, upstreamRequest(req, access.bearer));
    if (res.status === 101) return res;
    const out = downstreamResponse(res);
    return isAppPage(req, res) ? withChatScript(out, lang) : out;
  } catch (e) {
    console.error(`relay: ${e instanceof Error ? e.message : e}`);
    await ws.suspect();
    return c.text(render(msg("container_unreachable"), lang), 502);
  }
});

export const GET = relay;
export const POST = relay;
export const PUT = relay;
export const PATCH = relay;
export const DELETE = relay;
