// /yonabe の「リポジトリを開く」を、専用の台で進める（#97、docs/08 の「画面から開く」）。台帳と台を別々の Durable Object として動かす
import { beforeEach, expect, test } from "bun:test";
import type { RepoJob } from "../../lib/repo-job";
import { monthOf } from "../../lib/limits";
import { alarmOf, api, boxes, boxOf, clock, countAlarms, cut, cutStarts, endTurn, github, MIN, pass, phaseOf, post, put, reset, run, stored, until, type Thread } from "./cluster";

type Answer = { ok: boolean; error?: { code: string; args?: Record<string, unknown> } };
type Shown = { name: string; state: string; environment: string | null; error: { code: string } | null } | null;
const ledger = api as unknown as {
  openRepo(name: string): Promise<Answer>;
  openSession(thread: string): Promise<{ ok: boolean; path?: string; unit?: true }>;
  status(): Promise<{ repo: Shown }>;
};
const REPO = "octo/app";
const units = () => Object.keys(stored<Record<string, unknown>>("boxes") ?? {});
const chats = () => [...boxes.keys()].filter((id) => id.startsWith("chat-"));
const shown = async () => (await ledger.status()).repo;
const job = () => stored<RepoJob>("repoJob");
const settled = (state: "ready" | "failed", ms?: number) => until(`repo ${state}`, () => job()?.state === state, ms);
const clones = (id: string) => boxOf(id).log.filter((l) => l === "github.mjs open").length;

async function mainUp() {
  expect((await api.start()).ok).toBe(true);
  await until("main running", () => phaseOf("main") === "running");
}
async function openReady(name = REPO) {
  expect(await ledger.openRepo(name)).toEqual({ ok: true });
  await settled("ready");
  return units().find((id) => id.startsWith("chat-"))!;
}
/** 開いた台の下書きから、本人が最初の文を送った形にする */
function talk(id: string): Thread {
  const t: Thread = { threadId: `t-${id}`, title: "値段の直し", branch: "t3/price", status: "completed", runCount: 1, reply: "", failure: "", sent: [], killed: 0, updatedAt: clock() };
  boxOf(id).home.threads[t.threadId] = t;
  return t;
}

beforeEach(() => reset({ MAX_CONTAINERS: "2" }));

test("main が止まっていても、押すと専用の台だけが起き、その台で clone する。行き先はその台の environmentId になる", async () => {
  const id = await openReady();
  expect(id).toMatch(/^chat-/);
  expect(units()).toEqual([id]);
  expect(boxOf(id).home.repos).toEqual([REPO]);
  expect(stored(`unitRepo:${id}`)).toEqual({ repo: REPO });
  expect(await shown()).toMatchObject({ name: REPO, state: "ready", environment: boxOf(id).home.environment, error: null });
  expect([phaseOf("main"), boxOf("main").boots]).toEqual(["none", 0]);
});

test("main が動いていれば、main はそのまま動き、clone は専用の台だけで行う", async () => {
  await mainUp();
  const id = await openReady();
  expect(units()).toEqual([id]);
  expect([phaseOf("main"), clones("main"), boxOf("main").home.repos]).toEqual(["running", 0, []]);
  expect([clones(id), boxOf(id).home.repos]).toEqual([1, [REPO]]);
});

test("台が仕事を進めている間、main の見回りは1分に1回のまま増えない", async () => {
  await mainUp();
  await pass(MIN);
  cut.add("main.unitRepoDone");
  expect((await ledger.openRepo(REPO)).ok).toBe(true);
  const fired = await countAlarms(() => pass(10 * MIN));
  expect(fired).toBeLessThan(40);
  expect(alarmOf("main")! - clock()).toBeLessThanOrEqual(MIN);
});

test("同時の台数の上限に当たれば始めず、動いている台の内訳と空け方を理由に出す。仕事も台も残さない", async () => {
  const r = await post();
  await until("run running", () => run(r.id).state === "running");
  await mainUp();
  expect(await ledger.openRepo(REPO)).toMatchObject({ ok: false, error: { code: "repo_container_limit", args: { max: 2, main: 1, runs: 1, chats: 0 } } });
  expect([await shown(), units(), chats()]).toEqual([null, [r.container!], []]);
  await pass(5 * MIN);
  expect([chats(), clones("main")]).toEqual([[], 0]);
});

test("月の時間の上限に当たれば始めず、空け方を理由に出す。仕事も台も残さない", async () => {
  put("usage", { month: monthOf(clock()), ms: 1_000 * 60 * MIN });
  expect(await ledger.openRepo(REPO)).toMatchObject({ ok: false, error: { code: "repo_month_limit" } });
  expect([await shown(), units(), chats(), phaseOf("main")]).toEqual([null, [], [], "none"]);
});

test("続けて2回押しても、同時に2回押しても、台は1つしか起きない", async () => {
  await reset({ MAX_CONTAINERS: "4" });
  expect(await Promise.all([ledger.openRepo(REPO), ledger.openRepo(REPO)])).toEqual([{ ok: true }, { ok: true }]);
  expect(await ledger.openRepo("Octo/App")).toEqual({ ok: true });
  expect(await ledger.openRepo("octo/other")).toMatchObject({ ok: false, error: { code: "repo_busy" } });
  await settled("ready");
  expect(units()).toHaveLength(1);
  expect(clones(units()[0])).toBe(1);
});

