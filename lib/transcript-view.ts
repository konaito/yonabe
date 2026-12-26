// 止まった台の会話を、写し（lib/transcript.ts）から T3 Code の /guest の画面で読ませる（#95、docs/10 の「止まっている会話を読む」）。
// 画面は t3 の公式のビルドのまま使い、/api/guest/* には Worker が答える。コンテナと台の Durable Object は呼ばない
import source from "../client/transcript.js?raw";
import { errorBody, msg, readText, type Lang, type Msg } from "./messages";
import { isEnvironmentId } from "./routing";
import type { Transcript } from "./transcript";
import { WATCH_EVERY_MS, WATCH_LIMIT_MS } from "./unit-page";

export type Conversation = { env: string; thread: string };
type Read = (env: string, thread: string) => Promise<Transcript | null>;

const GUEST_PAGE = "/guest";
const GUEST_API = "/api/guest/";
const THREAD_ID = /^[^\u0000-\u001f\u007f]{1,1024}$/;
/** 画面の EventSource は、閉じた後に retry の時間を置いてつなぎ直す。開いたままのタブが1日に送る要求を1回にする */
export const RECONNECT_MS = 24 * 60 * 60_000;

function conversation(env: string, encoded: string): Conversation | null {
  try {
    const thread = decodeURIComponent(encoded);
    return isEnvironmentId(env) && THREAD_ID.test(thread) ? { env, thread } : null;
  } catch {
    return null;
  }
}

/** 会話の画面の道。/<environmentId>/<スレッド> と /threads/<environmentId>/<スレッド> */
export function namedConversation(pathname: string): Conversation | null {
  const parts = pathname.split("/").slice(1);
  if (parts[0] === "threads") parts.shift();
  return parts.length === 2 ? conversation(parts[0], parts[1]) : null;
}
export const conversationPath = (c: Conversation) => `/${c.env}/${encodeURIComponent(c.thread)}`;

/** t3 の画面は、「:」のある名前を別の環境の会話の鍵として読む。スレッドの id は「:」を含むので、符号にして入れる */
const shareOf = (c: Conversation) => `${c.env}.${encodeURIComponent(c.thread)}`;
export const sharePath = (env: string, thread: string) => `${GUEST_PAGE}?share=${encodeURIComponent(shareOf({ env, thread }))}`;
function sharedConversation(url: URL): Conversation | null {
  const share = url.searchParams.get("share") ?? "";
  const dot = share.indexOf(".");
  return dot < 0 ? null : conversation(share.slice(0, dot), share.slice(dot + 1));
}

export const isTranscriptApi = (pathname: string) => pathname.startsWith(GUEST_API);
export const transcriptPage = (url: URL): Conversation | null => (url.pathname === GUEST_PAGE ? sharedConversation(url) : null);

