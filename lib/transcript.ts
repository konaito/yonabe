// 会話の中身の写し（#94、docs/05 の「会話の中身の写し」）。1会話を R2 の1つの物に置き、台を起こさずに readTranscript で読む
import { fromB64, open, seal, toB64 } from "./crypto";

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
