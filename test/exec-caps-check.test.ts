import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerOf, EXIT, exitCodeOf, ScriptFailed, Unverified } from "../scripts/exec-caps-docker";
import { root } from "./files";

// 偽の docker。plan の1行目の形で1回動き、その行を消す。run は、渡された目印つきの sh を手元でそのまま流す
const STUB = `#!/bin/bash
dir=$(dirname "$0")
step=$(head -n 1 "$dir/plan")
sed -i.bak 1d "$dir/plan"
echo "\${step:-none} $1" >> "$dir/calls"
wrap=
while [ $# -gt 0 ]; do
  if [ "$1" = sh ] && [ "\${2:-}" = -c ]; then wrap=$3; break; fi
  shift
done
case "$step" in
  lost) echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; exit 1 ;;
  silent) exit 1 ;;
  cut) eval "\${wrap%%;*}"; exit 137 ;;
  run) sh -c "$wrap" ;;
  *) echo "plan に無い呼び出し" >&2; exit 99 ;;
esac
`;

function fake(plan: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "yonabe-exec-caps-"));
  writeFileSync(join(dir, "plan"), plan.map((x) => `${x}\n`).join(""));
  writeFileSync(join(dir, "docker"), STUB);
  chmodSync(join(dir, "docker"), 0o755);
  const notes: string[] = [];
  const d = dockerOf({ bin: join(dir, "docker"), waits: [0, 0], note: (text) => notes.push(text) });
  const calls = () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []);
  return { dir, d, notes, calls, talk: (script: string) => d.sh([], "c", ["setpriv", "--no-new-privs"], script) };
}
const thrown = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e as Error;
  }
  throw new Error("投げなかった");
};
const stream = (chunks: string[]) => new Response(new Blob(chunks)).body!;

test("コンテナの中の台本が通れば、標準出力を返す", () => {
  const f = fake(["run"]);
  expect(f.talk("echo hi; echo warn >&2")).toBe("hi");
  expect(f.notes).toEqual([]);
});

test("コンテナの中で始まる前に失敗した docker exec は、決めた回数までやり直す。エラー文が無い終了コード1も同じに扱う", () => {
  const f = fake(["lost", "silent", "run"]);
  expect(f.talk("echo hi")).toBe("hi");
  expect(f.calls()).toEqual(["lost exec", "silent exec", "run exec"]);
  expect(f.notes).toEqual([expect.stringContaining("Cannot connect to the Docker daemon"), expect.stringContaining("エラー文なし")]);
  expect(f.notes[0]).toContain("始める前に失敗した（docker の終了コード 1）");
});

test("やり直しても始まらなければ、確かめを終えられなかったとして投げる", () => {
  const f = fake(["lost", "lost", "lost", "run"]);
  const e = thrown(() => f.talk("echo hi"));
  expect(e).toBeInstanceOf(Unverified);
  expect(e.message).toContain("3回流して、1度も始まらなかった: echo hi");
  expect(f.calls()).toHaveLength(3);
});

test("始まった台本が0以外で終わったら、やり直さない。docker の失敗とは別の型で投げる", () => {
  const f = fake(["run", "run"]);
  const e = thrown(() => f.talk(`echo x >> ${f.dir}/ran; [ 1 = 2 ]`));
  expect(e).toBeInstanceOf(ScriptFailed);
  expect(e).not.toBeInstanceOf(Unverified);
  expect(e.message).toContain("終了コード 1 で終わった");
  expect([f.calls(), readFileSync(join(f.dir, "ran"), "utf8")]).toEqual([["run exec"], "x\n"]);
});

test("途中で切れた docker exec は、台本がどこまで進んだか分からないので、やり直さない", () => {
  const f = fake(["cut", "run"]);
  const e = thrown(() => f.talk("echo hi"));
  expect(e).toBeInstanceOf(Unverified);
  expect(e.message).toContain("途中で切れた（docker の終了コード 137）");
  expect(f.calls()).toEqual(["cut exec"]);
});

test("docker の命令そのものの失敗は、確かめを終えられなかったとして投げる", () => {
  const f = fake(["silent"]);
  const e = thrown(() => f.d.must(f.d.raw(["run", "-d", "image"]), "コンテナを起こせなかった"));
  expect(e).toBeInstanceOf(Unverified);
  expect(e.message).toBe("コンテナを起こせなかった（docker の終了コード 1）: エラー文なし");
});

test("終了コードは、外れた期待があれば1、確かめを終えられなかっただけなら3、どちらも無ければ0", () => {
  expect([exitCodeOf({ failed: 0, unverified: 0 }), exitCodeOf({ failed: 0, unverified: 2 }), exitCodeOf({ failed: 1, unverified: 2 }), exitCodeOf({ failed: 1, unverified: 0 })]).toEqual([0, 3, 1, 1]);
  expect(EXIT).toEqual({ pass: 0, fail: 1, unverified: 3 });
});

test("Worker の命令の標準エラーから、始まりの目印だけを外し、始まったかを返す", async () => {
  const d = dockerOf();
  const read = async (chunks: string[]) => {
    const s = d.splitStart(stream(chunks));
    return [await new Response(s.rest).text(), await s.started];
  };
  expect(await read([d.startLine.slice(0, 5), `${d.startLine.slice(5)}\nfatal: x\n`, "more\n"])).toEqual(["fatal: x\nmore\n", true]);
  expect(await read([`${d.startLine}\n`])).toEqual(["", true]);
  expect(await read(["Cannot connect to the Docker daemon\n"])).toEqual(["Cannot connect to the Docker daemon\n", false]);
  expect(await read([d.startLine.slice(0, 5)])).toEqual([d.startLine.slice(0, 5), false]);
  expect(await read([])).toEqual(["", false]);
});

test("exec-caps-check.ts は、docker がコンテナを起こせないと、FAIL の1でなく3で終わる", () => {
  const f = fake(["lost", "lost"]);
  const r = Bun.spawnSync(["bun", join(root, "scripts/exec-caps-check.ts"), "yonabe:none"], { env: { ...process.env, PATH: `${f.dir}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString().trim().split("\n");
  expect(f.calls()).toEqual(["lost run", "lost rm"]);
  expect(out[0]).toBe("UNVERIFIED: 台本を途中で止めた。この後の項目は確かめていない");
  expect(out[1]).toContain("コンテナを起こせなかった（docker の終了コード 1）: Cannot connect to the Docker daemon");
  expect(out.at(-1)).toStartWith("UNVERIFIED（確かめを終えられなかった 1件。");
  expect(r.exitCode).toBe(3);
});
