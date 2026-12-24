// コンテナの state.mjs の退避と復元（#3）。壊れた退避で元の場所を消さないことと、退避に入れない記録の場所
import { afterAll, expect, mock, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";

const bucket = new Map<string, Buffer>();
mock.module("void/storage", () => ({ createStorage: () => ({ get: async (k: string) => (bucket.has(k) ? { body: new Blob([new Uint8Array(bucket.get(k)!)]).stream() } : null) }) }));
const { Backups } = await import("../lib/backup");
const { seal } = await import("../lib/crypto");
type Container = import("../lib/container").Container;

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "yonabe-backup-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const gnuTar = Bun.spawnSync(["tar", "--version"]).stdout.toString().includes("GNU tar");
if (!gnuTar && process.env.CI) throw new Error("GNU tar is required in CI");

type Files = Record<string, string>;
function put(base: string, files: Files) {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), body);
  }
}
function place(name: string, files: Files) {
  const at = { home: join(dir, name, "home"), run: join(dir, name, "run") };
  mkdirSync(at.home, { recursive: true });
  mkdirSync(at.run, { recursive: true });
  put(at.home, files);
  return at;
}
function state(at: { home: string; run: string }, key: Buffer, ...args: string[]) {
  const r = Bun.spawnSync(["bun", join(root, "container/state.mjs"), ...args], { env: { ...process.env, AGENT_CLOUD_HOME: at.home, AGENT_CLOUD_RUN: at.run, AGENT_CLOUD_BACKUP_KEY: key.toString("base64") } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
/** 退避の形（IV、AES-256-GCM の zstd の tar、認証タグ）を、state.mjs を通さずに作る。前の版の退避を戻せることの控え */
function sealed(name: string, key: Buffer, files: Files) {
  const src = join(dir, `${name}-src`);
  mkdirSync(src, { recursive: true });
  put(src, files);
  const tar = Bun.spawnSync(["tar", "-cf", "-", "-C", src, ...readdirSync(src)], { env: { ...process.env, COPYFILE_DISABLE: "1" } }).stdout;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([iv, cipher.update(zstdCompressSync(tar)), cipher.final(), cipher.getAuthTag()]);
}
const flip = (b: Buffer, at: number) => {
  const c = Buffer.from(b);
  c[at]! ^= 1;
  return c;
};

const key = randomBytes(32);
const big = randomBytes(3 * 1024 * 1024).toString("base64");
const backup = sealed("whole", key, { "work/new.txt": "new", "work/big.txt": big, ".claude/skills/a/SKILL.md": "new" });
const BROKEN: [string, Buffer][] = [
  ["先頭の1バイトが違う", flip(backup, 20)],
  ["途中の1バイトが違う", flip(backup, backup.length >> 1)],
  ["認証タグが違う", flip(backup, backup.length - 1)],
  ["半分で切れた", backup.subarray(0, backup.length >> 1)],
  ["最後の1バイトが無い", backup.subarray(0, backup.length - 1)],
  ["短すぎる", backup.subarray(0, 28)],
];

test("restore は、平文の tar を書かずに退避を戻し、退避のファイルを残さない", () => {
  const at = place("ok", { "work/old.txt": "old" });
  writeFileSync(join(at.run, "restore.bin"), backup);
  // 平文の tar をここに書く版は、書けずに落ちる
  mkdirSync(join(at.run, "restore.tar"));
  const r = state(at, key, "restore");
  expect(r).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(r.out)).toEqual({ ms: expect.any(Number), checkMs: expect.any(Number), size: backup.length });
  expect(readFileSync(join(at.home, "work/new.txt"), "utf8")).toBe("new");
  expect(readFileSync(join(at.home, "work/big.txt"), "utf8") === big).toBe(true);
  expect(existsSync(join(at.home, "work/old.txt"))).toBe(false);
  expect(readdirSync(at.run)).toEqual(["restore.tar"]);
});
test.each(BROKEN)("restore は、壊れた退避（%s）で元の場所を消さずに落ち、次の退避を戻せる", (name, body) => {
  const at = place(`restore-${name}`, { "work/old.txt": "old" });
  writeFileSync(join(at.run, "restore.bin"), body);
  expect(state(at, key, "restore").code).toBe(1);
  expect(readFileSync(join(at.home, "work/old.txt"), "utf8")).toBe("old");
  expect(existsSync(join(at.home, "work/new.txt"))).toBe(false);
  writeFileSync(join(at.run, "restore.bin"), backup);
  expect(state(at, key, "restore").code).toBe(0);
  expect(readFileSync(join(at.home, "work/new.txt"), "utf8")).toBe("new");
});
test("一番新しい退避が壊れていれば、印を付けて1つ前の退避に戻る。戻した退避の内訳を持つ", async () => {
  const at = place("fallback", { "work/old.txt": "old" });
  const secret = Buffer.alloc(32, "k").toString("base64");
  const keyBox = await seal(key.toString("base64"), secret, "backup-key");
  bucket.set("workspaces/main/2.bin", flip(backup, backup.length >> 1));
  bucket.set("workspaces/main/1.bin", backup);
  const kept = new Map<string, unknown>([["backups", [2, 1].map((n) => ({ object: `workspaces/main/${n}.bin`, keyBox, size: backup.length, at: n, live: false }))]]);
  const kv = { get: async (k: string) => kept.get(k), put: async (k: string, v: unknown) => void kept.set(k, v) } as unknown as DurableObjectStorage;
  const homes: boolean[] = [];
  const container = {
    restore: async (body: ReadableStream, k: string) => {
      writeFileSync(join(at.run, "restore.bin"), Buffer.from(await new Response(body).arrayBuffer()));
      const r = state(at, Buffer.from(k, "base64"), "restore");
      homes.push(existsSync(join(at.home, "work/old.txt")));
      if (r.code) throw new Error(r.err);
      return { size: JSON.parse(r.out).size, sendMs: 3, checkMs: 1, unpackMs: 2 };
    },
  } as unknown as Container;
  const b = new Backups(kv, { AGENT_CLOUD_SECRET: secret, STORAGE: {} as R2Bucket }, "main", container, async () => {});
  expect(await b.restoreLatest()).toBe(1);
  expect(homes).toEqual([true, false]);
  expect(readFileSync(join(at.home, "work/new.txt"), "utf8")).toBe("new");
  expect(kept.get("backups")).toMatchObject([{ at: 2, broken: true }, { at: 1 }]);
  expect(kept.get("restoreFallback")).toMatchObject({ from: 1, skipped: 1 });
  expect(b.restored).toEqual({ size: backup.length, sendMs: 3, checkMs: 1, unpackMs: 2 });
});
test.each(BROKEN)("claude-apply は、壊れた写し（%s）で元の skill を消さずに落ちる", (name, body) => {
  const at = place(`apply-${name}`, { ".claude/skills/old/SKILL.md": "old" });
  writeFileSync(join(at.run, "claude-config-in.bin"), body);
  expect(state(at, key, "claude-apply").code).toBe(1);
  expect(readFileSync(join(at.home, ".claude/skills/old/SKILL.md"), "utf8")).toBe("old");
  expect(readdirSync(at.run)).toEqual([]);
});
test("tar が展開できない中身は、復号できても失敗にする", () => {
  const at = place("not-tar", {});
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([iv, cipher.update(zstdCompressSync(randomBytes(4 * 1024 * 1024))), cipher.final(), cipher.getAuthTag()]);
  writeFileSync(join(at.run, "restore.bin"), body);
  const r = state(at, key, "restore");
  expect(r.code).toBe(1);
  expect(r.err).toContain("tar exit");
});

const DROPPED = [
  ".t3/userdata/logs/server.trace.ndjson",
  ".t3/userdata/logs/server.trace.ndjson.1",
  ".t3/userdata/logs/provider/events.log",
  ".t3/userdata/logs/event-loop-stalls.ndjson",
  ".claude/telemetry/1p_failed_events.x.json",
];
const KEPT = [
  ".t3/userdata/logs/terminals/terminal_a.log",
  ".t3/userdata/logs/unknown.log",
  ".t3/userdata/settings.json",
  ".claude.json",
  ".claude/projects/telemetry/s.jsonl",
  ...["work/demo", ".t3/worktrees/demo/w", ".t3/scratch/s"].flatMap((at) => ["logs/server.trace.ndjson", "logs/provider/events.log", "telemetry/a", ...DROPPED].map((x) => `${at}/${x}`)),
];
test.skipIf(!gnuTar)("save は、T3 Code の診断の記録と Claude Code の送り残しだけを外す。作業場所の同じ名前は残す", () => {
  const from = place("save", Object.fromEntries([...DROPPED, ...KEPT].map((x) => [x, "{}"])));
  expect(state(from, key, "save")).toMatchObject({ code: 0, err: "" });
  const to = place("saved", {});
  writeFileSync(join(to.run, "restore.bin"), readFileSync(join(from.run, "save.bin")));
  expect(state(to, key, "restore")).toMatchObject({ code: 0, err: "" });
  const found = readdirSync(to.home, { recursive: true, withFileTypes: true }).filter((x) => x.isFile()).map((x) => join(x.parentPath, x.name).slice(to.home.length + 1));
  expect(found.sort()).toEqual([...KEPT].sort());
});
