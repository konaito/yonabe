// 止まった台の会話を、コンテナを起こさずに写しから T3 Code の画面で読む（#95）。relay() に偽の台帳と写しを渡し、
// sandbox と台の Durable Object を1回も呼ばないことを数える。本物の t3 の画面では scripts/transcript-read-check.sh が見る
import { expect, test } from "bun:test";
import { relay, type RelayDeps, type RelayInfo } from "../lib/relay";
import type { Transcript } from "../lib/transcript";
import { sharePath } from "../lib/transcript-view";

const ORIGIN = "https://yonabe.example.com";
const id = (c: string) => [8, 4, 4, 4, 12].map((n) => c.repeat(n)).join("-");
const MAIN = id("a");
const UNIT = id("b");
const LIVE = id("c");
const THREAD = "thread:subagent:one";
const INDEX = '<!doctype html><html><head><title>t3</title></head><body><div id="root"></div></body></html>';
const EVIL = "</script><script>alert(1)</script>";

const item = (itemId: string, type: string, extra: Record<string, unknown> = {}) => ({ id: itemId, type, status: "completed", ...extra });
const copy = (env: string, thread = THREAD): Transcript => ({
  v: 1,
  t3: "0.1.16",
  env,
  thread,
  title: `Fix the build ${EVIL}`,
  copiedAt: Date.UTC(2026, 11, 22, 1, 2, 3),
  view: {
    snapshotSequence: 7,
    projection: {
      thread: { id: thread, title: "Fix the build", modelSelection: { instanceId: "codex", model: "gpt-5.4" } },
      turnItems: [item("said", "assistant_message", { text: `line one\nline two ${EVIL}` }), item("cmd", "command_execution", { outputOmitted: true }), item("edit", "file_change", { fileName: "a.txt" })],
    },
  },
  items: { cmd: item("cmd", "command_execution", { output: "first\nsecond" }), cut: item("cut", "command_execution", { output: "head [cut]" }), edit: item("edit", "file_change", { fileName: "a.txt", diffStr: "-a\n+b" }) },
  dropped: ["cut", "gone"],
});

