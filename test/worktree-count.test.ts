// scripts/worktree-count.ts が作る sh を流し、消える数と残る理由を数えること、何も変えないこと、名前を出さないことを見る（#5）
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "./files";

const dir = mkdtempSync(join(tmpdir(), "action-count-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", AGENT_CLOUD_HOME: dir, AGENT_CLOUD_TOOLS: join(root, "container") };
function run(argv: string[], input?: string) {
  const r = Bun.spawnSync(argv, { env, cwd: root, stdin: input === undefined ? "ignore" : Buffer.from(input) });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const git = (...args: string[]) => expect(run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args])).toMatchObject({ code: 0 });
const DAY = 86_400_000;
const repo = join(dir, "work/app");
const trees = join(dir, ".t3/worktrees");
const row = (name: string, days: number, pr: string | null = null, more = {}) => ({
  threadId: name, worktreePath: `/home/node/.t3/worktrees/app/${name}`, status: "completed", updatedAt: Date.now() - days * DAY, pr: pr && { number: 1, url: "u", state: pr }, error: null, ...more,
});
const build = (sessions: object[], total = sessions.length) => {
  writeFileSync(join(dir, "history.json"), JSON.stringify({ sessions, total }));
  return run([process.execPath, "scripts/worktree-count.ts", join(dir, "history.json")]);
};

test("消えるものと残る理由を分けて数え、worktree を変えず、名前を出さない", () => {
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  git("-C", repo, "add", ".");
  git("-C", repo, "commit", "-q", "-m", "a");
  git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  const names = ["merged", "merged-env", "merged-new-env", "old", "old-dirty", "young", "open", "running", "orphan"];
  for (const n of names) git("-C", repo, "worktree", "add", "-q", join(trees, "app", n), "-b", n, "origin/main");
  writeFileSync(join(trees, "app/merged-env/.env"), "A=1");
  writeFileSync(join(trees, "app/merged-new-env/.env"), "A=1");
  writeFileSync(join(trees, "app/old-dirty/new.txt"), "x");
  const made = build([
    row("merged", 1, "merged"), row("merged-env", 1, "closed"), row("merged-new-env", 20, "merged", { worktreeKept: "ignored" }), row("old", 15), row("old-dirty", 15), row("young", 13),
    row("open", 30, "open"), row("running", 30, null, { status: "running" }), row("other-unit", 30, null, { container: "b" }),
  ]);
  expect(made.err).toBe("");
  const list = () => run(["find", dir, "-type", "f", "-newer", join(dir, "history.json")]).out;
  const before = list();
  const r = run(["sh"], made.out);
  expect(r.err).toBe("");
  const counts = Object.fromEntries(r.out.trim().split("\n").slice(0, -1).map((l) => [l.replace(/^.*MiB +/, ""), Number.parseInt(l, 10)]));
  expect(counts).toEqual({
    全部: 9, "消える: PRが閉じた(#107)": 1, "消える: 14日(#109で足す)": 1, "残る: 変更あり": 1, "残る: 無視されたファイル": 2, "残る: PRが開いている": 1, "残る: 14日たっていない": 1,
    "残る: 動いている、返事待ち": 1, "残る: 履歴に無い(戻した会話など)": 1, "退避と同じ圧縮(zstd -3)で: 全部": 9, "退避と同じ圧縮(zstd -3)で: 消える分を除く": 7,
  });
  expect(list()).toBe(before);
  for (const n of names) {
    expect(run(["git", "-C", join(trees, "app", n), "rev-parse", "HEAD"]).code).toBe(0);
    if (n.includes("-") || n === "orphan") expect(made.out + r.out).not.toContain(n);
  }
}, 30_000);

test("履歴が途中までなら、数えずに断る", () => {
  const r = build([row("a", 1)], 2);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("1 / 2件");
  expect(r.out).toBe("");
});
