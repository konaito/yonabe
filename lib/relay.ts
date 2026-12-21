// t3 の API と WebSocket を、environmentId で決めたコンテナへ中継する（#58、docs/10 の「画面の振り分け」）。
// t3 の画面のファイルはコンテナから返さず、Assets から返す。コンテナの答えは sandbox の文書にする（docs/10 の「画面を Worker が返す」）。
// 止まっている台も、止めている途中の台も起こさない。起こすのは人が押す POST だけ（durable-objects/workspace.ts の openUnit）
import { isMcpPath, isRunsPath } from "./access";
import { isAppPage, withChatScript } from "./chat-script";
import type { MAIN_CONTAINER } from "./container";
import type { Environments } from "./fleet";
import { errorBody, msg, render, type Lang } from "./messages";
import { downstreamResponse, isWebSocket, upstreamRequest } from "./proxy";
import { route, withEnvironment, withoutMark } from "./routing";
import { CONTAINER_SANDBOX, INDEX, isNavigation, keptLocation, isServerPath, loadsAsCode, t3Asset, t3File, type Assets, type T3File } from "./t3-client";
import type { Transcript } from "./transcript";
import { conversationPath, isTranscriptApi, namedConversation, readOrNull, sharePath, transcriptApi, transcriptPage, withTranscriptBar, type Conversation } from "./transcript-view";
import { missingPage, unitPage } from "./unit-page";

// lib/container.ts を値で読むと void/sandbox まで読み込まれ、Workers の外の scripts/routing-relay.ts から使えない
const MAIN: typeof MAIN_CONTAINER = "main";

type Sandbox = { running(): Promise<boolean>; fetch(port: number, req: Request): Promise<Response> };
/** 台帳が中継に渡すもの。main が止まっていても、台へ送るための値は返す。starting は main のコンテナを起こしている途中 */
export type RelayInfo = { main: { bearer: string } | null; environments: Environments; up: string[]; starting?: boolean };
export type RelayDeps = {
  lang: Lang;
  ledger: { relayInfo(): Promise<RelayInfo>; environmentView(env: string): Promise<{ phase: string } | null>; suspect(): Promise<void> };
  unit(id: string): { unitAccess(): Promise<{ bearer: string } | null>; unitSuspect(): Promise<void> };
  sandbox(id: string): Promise<Sandbox>;
  assets: Assets;
  /** 会話の写し（lib/transcript.ts）。無ければ null */
  transcript(env: string, thread: string): Promise<Transcript | null>;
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

/** 中継の答えは、t3 が付けた CSP に重ねて sandbox にする。CSP は重ねると厳しい側になるので、コンテナは外せない */
function contained(req: Request, res: Response): Response {
  const headers = new Headers(res.headers);
  const location = headers.get("location");
  if (location !== null && !keptLocation(location, req.url, (path) => isRunsPath(path) || isMcpPath(path))) headers.delete("location");
  headers.append("content-security-policy", CONTAINER_SANDBOX);
  headers.set("x-content-type-options", "nosniff");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function appPage(req: Request, assets: Assets, page: T3File, pin: string | null, lang: Lang): Promise<Response> {
  const res = await t3Asset(assets, req, page, pin === null);
  if (res.status !== 200 || !isAppPage(req)) return res;
  return withChatScript(pin ? withEnvironment(req, res, pin) : res, lang);
}

type Target = { sandbox: Sandbox; bearer: string; pin: string | null; suspect: () => Promise<void> };
async function forward(req: Request, page: T3File | null, t: Target, d: RelayDeps): Promise<Response> {
  if (page) return appPage(req, d.assets, page, t.pin, d.lang);
  try {
    const res = await t.sandbox.fetch(3780, upstreamRequest(withoutMark(req), t.bearer));
    if (res.status === 101) return res;
    return contained(req, downstreamResponse(res));
  } catch (e) {
    console.error(`relay: ${e instanceof Error ? e.message : e}`);
    await t.suspect();
    return text(render(msg("container_unreachable"), d.lang), 502);
  }
}

/**
 * コンテナへ送るのは t3 のサーバの道だけ。画面の静的なファイルと画面の移動は Assets から返し、ほかは断る。
 * page が null でなければ、行き先の台を決めて止まっていないことを確かめた後、その HTML を Assets から返す
 */
function sort(req: Request, lang: Lang): { page: T3File | null } | Response {
  const path = new URL(req.url).pathname;
  if (isServerPath(path)) return loadsAsCode(req) ? text(render(msg("relay_code_refused"), lang), 403) : { page: null };
  const file = t3File(path);
  if (file && (req.method === "HEAD" || (req.method === "GET" && !file.html))) return { page: file };
  if (isNavigation(req)) return { page: file?.html ? file : INDEX };
  return Response.json(errorBody(msg("no_route"), lang), { status: 404 });
}

const move = (location: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
const isUp = (info: RelayInfo, id: string) => (id === MAIN ? info.main !== null : info.up.includes(id));

/** 止まった会話を名指しした画面の移動なら、写しの画面へ移す。写しが無ければ null で、いまの答えのままにする */
async function toTranscript(req: Request, info: RelayInfo, d: RelayDeps): Promise<Response | null> {
  if (!isNavigation(req) || !isAppPage(req)) return null;
  const c = namedConversation(new URL(req.url).pathname);
  const id = c && Object.hasOwn(info.environments, c.env) ? info.environments[c.env] : null;
  if (!c || !id || isUp(info, id) || (id === MAIN && info.starting)) return null;
  // 振り分けない導入の relayInfo は starting を返さない
  if (!routingOn(info.environments) && (await d.ledger.environmentView(c.env))?.phase === "starting") return null;
  return (await readOrNull(d.transcript, c)) && move(sharePath(c.env, c.thread));
}

async function readPage(req: Request, c: Conversation, d: RelayDeps): Promise<Response> {
  const info = await d.ledger.relayInfo();
  const id = Object.hasOwn(info.environments, c.env) ? info.environments[c.env] : null;
  const copy = id && !isUp(info, id) ? await readOrNull(d.transcript, c) : null;
  if (!copy) return move(conversationPath(c));
  const res = await t3Asset(d.assets, req, INDEX, false);
  return res.status === 200 ? withTranscriptBar(res, c, copy, d.lang) : res;
}

export async function relay(req: Request, d: RelayDeps): Promise<Response> {
  const url = new URL(req.url);
  if (isTranscriptApi(url.pathname)) return transcriptApi(req, d.transcript, d.lang);
  const reading = isNavigation(req) ? transcriptPage(url) : null;
  if (reading) return readPage(req, reading, d);
  const sorted = sort(req, d.lang);
  if (sorted instanceof Response) return sorted;
  const { page } = sorted;
  if (page && !page.html) return t3Asset(d.assets, req, page, true);
  const info = await d.ledger.relayInfo();
  const copy = page && (await toTranscript(req, info, d));
  if (copy) return copy;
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
    return forward(req, page, { sandbox, bearer: info.main.bearer, pin: p.pin, suspect: () => d.ledger.suspect() }, d);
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
  return forward(req, page, { sandbox, bearer: access.bearer, pin: p.env, suspect: () => unit.unitSuspect() }, d);
}