type Opts = { info?: Partial<RelayInfo>; copies?: Transcript[]; broken?: boolean; phase?: string };
/** 既定は、main と UNIT が止まり、LIVE の台だけが動いている導入 */
function setup(o: Opts = {}) {
  const calls: string[] = [];
  const copies = o.copies ?? [copy(MAIN), copy(UNIT), copy(LIVE)];
  const container = {
    running: async () => (calls.push("running"), true),
    fetch: async () => (calls.push("container"), new Response("from the container")),
  };
  const deps = {
    lang: "en",
    ledger: {
      relayInfo: async () => (calls.push("relayInfo"), { main: null, environments: { [MAIN]: "main", [UNIT]: "u1", [LIVE]: "u2" }, up: ["u2"], ...o.info }),
      environmentView: async () => (calls.push("environmentView"), { phase: o.phase ?? "stopped", error: null }),
      suspect: async () => void calls.push("suspect"),
    },
    unit: (unit: string) => ({ unitAccess: async () => (calls.push(`unit ${unit}`), { bearer: "token" }), unitSuspect: async () => void calls.push(`suspect ${unit}`) }),
    sandbox: async (unit: string) => (calls.push(`sandbox ${unit}`), container),
    transcript: async (env: string, thread: string) => {
      calls.push("transcript");
      if (o.broken) throw new Error("cannot open the copy");
      return copies.find((t) => t.env === env && t.thread === thread) ?? null;
    },
    assets: { fetch: async (path: string) => (path === "/index.html" ? new Response(INDEX, { headers: { "content-type": "text/html" } }) : new Response(null, { status: 404 })) },
  } as unknown as RelayDeps;
  return { calls, go: (req: Request) => relay(req, deps), touched: () => calls.filter((c) => !["relayInfo", "environmentView", "transcript"].includes(c)) };
}
const page = (path: string, headers: Record<string, string> = {}) => new Request(ORIGIN + path, { headers: { accept: "text/html", "sec-fetch-dest": "document", ...headers } });
const call = (path: string, init: RequestInit = {}) => new Request(ORIGIN + path, { ...init, headers: { accept: "*/*", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin", ...(init.headers as Record<string, string>) } });
const guest = (env: string, thread = THREAD) => sharePath(env, thread);
const share = (env: string, thread = THREAD) => new URL(guest(env, thread), ORIGIN).searchParams.get("share")!;
const ask = (env: string, name: string, more = "") => `/api/guest/${name}?share=${encodeURIComponent(share(env))}${more}`;
const thread = (env: string, t = THREAD) => `/${env}/${encodeURIComponent(t)}`;
const events = async (res: Response) =>
  (await res.text())
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => JSON.parse(l.slice(6)));

test("止まった台と止まった main の会話を開くと、写しの画面へ移る。sandbox と台の Durable Object は呼ばない", async () => {
  for (const env of [UNIT, MAIN])
    for (const path of [thread(env), `/threads/${env}/${encodeURIComponent(THREAD)}`]) {
      const s = setup();
      const res = await s.go(page(path));
      expect([path, res.status, res.headers.get("location")]).toEqual([path, 302, guest(env)]);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(s.touched()).toEqual([]);
    }
});

test("写しの画面は Assets の index.html で、読むためのスクリプトだけを足す。台の印と会話のスクリプトは足さない", async () => {
  for (const env of [UNIT, MAIN]) {
    const s = setup();
    const res = await s.go(page(guest(env), { cookie: `yonabe-env=${LIVE}` }));
    const html = await res.text();
    expect([res.status, res.headers.get("location")]).toEqual([200, null]);
    expect(html).toContain("readTranscript(window,");
    expect(html).toContain(String(Date.UTC(2026, 11, 22, 1, 2, 3)));
    expect(html).not.toContain("pinEnvironment");
    expect(html).not.toContain("/yonabe/chat.js");
    expect(html).not.toContain("alert(1)");
    expect(res.headers.get("set-cookie") ?? "").not.toContain("yonabe-env=");
    expect(s.touched()).toEqual([]);
  }
});

test("/api/guest は写しから答える。Cookie が動いている台を指していても、コンテナへ送らない", async () => {
  const s = setup();
  const cookie = { headers: { cookie: `yonabe-env=${LIVE}` } };
  expect((await s.go(call(ask(UNIT, "session"), cookie))).status).toBe(204);
  const res = await s.go(call(ask(UNIT, "stream", "&compactTurnItems=1"), cookie));
  expect([res.status, res.headers.get("content-type"), res.headers.get("x-content-type-options"), res.headers.get("cache-control")]).toEqual([200, "text/event-stream; charset=utf-8", "nosniff", "no-store"]);
  const [view, snapshot, ...rest] = await events(res);
  expect(rest).toEqual([]);
  expect(view).toMatchObject({ type: "view", view: { shareId: share(UNIT), title: copy(UNIT).title, messages: [], model: { driver: "codex", name: "gpt-5.4" } } });
  const { snapshotSequence, projection } = copy(UNIT).view as { snapshotSequence: number; projection: { turnItems: unknown[] } };
  expect(snapshot).toMatchObject({ type: "thread", item: { kind: "snapshot", snapshotSequence, projection: { ...projection, turnItems: [...projection.turnItems.slice(0, 2), { id: "edit" }] } } });
  expect(s.touched()).toEqual([]);
  expect(s.calls).toEqual(["transcript"]);
});

test("share の名前に「:」を入れない。t3 の画面が、別の環境の会話として読むため", () => {
  expect(share(UNIT)).not.toContain(":");
});

test("つなぎ直しには、写しも台帳も読まずに、待つ時間だけを返す。会話を消す ended は送らない", async () => {
  const s = setup();
  const first = await (await s.go(call(ask(UNIT, "stream")))).text();
  const last = /^id: (.+)$/m.exec(first)![1];
  expect(Number(/^retry: (\d+)$/m.exec(first)![1])).toBeGreaterThanOrEqual(3_600_000);
  s.calls.length = 0;
  const again = await s.go(call(ask(UNIT, "stream"), { headers: { "last-event-id": last } }));
  expect([again.status, again.headers.get("content-type")]).toEqual([200, "text/event-stream; charset=utf-8"]);
  const body = await again.text();
  expect(body).toMatch(/^retry: \d+\n\n$/);
  expect(first + body).not.toContain('"ended"');
  expect(s.calls).toEqual([]);
});

test("行を開くと、コマンドの出力と diff が返る。中身を抜かれない項目は会話の全体から答える", async () => {
  const s = setup();
  expect(await events(await s.go(call(ask(UNIT, "command-output", "&item=cmd"))))).toEqual([{ kind: "replace", text: "first\nsecond", truncated: false, running: false }]);
  expect(await events(await s.go(call(ask(UNIT, "command-output", "&item=cut"))))).toEqual([{ kind: "replace", text: "head [cut]", truncated: true, running: false }]);
  const diff = await s.go(call(ask(UNIT, "item", "&item=edit")));
  expect([diff.headers.get("content-type"), diff.headers.get("x-content-type-options")]).toEqual(["application/json", "nosniff"]);
  expect(await diff.json()).toMatchObject({ item: { id: "edit", output: "-a\n+b" } });
  expect(await (await s.go(call(ask(UNIT, "item", "&item=said")))).json()).toMatchObject({ item: { id: "said", type: "assistant_message" } });
  expect((await s.go(call(ask(UNIT, "item", "&item=gone")))).status).toBe(403);
  expect((await s.go(call(ask(UNIT, "item", "&item=constructor")))).status).toBe(403);
  expect((await s.go(call(ask(UNIT, "command-output", "&item=gone")))).status).toBe(404);
  expect(s.touched()).toEqual([]);
});

test("送る欄に書いた文は送らずに断り、起こして続ける方法を返す", async () => {
  const s = setup();
  const res = await s.go(call(ask(UNIT, "messages"), { method: "POST", body: new FormData() }));
  expect(res.status).toBe(409);
  const body = (await res.json()) as { message: string; code: string };
  expect(body.code).toBe("transcript_read_only");
  expect(body.message).toContain("Start and continue");
  expect(s.calls).toEqual([]);
});

test("/api/guest のほかの道と、形の違う share は、コンテナへ送らずに JSON で断る", async () => {
  const s = setup();
  for (const name of ["attachment", "media", "render", "history", "redeem", "x"]) {
    const res = await s.go(call(ask(UNIT, name)));
    expect([name, res.status, res.headers.get("content-type")]).toEqual([name, 404, "application/json"]);
  }
  for (const bad of ["", UNIT, `${UNIT}.`, `${UNIT}.%E0%A4%A`, `${UNIT}.a%0Ab`, "x.y", `.${THREAD}`]) {
    const res = await s.go(call(`/api/guest/stream?share=${encodeURIComponent(bad)}`));
    expect([bad, res.status]).toEqual([bad, 403]);
  }
  expect(s.calls).toEqual([]);
});

test("写しが無いか読めないときは、いまの「起こす」画面を出す。写しの画面の URL からは会話の URL へ戻す", async () => {
  for (const o of [{ copies: [] }, { broken: true }])
    for (const env of [UNIT, MAIN]) {
      const s = setup(o);
      const res = await s.go(page(thread(env)));
      expect(res.status).toBe(503);
      expect(await res.text()).toContain('data-unit-phase="stopped"');
      const back = await s.go(page(guest(env)));
      expect([back.status, back.headers.get("location")]).toEqual([302, thread(env)]);
      expect((await s.go(call(ask(env, "stream")))).status).toBe(403);
      expect(s.touched()).toEqual([]);
    }
});

test("動いている台と main の会話はいまのまま。写しを読まず、写しの画面の URL からは普通の画面へ移す", async () => {
  const s = setup({ info: { main: { bearer: "m" } } });
  for (const env of [LIVE, MAIN]) {
    const res = await s.go(page(thread(env)));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("pinEnvironment");
    const moved = await s.go(page(guest(env)));
    expect([moved.status, moved.headers.get("location")]).toEqual([302, thread(env)]);
  }
  expect(s.calls).not.toContain("transcript");
});

test("起動の途中の main は、いまの待つ画面のまま", async () => {
  const s = setup({ info: { starting: true } });
  const res = await s.go(page(thread(MAIN)));
  expect([res.status, (await res.text()).includes('data-unit-phase="starting"')]).toEqual([503, true]);
  expect(s.calls).not.toContain("transcript");
});

test("main だけの導入で変わるのは、main が止まっていて、会話を名指しし、写しがあるときだけ", async () => {
  const info = { environments: { [MAIN]: "main" }, up: [] };
  const to = async (o: Opts, path: string) => {
    const res = await setup({ ...o, info: { ...info, ...o.info } }).go(page(path));
    return [res.status, res.headers.get("location")];
  };
  expect(await to({}, thread(MAIN))).toEqual([302, guest(MAIN)]);
  expect(await to({ copies: [] }, thread(MAIN))).toEqual([302, "/yonabe"]);
  expect(await to({ phase: "starting" }, thread(MAIN))).toEqual([302, "/yonabe"]);
  expect(await to({ info: { main: { bearer: "m" } } }, thread(MAIN))).toEqual([200, null]);
  expect(await to({ info: { environments: {} } }, thread(MAIN))).toEqual([302, "/yonabe"]);
  for (const path of ["/", "/settings/general", "/draft/x", `/${MAIN}`, thread(UNIT)]) expect([path, ...(await to({}, path))]).toEqual([path, 302, "/yonabe"]);
});

test("止まった台への fetch と /ws は、写しがあっても今までどおり断る", async () => {
  const s = setup();
  expect((await s.go(call("/api/auth/session", { headers: { "x-yonabe-env": UNIT } }))).status).toBe(503);
  expect((await s.go(new Request(`${ORIGIN}/ws?yonabe-env=${UNIT}`, { headers: { upgrade: "websocket" } }))).status).toBe(503);
  expect(s.calls).toEqual(["relayInfo", "relayInfo"]);
});

/** 会話の全体と行の中身を差し替えた写しから、画面が受け取る行と、開いたときの中身を読む */
async function shown(full: Record<string, unknown>, more: Partial<Transcript> = {}, runs: { status: string }[] = []) {
  const { diffStr: _d, oldStr: _o, newStr: _n, ...wire } = full;
  const id = String(full.id);
  const base = copy(UNIT);
  const t = { ...base, view: { snapshotSequence: 1, projection: { runs, turnItems: [wire], visibleTurnItems: [{ sourceItemId: id, item: wire }] } }, items: { [id]: full }, ...more } as Transcript;
  const kept = JSON.stringify(t);
  const s = setup({ copies: [t] });
  const [, snapshot] = await events(await s.go(call(ask(UNIT, "stream"))));
  const { turnItems, visibleTurnItems } = snapshot.item.projection;
  expect(visibleTurnItems).toEqual([{ sourceItemId: id, item: turnItems[0] }]);
  const opened = await s.go(call(ask(UNIT, "item", `&item=${id}`)));
  const bar = await (await s.go(page(guest(UNIT)))).text();
  expect(JSON.stringify(t)).toBe(kept);
  return { wire, row: turnItems[0], opened: opened.status === 200 ? ((await opened.json()) as { item: unknown }).item : null, bar };
}

const PATCH = "--- /dev/null\n+++ /w/notes.md\n@@ -0,0 +1,1 @@\n+one\n";
const CODEX = 'diff --git "a//w/a.md" "b//w/a.md"\n--- /dev/null\n+++ "b//w/a.md"\n@@ -0,0 +1,1 @@\n+one\ndiff --git "a//w/b.md" "b//w/c.md"\n--- "a//w/b.md"\n+++ "b//w/c.md"\n@@ -1 +1 @@\n-x\n+y\n';
// t3 0.1.16 が記録した file_change の形。changes を持つのは Codex だけ
const EDITS: [string, Record<string, unknown>, string, unknown][] = [
  ["Claude Code", { fileName: "/w/notes.md", diffStr: PATCH }, "/w/notes.md", { file: "/w/notes.md" }],
  ["agy", { fileName: "/w/agy.md", diffStr: PATCH, oldStr: "", newStr: "one" }, "/w/agy.md", { file: "/w/agy.md" }],
  ["Codex", { fileName: "/w/a.md", diffStr: CODEX, changes: [{ operation: "add", path: "/w/a.md" }, { operation: "update", path: "/w/c.md", oldPath: "/w/b.md" }] }, "/w/a.md (+1)", { files: ["/w/a.md", "/w/b.md → /w/c.md"] }],
];
for (const [agent, fields, title, input] of EDITS)
  test(`${agent} の編集の行を開くと diff が読める。t3 の /guest は file_change の diff を出さないので、道具の行にして返す`, async () => {
    const { row, opened } = await shown(item("e", "file_change", fields));
    expect(row).toEqual({ id: "e", status: "completed", type: "dynamic_tool", toolName: "Edit", title, input, outputOmitted: true });
    expect(opened).toEqual({ id: "e", status: "completed", type: "dynamic_tool", toolName: "Edit", title, input, output: String(fields.diffStr) });
  });

test("diff が写しに無いか、知らない形の編集は、元の行のまま返す", async () => {
  for (const fields of [{ fileName: "a" }, { fileName: "a", diffStr: " " }, { fileName: "a", diffStr: 1 }, { diffStr: PATCH }, { fileName: "a", diffStr: PATCH, changes: [{ operation: "add" }] }, { fileName: "a", diffStr: PATCH, changes: "x" }]) {
    const { wire, row } = await shown(item("e", "file_change", fields));
    expect(row).toEqual(wire);
  }
  const { wire, row, opened } = await shown(item("e", "file_change", { fileName: "a", diffStr: PATCH }), { items: {}, dropped: ["e"] });
  expect([row, opened]).toEqual([wire, wire]);
});

test("上限で切った diff は、終わりの印まで見せ、省いたことを上の帯にも出す", async () => {
  const { opened, bar } = await shown(item("e", "file_change", { fileName: "a", diffStr: `${PATCH}[cut]` }), { dropped: ["e"] });
  expect((opened as { output: string }).output).toBe(`${PATCH}[cut]`);
  expect(bar).toContain('"partial":true');
});

const question = (q: string, ...labels: string[]) => ({ id: q, header: "h", question: q, options: labels.map((label) => ({ label, description: "" })), multiSelect: false });
test("答えていない質問の行には、質問と選択肢を全部出す。答えた質問と知らない形はそのまま返す", async () => {
  const questions = [question("Which one?", "Alpha", "Beta"), question("Why?")];
  expect((await shown(item("q", "user_input_request", { questions }))).row.title).toBe("Which one? (Alpha / Beta) Why?");
  for (const fields of [{ questions, questionAnswer: { answers: {} } }, { questions: [] }, { questions: [{}] }, { questions: "x" }]) {
    const { wire, row } = await shown(item("q", "user_input_request", fields));
    expect(row).toEqual(wire);
  }
});

test("途中で止まった会話は、何の途中だったかを上の帯に出す。run の状態は書き換えない", async () => {
  const halted = async (type: string, status: string, run: string) => /"halted":(null|"\w+")/.exec((await shown(item("x", type, { status, questions: [] }), {}, [{ status: "completed" }, { status: run }])).bar)?.[1];
  expect(await halted("user_input_request", "waiting", "running")).toBe('"question"');
  expect(await halted("approval_request", "waiting", "waiting")).toBe('"approval"');
  expect(await halted("command_execution", "running", "running")).toBe('"working"');
  expect(await halted("user_input_request", "completed", "running")).toBe('"working"');
  expect(await halted("approval_request", "waiting", "interrupted")).toBe("null");
  expect(await halted("command_execution", "completed", "completed")).toBe("null");
});
