// コンテナの state.mjs の prune が、残すものを消さないこと（#105）
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "action-prune-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { env });
  expect(r.stderr.toString() + r.exitCode).toEndWith("0");
}
let n = 0;
function worktree(files: Record<string, string> = {}) {
  const home = join(dir, `h${n++}`);
  const repo = join(home, "work/app");
  const path = join(home, ".t3/worktrees/app/w");
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, ".gitignore"), ".env\nnode_modules\ndist\n");
  mkdirSync(join(repo, "packages/a"), { recursive: true });
  writeFileSync(join(repo, "packages/a/package.json"), "{}");
  git("-C", repo, "add", ".");
  git("-C", repo, "commit", "-q", "-m", "a");
  git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git("-C", repo, "worktree", "add", "-q", path, "-b", "w", "origin/main");
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(path, name, ".."), { recursive: true });
    writeFileSync(join(path, name), body);
  }
  return { home, path };
}
function prune(w: { home: string; path: string }, more: Record<string, string> = {}) {
  const r = Bun.spawnSync([process.execPath, join(root, "container/state.mjs"), "prune", w.path], { env: { ...env, ...more, AGENT_CLOUD_HOME: w.home, AGENT_CLOUD_RUN: join(dir, "run") } });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  return { ...JSON.parse(r.stdout.toString()), left: existsSync(w.path) };
}
const GONE = { removed: true, left: false };
const kept = (reason: string) => ({ removed: false, reason, left: true });

test("無視されたファイルが node_modules だけなら消す", () => {
  expect(prune(worktree())).toEqual(GONE);
  expect(prune(worktree({ "node_modules/x/index.js": "1", "packages/a/node_modules/y.js": "1" }))).toEqual(GONE);
});

test("node_modules のほかに無視されたファイルがあれば残す", () => {
  const w = worktree({ ".env": "A=1" });
  expect(prune(w)).toEqual(kept("ignored"));
  expect(existsSync(join(w.path, ".env"))).toBe(true);
  expect(prune(worktree({ ".env": "A=1", "node_modules/x.js": "1" }))).toEqual(kept("ignored"));
  expect(prune(worktree({ "dist/a.js": "1" }))).toEqual(kept("ignored"));
  expect(prune(worktree({ "my_node_modules/.env": "A=1" }))).toEqual(kept("ignored"));
});

test("無視されたファイルを調べられなければ残す", () => {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const real = Bun.which("git")!;
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" --ignored "*) exit 1;; esac\nexec ${real} "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const w = worktree({ ".env": "A=1" });
  expect(prune(w, { PATH: `${bin}:${process.env.PATH}` })).toMatchObject({ removed: false, left: true });
});

test("変更のある worktree と push していない worktree は残す", () => {
  expect(prune(worktree({ "new.txt": "x" }))).toEqual(kept("dirty"));
  const w = worktree();
  git("-C", w.path, "commit", "-q", "--allow-empty", "-m", "b");
  expect(prune(w)).toEqual(kept("unpushed"));
});
