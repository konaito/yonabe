// t3 の画面、API、WebSocket を、environmentId で決めたコンテナへそのまま中継する（#58、docs/10 の「画面の振り分け」）。
// 止まっている台も、止めている途中の台も起こさない。起こすのは人が押す POST だけ（durable-objects/workspace.ts の openUnit）
import { isAppPage, withChatScript } from "./chat-script";
import type { MAIN_CONTAINER } from "./container";
import type { Environments } from "./fleet";
import { errorBody, msg, render, type Lang } from "./messages";
import { downstreamResponse, isWebSocket, upstreamRequest } from "./proxy";
import { route, withEnvironment, withoutMark } from "./routing";
import { missingPage, unitPage } from "./unit-page";

// lib/container.ts を値で読むと void/sandbox まで読み込まれ、Workers の外の scripts/routing-relay.ts から使えない
const MAIN: typeof MAIN_CONTAINER = "main";

type Sandbox = { running(): Promise<boolean>; fetch(port: number, req: Request): Promise<Response> };
/** 台帳が中継に渡すもの。main が止まっていても、台へ送るための値は返す。starting は main のコンテナを起こしている途中 */
export type RelayInfo = { main: { bearer: string } | null; environments: Environments; up: string[]; starting?: boolean };
export type RelayDeps = {
  lang: Lang;
  ledger: { relayInfo(): Promise<RelayInfo>; suspect(): Promise<void> };
  unit(id: string): { unitAccess(): Promise<{ bearer: string } | null>; unitSuspect(): Promise<void> };
  sandbox(id: string): Promise<Sandbox>;
};

/** main 以外の台が一度でも environmentId を控えた導入でだけ振り分ける。ほかは今までどおり全部を main へ送り、応答も変えない */
export const routingOn = (envs: Environments) => Object.values(envs).some((id) => id !== MAIN);
const envOf = (envs: Environments, id: string) => Object.keys(envs).find((env) => envs[env] === id) ?? null;

/** pin は、t3 の画面に足すスクリプトとCookieが指す environmentId。null なら足さない。named は、道か目印が main の environmentId を名指ししたとき */
export type Plan = { to: "main"; pin: string | null; named?: true } | { to: "unit"; id: string; env: string } | { to: "missing" };
export function plan(req: Request, envs: Environments): Plan {
  if (!routingOn(envs)) return { to: "main", pin: null };
  const main = envOf(envs, MAIN);
  const r = route(req, { has: (env) => Object.hasOwn(envs, env) });
  if (r.to === "entry") return { to: "main", pin: main };
  // main の environmentId を読めなかった起動（#2、#44）では、名指しの id が main のものかを見分けられない
  if (r.to === "missing") return main ? { to: "missing" } : { to: "main", pin: null };
  const id = envs[r.env];
  if (id !== MAIN) return { to: "unit", id, env: r.env };
  return r.by === "referer" || r.by === "cookie" ? { to: "main", pin: r.env } : { to: "main", pin: r.env, named: true };
}

const wantsPage = (req: Request) => req.method === "GET" && !isWebSocket(req) && (req.headers.get("accept") ?? "").includes("text/html");
const text = (body: string, status: number) => new Response(body, { status, headers: { "content-type": "text/plain; charset=UTF-8" } });

/** 会話を名指しした画面は、台と同じ待つ画面にする。台の会話から戻る先は main の会話で、/yonabe へ移すと会話を見失う（#63） */
function mainDown(req: Request, p: Extract<Plan, { to: "main" }>, starting: boolean, lang: Lang) {
  if (p.named && p.pin) return unitDown(req, p.pin, starting ? "starting" : "stopped", lang);
  if (wantsPage(req)) return new Response(null, { status: 302, headers: { location: "/yonabe" } });
  return text(render(msg("stopped"), lang), 503);
}
const unitDown = (req: Request, env: string, phase: "stopped" | "starting", lang: Lang) => (wantsPage(req) ? unitPage(env, phase, lang) : text(render(msg("stopped"), lang), 503));
const missing = (req: Request, lang: Lang) => (wantsPage(req) ? missingPage(lang) : Response.json(errorBody(msg("environment_not_found"), lang), { status: 404 }));

async function forward(req: Request, sandbox: Sandbox, bearer: string, pin: string | null, lang: Lang, suspect: () => Promise<void>): Promise<Response> {
  try {
    const res = await sandbox.fetch(3780, upstreamRequest(withoutMark(req), bearer));
    if (res.status === 101) return res;
    const out = downstreamResponse(res);
    if (!isAppPage(req, res)) return out;
    // withEnvironment は downstreamResponse の後。先に呼ぶと、足した Cookie が落ちる
    return withChatScript(pin ? withEnvironment(req, out, pin) : out, lang);
  } catch (e) {
    console.error(`relay: ${e instanceof Error ? e.message : e}`);
    await suspect();
    return text(render(msg("container_unreachable"), lang), 502);
  }
}

export async function relay(req: Request, d: RelayDeps): Promise<Response> {
  const info = await d.ledger.relayInfo();
  const p = plan(req, info.environments);
  if (p.to === "missing") return missing(req, d.lang);
  if (p.to === "main") {
    if (!info.main) return mainDown(req, p, info.starting === true, d.lang);
    const sandbox = await d.sandbox(MAIN);
    // sandbox.fetch は止まったコンテナを起こしてしまうので、先に確かめる
    if (!(await sandbox.running())) {
      await d.ledger.suspect();
      return mainDown(req, p, true, d.lang);
    }
    return forward(req, sandbox, info.main.bearer, p.pin, d.lang, () => d.ledger.suspect());
  }
  // 台帳が数えていない台は止まり終えている。台の Durable Object を呼ばずに断り、開いたままのタブのつなぎ直しで呼び続けない
  if (!info.up.includes(p.id)) return unitDown(req, p.env, "stopped", d.lang);
  const unit = d.unit(p.id);
  const access = await unit.unitAccess();
  if (!access) return unitDown(req, p.env, "starting", d.lang);
  const sandbox = await d.sandbox(p.id);
  if (!(await sandbox.running())) {
    await unit.unitSuspect();
    return unitDown(req, p.env, "starting", d.lang);
  }
  return forward(req, sandbox, access.bearer, p.env, d.lang, () => unit.unitSuspect());
}
