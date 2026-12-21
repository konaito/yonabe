// 会話の写し（lib/transcript.ts）。R2 に置いたものを、台を起こさずに readTranscript で読む（#94、docs/05）
import { beforeEach, expect, test } from "bun:test";
import { toB64 } from "../lib/crypto";
import { copyMoved, fitView, hideValues, readTranscript, transcriptObject, writeTranscript, type CopyJob, type Transcript } from "../lib/transcript";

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

// ---- 写す側

const T = (s: number) => new Date(Date.UTC(2026, 11, 22, 0, 0, s)).toISOString();
const NOW = Date.parse(T(59));
const row = (id: string, text = "") => ({ position: 0, visibility: "local", sourceThreadId: "t", sourceItemId: id, item: { id, type: "assistant_message", messageId: `m-${id}`, text } });
const viewOf = (rows: ReturnType<typeof row>[]) => ({
  snapshotSequence: 9,
  projection: { thread: { id: "t", title: "題" }, visibleTurnItems: rows, turnItems: rows.map((r) => r.item), messages: rows.map((r) => ({ id: r.item.messageId, text: r.item.text })) },
});
let writes: string[];
const job = (over: Partial<CopyJob> = {}): CopyJob => ({
  env: "env-a",
  moved: [],
  state: undefined,
  max: 5,
  until: Number.POSITIVE_INFINITY,
  now: () => NOW,
  version: async () => "0.1.16",
  read: async (thread) => (writes.push(thread), { view: viewOf([row("i")]), title: `題 ${thread}`, items: { i: { output: thread } }, dropped: [] }),
  bindings: b,
  failed: async () => {},
  ...over,
});
beforeEach(() => (writes = []));