test("開いた台でまだ会話を始めていなければ、もう一度押すと同じ台に戻る。会話を始めた後は、別の台で開く", async () => {
  await reset({ MAX_CONTAINERS: "4" });
  const first = await openReady();
  expect(await ledger.openRepo(REPO)).toEqual({ ok: true });
  await settled("ready");
  expect(units()).toEqual([first]);
  talk(first);
  expect(await ledger.openRepo(REPO)).toEqual({ ok: true });
  await settled("ready");
  expect(units()).toHaveLength(2);
  const second = units().find((id) => id !== first)!;
  expect(await shown()).toMatchObject({ environment: boxOf(second).home.environment });
});

test("台が起きなければ、理由を出してやめる。次に押すと新しい台で開ける", async () => {
  expect((await ledger.openRepo(REPO)).ok).toBe(true);
  const id = units()[0];
  boxOf(id).fail.add("start-t3");
  await settled("failed");
  expect(await shown()).toMatchObject({ state: "failed", error: { code: "repo_open_stopped" } });
  await until("unit stopped", () => !units().length);
  expect(await openReady()).not.toBe(id);
});

test("clone できなければ、理由を出してやめ、起こした台も止める", async () => {
  expect((await ledger.openRepo(REPO)).ok).toBe(true);
  boxOf(units()[0]).fail.add("github.mjs open: could not clone");
  await settled("failed");
  expect(JSON.stringify((await shown())!.error)).toContain("could not clone");
  await until("unit stopped", () => !units().length, 2 * MIN);
  expect(phaseOf("main")).toBe("none");
});

test("台から台帳への呼び出しが1回切れても、main を起こさずにやり直して開く", async () => {
  for (const op of ["main.unitLinkWork", "main.unitRepoDone"]) {
    await reset({ MAX_CONTAINERS: "2" });
    cut.add(op);
    expect((await ledger.openRepo(REPO)).ok).toBe(true);
    await until(`${op} was refused`, () => phaseOf(`container:${units()[0]}`) === "running");
    await pass(1_000);
    expect(job()?.state).not.toBe("ready");
    cut.delete(op);
    await settled("ready", 5 * MIN);
    expect([units().length, phaseOf("main")]).toEqual([1, "none"]);
  }
});

test("台の environmentId を読めない間は開いたことにせず、読めたら行き先と一緒に出す", async () => {
  expect((await ledger.openRepo(REPO)).ok).toBe(true);
  const unit = boxOf(units()[0]);
  unit.fail.add("environment");
  await until("the repository is cloned", () => unit.home.repos.length > 0);
  await pass(1_000);
  expect(await shown()).toMatchObject({ state: "opening", environment: null });
  unit.fail.delete("environment");
  await settled("ready", 5 * MIN);
  expect(await shown()).toMatchObject({ environment: unit.home.environment });
});

test("台に届かなければ、仕事を残さずに断る。もう一度押せる", async () => {
  cutStarts(1);
  expect(await ledger.openRepo(REPO)).toMatchObject({ ok: false, error: { code: "container_unreachable" } });
  expect(await shown()).toBeNull();
  await openReady();
});

test("開いている途中に main を止めても、台は最後まで開く。全部を止めると、理由を出してやめる", async () => {
  await mainUp();
  expect((await ledger.openRepo(REPO)).ok).toBe(true);
  const id = units()[0];
  boxOf("main").up = false;
  await until("main lost", () => phaseOf("main") === "stopped");
  await settled("ready");
  expect(units()).toEqual([id]);

  await reset({ MAX_CONTAINERS: "2" });
  expect((await ledger.openRepo(REPO)).ok).toBe(true);
  expect((await api.stop()).ok).toBe(true);
  await settled("failed");
  expect(await shown()).toMatchObject({ error: { code: "repo_open_stopped" } });
});

test("開いて、頼んで、止まった会話は、履歴からその台で開き直せる。放っておけば自分で止まる", async () => {
  const id = await openReady();
  const t = talk(id);
  await until("left alone, the unit stops", () => !units().length, 40 * MIN);
  expect(await ledger.openSession(t.threadId)).toMatchObject({ ok: true, unit: true, path: `/threads/${boxOf(id).home.environment}/${t.threadId}` });
  await until("unit running again", () => phaseOf(`container:${id}`) === "running");
  expect([Object.keys(boxOf(id).home.threads), boxOf(id).home.repos]).toEqual([[t.threadId], [REPO]]);
  expect(phaseOf("main")).toBe("none");
});

test("枠が2台とも run と main で埋まった後、run が終われば開ける", async () => {
  await mainUp();
  const r = await post();
  await until("run running", () => run(r.id).state === "running");
  expect((await ledger.openRepo(REPO)).ok).toBe(false);
  github.pulls.push({ number: 1, branch: run(r.id).branch });
  endTurn(Object.values(boxOf(r.container!).home.threads)[0]);
  await until("run unit stopped", () => !units().length);
  await openReady();
});
