// 会話の写し（lib/transcript.ts）。R2 に置いたものを、台を起こさずに readTranscript で読む（#94、docs/05）
import { beforeEach, expect, test } from "bun:test";
import { toB64 } from "../lib/crypto";
import { readTranscript, transcriptObject, writeTranscript, type Transcript } from "../lib/transcript";

const objects = new Map<string, Uint8Array>();
const bucket = {
  put: async (k: string, v: Uint8Array) => void objects.set(k, v.slice()),
  get: async (k: string) => (objects.has(k) ? { arrayBuffer: async () => objects.get(k)!.slice().buffer } : null),
} as unknown as R2Bucket;
const secret = (n: number) => toB64(new Uint8Array(32).fill(n));
const b = { AGENT_CLOUD_SECRET: secret(1), STORAGE: bucket };
const made = (over: Partial<Transcript> = {}): Transcript => ({ v: 1, t3: "0.1.16", env: "env-a", thread: "thread:1", title: "題", copiedAt: 1, view: { text: "本文" }, items: { i1: { output: "出力" } }, dropped: [], ...over });

beforeEach(() => objects.clear());

test("書いた写しを、同じ environmentId とスレッドの id で読める", async () => {
  await writeTranscript(made(), b);
  expect(await readTranscript("env-a", "thread:1", b)).toEqual(made());
});
test("写しが無ければ null を返す", async () => {
  await writeTranscript(made(), b);
  expect(await readTranscript("env-a", "thread:2", b)).toBeNull();
  expect(await readTranscript("env-b", "thread:1", b)).toBeNull();
});
test("別の台の同じ id の会話を上書きしない", async () => {
  await writeTranscript(made({ title: "a" }), b);
  await writeTranscript(made({ env: "env-b", title: "b" }), b);
  expect((await readTranscript("env-a", "thread:1", b))?.title).toBe("a");
  expect((await readTranscript("env-b", "thread:1", b))?.title).toBe("b");
});
test("R2 には、中身も題も平文で残さない", async () => {
  await writeTranscript(made({ title: "plain-title", view: "plain-view", items: { i: "plain-item" } }), b);
  const raw = new TextDecoder("latin1").decode([...objects.values()][0]);
  for (const s of ["plain-title", "plain-view", "plain-item", "thread:1"]) expect(raw).not.toContain(s);
});
test("書き換えた写し、別の会話の名前に置いた写し、違う鍵では、投げる", async () => {
  await writeTranscript(made(), b);
  const name = await transcriptObject("env-a", "thread:1");
  const good = objects.get(name)!;
  objects.set(await transcriptObject("env-a", "thread:2"), good);
  await expect(readTranscript("env-a", "thread:2", b)).rejects.toThrow();
  await expect(readTranscript("env-a", "thread:1", { ...b, AGENT_CLOUD_SECRET: secret(2) })).rejects.toThrow();
  const bad = good.slice();
  bad[bad.length - 1] ^= 1;
  objects.set(name, bad);
  await expect(readTranscript("env-a", "thread:1", b)).rejects.toThrow();
});