test("動いた会話だけを写し、動いていなければ読まず、書かない", async () => {
  const moved = [{ thread: "a", at: T(2) }, { thread: "b", at: T(1) }];
  const first = await copyMoved(job({ moved }));
  expect(writes).toEqual(["a", "b"]);
  expect(await readTranscript("env-a", "a", b)).toMatchObject({ t3: "0.1.16", title: "題 a", copiedAt: NOW, items: { i: { output: "a" } }, dropped: [] });
  objects.clear();
  const again = await copyMoved(job({ moved: [{ thread: "a", at: T(2) }], state: first }));
  expect([writes.length, objects.size, again]).toEqual([2, 0, first]);
});
test("後から変わった項目があれば、もう一度写す", async () => {
  const state = await copyMoved(job({ moved: [{ thread: "a", at: T(2) }] }));
  await copyMoved(job({ moved: [{ thread: "a", at: T(3) }], state, read: async () => ({ view: viewOf([row("i")]), title: "a", items: { i: { output: "終わった" } }, dropped: [] }) }));
  expect((await readTranscript("env-a", "a", b))?.items).toEqual({ i: { output: "終わった" } });
});
test("1回に写す件数で止め、残りは次に回す。新しく動いた会話を先に写す", async () => {
  const moved = Array.from({ length: 5 }, (_, i) => ({ thread: `t${i}`, at: T(20 - i) }));
  let state = await copyMoved(job({ moved, max: 2 }));
  expect(writes).toEqual(["t0", "t1"]);
  state = await copyMoved(job({ moved: [{ thread: "new", at: T(30) }, ...moved], state, max: 2 }));
  expect(writes.slice(2)).toEqual(["new", "t2"]);
  state = await copyMoved(job({ moved: [{ thread: "new", at: T(30) }, ...moved], state, max: 2 }));
  expect(writes.slice(4)).toEqual(["t3", "t4"]);
  expect(state).toEqual({ through: T(30), done: { new: T(30) }, failed: {} });
});
test("時間の上限を過ぎたら、残りは次に回す", async () => {
  let now = NOW;
  await copyMoved(job({ moved: [{ thread: "a", at: T(2) }, { thread: "b", at: T(1) }], until: NOW + 10, now: () => now, read: async (thread) => (writes.push(thread), (now += 10), { view: viewOf([]), title: "", items: {}, dropped: [] }) }));
  expect(writes).toEqual(["a"]);
});
test("写せない会話は、ほかの会話を止めない。3回で諦め、動いたらまた試す", async () => {
  const told: string[] = [];
  const read: CopyJob["read"] = async (t) => {
    writes.push(t);
    if (t === "bad") throw new Error("t3 returned 500");
    return { view: viewOf([]), title: t, items: {}, dropped: [] };
  };
  const moved = [{ thread: "bad", at: T(3) }, { thread: "a", at: T(2) }];
  let state;
  for (let i = 0; i < 5; i++) state = await copyMoved(job({ moved, state, read, failed: async (t) => void told.push(t) }));
  expect(writes).toEqual(["bad", "a", "bad", "bad"]);
  expect(told).toEqual(["bad"]);
  await copyMoved(job({ moved: [{ thread: "bad", at: T(4) }], state, read }));
  expect(writes.at(-1)).toBe("bad");
});
test("巻き戻った会話で、新しい写しを上書きしない", async () => {
  const state = await copyMoved(job({ moved: [{ thread: "a", at: T(9) }] }));
  await copyMoved(job({ moved: [{ thread: "a", at: T(5) }], state }));
  expect(writes).toEqual(["a"]);
});
test("形の違う会話と、先の時刻は写さず、次に見る時刻も進めない", async () => {
  const moved = [{ thread: 1, at: T(1) }, { thread: "x", at: "soon" }, null, { thread: "f", at: "2099-01-01T00:00:00.000Z" }, { thread: "a", at: T(1) }];
  expect(await copyMoved(job({ moved }))).toMatchObject({ through: T(1) });
  expect(writes).toEqual(["a"]);
  expect(await copyMoved(job({ moved: undefined }))).toBeUndefined();
});
test("画面に並ばない項目の中身は入れない", async () => {
  await copyMoved(job({ moved: [{ thread: "a", at: T(1) }], read: async () => ({ view: viewOf([row("i")]), title: "", items: { i: 1, elsewhere: 2 }, dropped: ["i", "elsewhere"] }) }));
  expect(await readTranscript("env-a", "a", b)).toMatchObject({ items: { i: 1 }, dropped: ["i"] });
});
test("トークンの形の文字列と、webhook の URL の終わりと、署名の秘密を伏せる", async () => {
  const hook = "https://x.example.com/v1/hooks/0123456789abcdef/task/tok_secret";
  const hidden = hideValues({ a: ["ghp_abc123 と sk-ant-api03-xyz"], hook, input: { schedule: { signature: { header: "x", secret: "s3cret" } } }, n: 1, z: null });
  expect(hidden).toEqual({ a: ["ghp_… と sk-ant-…"], hook: "https://x.example.com/v1/hooks/0123456789abcdef/task/[withheld]", input: { schedule: { signature: { header: "x", secret: "[withheld]" } } }, n: 1, z: null });
});
test("view、items、題のどれも、伏せてから包む", async () => {
  await copyMoved(job({ moved: [{ thread: "a", at: T(1) }], read: async () => ({ view: viewOf([row("i", "github_pat_view1")]), title: "ghp_title1", items: { i: { output: "ghp_item1" } }, dropped: [] }) }));
  const text = JSON.stringify(await readTranscript("env-a", "a", b));
  for (const s of ["pat_view1", "title1", "item1"]) expect(text).not.toContain(s);
  expect(text).toContain("github_pat_…");
});
test("view が上限を超えたら、古い行から外し、id を返す", () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(`i${i}`, "x".repeat(1000)));
  const r = fitView(viewOf(rows), 15_000);
  expect(r.dropped).toEqual(["i0", "i1", "i2", "i3", "i4", "i5"]);
  const p = (r.view as ReturnType<typeof viewOf>).projection;
  expect([p.visibleTurnItems.length, p.turnItems.length, p.messages.length]).toEqual([4, 4, 4]);
  expect(JSON.stringify(r.view).length).toBeLessThanOrEqual(15_000);
  expect(fitView(viewOf(rows), 1_000_000)).toEqual({ view: viewOf(rows), dropped: [] });
  expect(() => fitView({ text: "x".repeat(100) }, 50)).toThrow();
});
