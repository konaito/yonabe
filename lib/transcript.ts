// 会話の中身の写し（#94、docs/05 の「会話の中身の写し」）。1会話を R2 の1つの物に置き、台を起こさずに readTranscript で読む
import { fromB64, open, seal, toB64 } from "./crypto";
import { redact } from "./redact";

export type Transcript = {
  v: 1;
  /** 写したときの T3 Code の版 */
  t3: string;
  /** t3 の environmentId */
  env: string;
  thread: string;
  title: string;
  copiedAt: number;
  /** 会話の全体。t3 の GET /api/orchestration/threads/:threadId の答えの形 */
  view: unknown;
  /** 行を開いたときの中身。キーは turn item の id */
  items: Record<string, unknown>;
  /** 上限で切ったか、写さなかった turn item の id */
  dropped: string[];
};
export type TranscriptBindings = { AGENT_CLOUD_SECRET: string; STORAGE: R2Bucket };

const PREFIX = "transcripts/";
const IV = 12;
const enc = new TextEncoder();

/** スレッドの id は長さも文字も t3 が決める。R2 の名前は1024バイトまでなので、ハッシュにする */
export async function transcriptObject(env: string, thread: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify([env, thread]))));
  return `${PREFIX}${Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("")}.bin`;
}

const through = async (b: Uint8Array<ArrayBuffer>, t: CompressionStream | DecompressionStream) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(t)).arrayBuffer());
const cipher = (iv: Uint8Array<ArrayBuffer>, object: string) => ({ name: "AES-GCM", iv, additionalData: enc.encode(object) });
const keyOf = (raw: Uint8Array<ArrayBuffer>, use: "encrypt" | "decrypt") => crypto.subtle.importKey("raw", raw, "AES-GCM", false, [use]);

/**
 * 形は、包んだ鍵、改行、iv、gzip した JSON の暗号文。同じ名前を上書きし続けるので、鍵を台帳に置かず、1回の put で一緒に替える
 */
export async function writeTranscript(t: Transcript, b: TranscriptBindings): Promise<{ size: number }> {
  const object = await transcriptObject(t.env, t.thread);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  const plain = await through(enc.encode(JSON.stringify(t)), new CompressionStream("gzip"));
  const ct = new Uint8Array(await crypto.subtle.encrypt(cipher(iv, object), await keyOf(key, "encrypt"), plain));
  const head = enc.encode(`${await seal(toB64(key), b.AGENT_CLOUD_SECRET, "transcript-key")}\n`);
  const body = new Uint8Array(head.length + IV + ct.length);
  body.set(head);
  body.set(iv, head.length);
  body.set(ct, head.length + IV);
  await b.STORAGE.put(object, body);
  return { size: body.length };
}

/** env は t3 の environmentId。写しが無ければ null。壊れているか、鍵が違えば投げる。コンテナを起こさない */
export async function readTranscript(env: string, thread: string, b: TranscriptBindings): Promise<Transcript | null> {
  const object = await transcriptObject(env, thread);
  const found = await b.STORAGE.get(object);
  if (!found) return null;
  const raw = new Uint8Array(await found.arrayBuffer());
  const at = raw.indexOf(10);
  const key = fromB64(await open(new TextDecoder().decode(raw.slice(0, Math.max(at, 0))), b.AGENT_CLOUD_SECRET, "transcript-key"));
  const body = raw.slice(at + 1);
  const plain = await crypto.subtle.decrypt(cipher(body.slice(0, IV), object), await keyOf(key, "decrypt"), body.slice(IV));
  return JSON.parse(new TextDecoder().decode(await through(new Uint8Array(plain), new DecompressionStream("gzip")))) as Transcript;
}

// ---- 写す側。1分ごとの見回りと、止める直前に lib/lifecycle.ts が呼ぶ

/** container/state.mjs の turns --moved が返す、動いた会話と、その時刻 */
type Moved = { thread: string; at: string };
/** through より前に動いた会話は、全部写し終えている。done は through 以後に動いた会話の、写した時の時刻 */
export type CopyState = { through: string; done: Record<string, string>; failed: Record<string, { at: string; tries: number }> };
export type ThreadCopy = Pick<Transcript, "view" | "title" | "items" | "dropped">;
export type CopyJob = {
  env: string;
  moved: unknown;
  state: CopyState | undefined;
  /** 1回に写す件数と、次の会話を始めてよい時刻 */
  max: number;
  until: number;
  now: () => number;
  version: () => Promise<string>;
  read: (thread: string) => Promise<ThreadCopy>;
  bindings: TranscriptBindings;
  /** 写すのを諦めた会話 */
  failed: (thread: string, e: unknown) => Promise<void>;
};
const COPY_TRIES = 3;
const VIEW_MAX = 2 * 1024 * 1024;
const CLOCK_SKEW_MS = 5 * 60_000;

/** コンテナから届いた値。先の時刻を通すと、次に見る時刻が先へ進み、その後に動いた会話を写さなくなる */
function movedOf(v: unknown, now: number): Moved[] {
  return (Array.isArray(v) ? v : []).filter((m): m is Moved => {
    if (typeof m?.thread !== "string" || !m.thread || m.thread.length > 2_000 || typeof m.at !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(m.at)) return false;
    return Date.parse(m.at) <= now + CLOCK_SKEW_MS;
  });
}