/** 写しを開けないときは、写しが無いときと同じに「起こす」画面へ進める */
export async function readOrNull(read: Read, c: Conversation): Promise<Transcript | null> {
  try {
    return await read(c.env, c.thread);
  } catch (e) {
    console.error(`transcript: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...HEADERS, "content-type": "application/json" } });
const events = (frames: unknown[], head = "") =>
  new Response(head + frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(""), { headers: { ...HEADERS, "content-type": "text/event-stream; charset=utf-8" } });
/** reason と message は t3 の /guest の画面が読む名前 */
function refuse(m: Msg, status: number, lang: Lang) {
  const body = errorBody(m, lang);
  return json({ ...body, reason: body.code, message: body.error }, status);
}

type Item = Record<string, unknown>;
type Projection = { thread?: { modelSelection?: { instanceId?: unknown; model?: unknown } }; runs?: { status?: unknown }[]; turnItems?: Item[]; visibleTurnItems?: { item: Item }[] };
const projectionOf = (t: Transcript) => (t.view as { projection?: Projection }).projection;
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function itemOf(t: Transcript, id: string): Item | null {
  if (Object.hasOwn(t.items, id)) return t.items[id] as Item;
  return projectionOf(t)?.turnItems?.find((x) => x.id === id) ?? null;
}

type Change = { path: string; oldPath?: string };
const isChange = (c: unknown): c is Change => isText((c as Change | null)?.path);

/** t3 の /guest は file_change の diff を出さず、中身も取りに来ない。出力を取りに来る道具の行に組み替える。写しは変えない */
function editRow(item: Item, full: Item | undefined): Item | null {
  const { type: _type, fileName, diffStr: _diff, oldStr: _old, newStr: _new, additions: _added, deletions: _deleted, changes, ...rest } = item;
  if (!isText(fileName) || !isText(full?.diffStr)) return null;
  if (changes !== undefined && !(Array.isArray(changes) && changes.every(isChange))) return null;
  const files = ((changes ?? []) as Change[]).map((c) => (c.oldPath ? `${c.oldPath} → ${c.path}` : c.path));
  return { ...rest, type: "dynamic_tool", toolName: "Edit", title: files.length > 1 ? `${fileName} (+${files.length - 1})` : fileName, input: files.length ? { files } : { file: fileName } };
}

type Question = { question: string; options?: { label: string }[] };
const isQuestion = (q: unknown): q is Question => {
  const { question, options } = (q ?? {}) as Question;
  return isText(question) && (options === undefined || (Array.isArray(options) && options.every((o) => isText(o?.label))));
};

/** 答えていない質問の行は、t3 では「Input requested」だけになる */
function questionTitle(item: Item): string | null {
  const { questions, questionAnswer, title } = item;
  if (questionAnswer || title || !Array.isArray(questions) || !questions.length || !questions.every(isQuestion)) return null;
  return questions.map((q: Question) => (q.options?.length ? `${q.question} (${q.options.map((o) => o.label).join(" / ")})` : q.question)).join(" ");
}

const fullOf = (t: Transcript, item: Item) => (typeof item.id === "string" && Object.hasOwn(t.items, item.id) ? (t.items[item.id] as Item) : undefined);

function row(t: Transcript, item: Item): Item {
  if (item.type === "file_change") {
    const edit = editRow(item, fullOf(t, item));
    return edit ? { ...edit, outputOmitted: true } : item;
  }
  const title = item.type === "user_input_request" ? questionTitle(item) : null;
  return title ? { ...item, title } : item;
}

function opened(item: Item): Item {
  const edit = item.type === "file_change" ? editRow(item, item) : null;
  return edit ? { ...edit, output: item.diffStr } : item;
}

function snapshot(t: Transcript) {
  const p = projectionOf(t);
  if (!p) return t.view as object;
  const projection = {
    ...p,
    ...(p.turnItems ? { turnItems: p.turnItems.map((x) => row(t, x)) } : {}),
    ...(p.visibleTurnItems ? { visibleTurnItems: p.visibleTurnItems.map((x) => ({ ...x, item: row(t, x.item) })) } : {}),
  };
  return { ...(t.view as object), projection };
}

const UNFINISHED = ["preparing", "queued", "starting", "running", "waiting"];
/** 会話が何の途中で止まったか。止まっていなければ null */
function haltedOn(t: Transcript): "question" | "approval" | "working" | null {
  const { runs = [], turnItems = [] } = projectionOf(t) ?? {};
  if (!runs.some((r) => UNFINISHED.includes(String(r.status)))) return null;
  const waits = (type: string) => turnItems.some((x) => x.type === type && x.status === "waiting");
  return waits("user_input_request") ? "question" : waits("approval_request") ? "approval" : "working";
}

const DRIVERS = ["claudeAgent", "codex", "antigravity"];
function guestView(t: Transcript, share: string) {
  const { instanceId, model } = projectionOf(t)?.thread?.modelSelection ?? {};
  return {
    shareId: share,
    title: t.title,
    guestName: "action",
    expiresAt: new Date(Date.now() + RECONNECT_MS).toISOString(),
    messages: [],
    model: { driver: DRIVERS.find((d) => d === instanceId) ?? null, name: typeof model === "string" && model.trim() ? model.trim() : "-" },
  };
}

/** /api/guest/* の答え。JSON と SSE だけで返す。会話が書いた中身を、HTML、script、style としては返さない */
export async function transcriptApi(req: Request, read: Read, lang: Lang): Promise<Response> {
  const url = new URL(req.url);
  const name = url.pathname.slice(GUEST_API.length);
  const c = sharedConversation(url);
  if (!c) return refuse(msg("transcript_missing"), 403, lang);
  if (req.method === "POST" && name === "messages") return refuse(msg("transcript_read_only"), 409, lang);
  if (req.method !== "GET") return refuse(msg("no_route"), 404, lang);
  if (name === "session") return new Response(null, { status: 204, headers: HEADERS });
  if (name === "stream") {
    const retry = `retry: ${RECONNECT_MS}\n`;
    // 200 のほかを返すと、画面は会話を消す。つなぎ直しには、写しを読まずに中身の無い答えを返す
    if (req.headers.has("last-event-id")) return events([], `${retry}\n`);
    const t = await readOrNull(read, c);
    if (!t) return refuse(msg("transcript_missing"), 403, lang);
    return events([{ type: "view", view: guestView(t, shareOf(c)) }, { type: "thread", item: { kind: "snapshot", ...snapshot(t) } }], `${retry}id: ${t.copiedAt}\n`);
  }
  if (name !== "item" && name !== "command-output") return refuse(msg("no_route"), 404, lang);
  const id = url.searchParams.get("item") ?? "";
  const t = await readOrNull(read, c);
  const item = t && itemOf(t, id);
  if (name === "item") return item ? json({ item: opened(item) }) : refuse(msg("transcript_missing"), 403, lang);
  // 403 と 404 は、画面では「もう読めない」になる
  if (typeof item?.output !== "string") return refuse(msg("transcript_missing"), 404, lang);
  return events([{ kind: "replace", text: item.output, truncated: t!.dropped.includes(id), running: false }]);
}

const embed = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

/** t3 の画面に、写しの時刻と「起こして続ける」を出すスクリプトを足す */
export function withTranscriptBar(res: Response, c: Conversation, t: Transcript, lang: Lang): Response {
  const on = { env: c.env, path: conversationPath(c), copiedAt: t.copiedAt, partial: t.dropped.length > 0, halted: haltedOn(t), lang, text: readText(lang), every: WATCH_EVERY_MS, limit: WATCH_LIMIT_MS };
  const script = `<script>(() => {\n${source}\nreadTranscript(window, ${embed(on)});\n})();</script>`;
  const headers = new Headers(res.headers);
  for (const h of ["content-length", "etag", "last-modified"]) headers.delete(h);
  headers.set("cache-control", "no-store");
  return new HTMLRewriter().on("#root", { element: (e) => void e.before(script, { html: true }) }).transform(new Response(res.body, { status: res.status, statusText: res.statusText, headers }));
}