/**
 * 動いた会話を写し、次に渡す控えを返す。写すものが無ければ、渡された控えをそのまま返す。
 * 写した時より古い時刻の会話は写さない。落ちて巻き戻った台が、失った分の残る写しを上書きしないため
 */
export async function copyMoved(j: CopyJob): Promise<CopyState | undefined> {
  const moved = movedOf(j.moved, j.now());
  const { through, done, failed }: CopyState = structuredClone(j.state) ?? { through: "", done: {}, failed: {} };
  const pending = moved.filter((m) => m.at >= through && m.at > (done[m.thread] ?? ""));
  if (!pending.length) return j.state;
  const batch = pending.slice(0, j.max);
  const t3 = await j.version().catch(() => "unknown");
  for (const m of batch) {
    if (j.now() >= j.until) break;
    try {
      await writeTranscript(transcriptOf(await j.read(m.thread), { t3, env: j.env, thread: m.thread, copiedAt: j.now() }), j.bindings);
      done[m.thread] = m.at;
      delete failed[m.thread];
    } catch (e) {
      const tries = (failed[m.thread]?.at === m.at ? failed[m.thread].tries : 0) + 1;
      failed[m.thread] = { at: m.at, tries };
      if (tries < COPY_TRIES) continue;
      done[m.thread] = m.at;
      delete failed[m.thread];
      await j.failed(m.thread, e);
    }
  }
  if (pending.some((m) => done[m.thread] !== m.at)) return { through, done, failed };
  const latest = moved.reduce((a, m) => (m.at > a ? m.at : a), through);
  return { through: latest, done: Object.fromEntries(Object.entries(done).filter(([, at]) => at >= latest)), failed };
}

function transcriptOf(c: ThreadCopy, head: Pick<Transcript, "t3" | "env" | "thread" | "copiedAt">): Transcript {
  const all = rowsOf(c.view);
  const { view, dropped } = fitView(c.view, VIEW_MAX);
  const gone = new Set(dropped);
  const shown = (id: string) => !all || all.has(id);
  return {
    v: 1,
    ...head,
    title: hideText(c.title),
    view: hideValues(view),
    items: hideValues(Object.fromEntries(Object.entries(c.items).filter(([id]) => shown(id) && !gone.has(id)))) as Record<string, unknown>,
    dropped: [...new Set([...dropped, ...c.dropped.filter(shown)])].map(hideText),
  };
}

// t3 の snapshot（OrchestrationV2ThreadDetailSnapshot）のうち、行を外すのに使う欄だけ
type Item = { id: string; messageId?: string };
type Projection = { visibleTurnItems: { item: Item }[]; turnItems: Item[]; messages: { id: string }[] };
function projectionOf(view: unknown): Projection | null {
  const p = (view as { projection?: Partial<Projection> } | null)?.projection;
  return Array.isArray(p?.visibleTurnItems) && Array.isArray(p.turnItems) && Array.isArray(p.messages) ? (p as Projection) : null;
}
function rowsOf(view: unknown): Set<string> | null {
  const p = projectionOf(view);
  return p && new Set([...p.visibleTurnItems.map((r) => r.item.id), ...p.turnItems.map((i) => i.id)]);
}

/** JSON にして max 文字を超える会話は、古い行から外す。外しても収まらなければ投げる */
export function fitView(view: unknown, max: number): { view: unknown; dropped: string[] } {
  const size = (v: unknown) => (v === undefined ? 0 : JSON.stringify(v).length + 1);
  let left = size(view) - max;
  if (left <= 0) return { view, dropped: [] };
  const p = projectionOf(view);
  const items = new Map(p?.turnItems.map((i) => [i.id, i]));
  const messages = new Map(p?.messages.map((m) => [m.id, m]));
  const cut = new Set<string>();
  const cutMessages = new Set<string>();
  for (const { item, ...row } of p?.visibleTurnItems ?? []) {
    if (left <= 0) break;
    left -= size({ ...row, item }) + size(items.get(item.id)) + size(item.messageId && messages.get(item.messageId));
    cut.add(item.id);
    if (item.messageId) cutMessages.add(item.messageId);
  }
  if (!p || left > 0) throw new Error(`the thread snapshot is over ${max} characters`);
  const projection = { ...p, visibleTurnItems: p.visibleTurnItems.filter((r) => !cut.has(r.item.id)), turnItems: p.turnItems.filter((i) => !cut.has(i.id)), messages: p.messages.filter((m) => !cutMessages.has(m.id)) };
  return { view: { ...(view as object), projection }, dropped: [...cut] };
}

// t3 の MCP が会話を読ませるときに伏せるもの（t3 の webhookUrlToken.ts と OrchestratorMcpService.ts の withoutWebhookSigningSecret）
const WITHHELD = "[withheld]";
const WEBHOOK_URL_TOKEN = /(\/(?:v1\/hooks\/[0-9a-f]{16}|api\/hooks)\/[^/\s"'\\]+\/)[A-Za-z0-9_-]+/g;
const hideText = (s: string) => redact(s).replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`);

/** id の中の文字列も同じに変わるので、view と items の id は互いに合ったままになる */
export function hideValues(v: unknown): unknown {
  if (typeof v === "string") return hideText(v);
  if (Array.isArray(v)) return v.map(hideValues);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [hideText(k), k === "signature" && typeof x?.secret === "string" ? { ...(hideValues(x) as object), secret: WITHHELD } : hideValues(x)]));
}
