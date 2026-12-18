import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, sourceFiles } from "./files";
import { codeOutsideQuotes } from "./shell";

const HELPER = join(root, "scripts/on-exit.sh");
const BASH = "/bin/bash";
const CLEANED = "echo CLEANED >&2";
const isBash3 = Bun.spawnSync([BASH, "-c", "echo ${BASH_VERSINFO[0]}"]).stdout.toString().trim() === "3";

function run(body: string, { cleanup = CLEANED, raw = false, env = {} }: { cleanup?: string; raw?: boolean; env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "yonabe-on-exit-"));
  const file = join(dir, "t.sh");
  const register = raw ? `trap "$T_CLEANUP" EXIT` : `. "$T_HELPER"\non_exit "$T_CLEANUP"`;
  writeFileSync(file, `set -euo pipefail\n${register}\n${body}\n`);
  const r = Bun.spawnSync([BASH, file], { env: { PATH: process.env.PATH ?? "", T_HELPER: HELPER, T_CLEANUP: cleanup, ...env } });
  const err = r.stderr.toString();
  return { code: r.exitCode, cleaned: err.split("\n").filter((l) => l === "CLEANED").length, err };
}

describe("scripts/on-exit.sh を /bin/bash で流す", () => {
  const cases: [string, string, number | "nonzero"][] = [
    ["finish で終わると 0", "echo a; finish", 0],
    ["finish に 0 を渡すと 0", 'bad=0; finish "$bad"', 0],
    ["finish に 1 を渡すと 1", 'bad=1; finish "$bad"', 1],
    ["exit 1 は 1 のまま", "exit 1", 1],
    ["exit 2 は 2 のまま", "exit 2", 2],
    ["set -e で止まると 0 以外", "false; finish", "nonzero"],
    ["直前のコマンドが 0 で、未定義の変数で止まると 0 以外", 'x=1; echo "$UNDEF"; finish', "nonzero"],
    ["直前のコマンドが 1 で、未定義の変数で止まると 0 以外", '[ a = b ] && :; echo "$UNDEF"; finish', "nonzero"],
    ["関数の中の未定義の変数で止まると 0 以外", 'f() { echo "$UNDEF"; }; f; finish', "nonzero"],
    ["関数に渡し忘れた引数で止まると 0 以外", "f() { local v=$1; }; f; finish", "nonzero"],
    ["finish を通らずに最後まで流れると 0 以外", "echo a", "nonzero"],
    ["finish を通らない exit 0 は 0 以外", "exit 0", "nonzero"],
    ["$(...) の中の exit 0 は外の台本を終えない", 'v=$(echo a; exit 0); [ "$v" = a ]; finish', 0],
    ["後始末を張り直した後に未定義の変数で止まっても 0 以外", `on_exit '${CLEANED}'; echo "$UNDEF"; finish`, "nonzero"],
  ];
  for (const [name, body, want] of cases) {
    test(name, () => {
      const r = run(body);
      if (want === "nonzero") expect(r.code).not.toBe(0);
      else expect(r.code).toBe(want);
      expect(r.cleaned).toBe(1);
    });
  }

  test("後始末の中の未定義の変数は、後始末を止めず、終了コードも変えない", () => {
    const cleanup = `echo "$NOPE"; ${CLEANED}`;
    expect(run("finish", { cleanup })).toMatchObject({ code: 0, cleaned: 1 });
    expect(run('echo "$UNDEF"', { cleanup }).code).not.toBe(0);
  });

  test("環境の ON_EXIT_FINISHED は finish の代わりにならない", () => {
    expect(run('echo "$UNDEF"', { env: { ON_EXIT_FINISHED: "1" } }).code).not.toBe(0);
  });

  test("finish を通らずに 0 で終わったことを、標準エラーに書く", () => {
    expect(run("echo a").err).toContain("finish を通らずに終わった");
    expect(run("finish").err).not.toContain("finish を通らずに終わった");
    expect(run("exit 2").err).not.toContain("finish を通らずに終わった");
  });

  test.skipIf(!isBash3)("bash 3.2 では、trap を直に張ると、未定義の変数で止まっても 0 が返る（この決まりを置く理由）", () => {
    expect(run('x=1; echo "$UNDEF"', { raw: true }).code).toBe(0);
    expect(run('x=1; echo "$UNDEF"', { raw: true, cleanup: 'code=$?; exit "$code"' }).code).toBe(0);
  });
});

const scripts = sourceFiles("scripts", "container", ".claude", ".github")
  .filter((f) => f.endsWith(".sh") && f !== "scripts/on-exit.sh")
  .map((file) => ({ file, src: readFileSync(join(root, file), "utf8") }))
  .map((s) => ({ ...s, code: codeOutsideQuotes(s.src) }));
const strict = scripts.filter((s) => /^\s*set -[a-z]*u/m.test(s.code));
const users = scripts.filter((s) => /(^|[;&|{]\s*)on_exit\s/m.test(s.code));

describe("台本の決まり", () => {
  test("set -u を持つ台本は、EXIT の trap を直に張らず、on_exit で後始末を登録する", () => {
    const raw = strict.filter((s) => /(^|[;&|{]\s*)trap\s[^;\n]*\b(EXIT|0)\s*($|;)/m.test(s.code)).map((s) => s.file);
    expect(raw).toEqual([]);
  });

  test("on_exit を使う台本は、scripts/on-exit.sh を読み込む", () => {
    expect(users.filter((s) => !/(^|;)\s*(\.|source)\s+[^\n]*on-exit\.sh/m.test(s.src)).map((s) => s.file)).toEqual([]);
  });

  test("on_exit を使う台本は、成功で抜けるところで exit でなく finish を呼ぶ", () => {
    const found = users.flatMap((s) =>
      [...s.code.matchAll(/(?:^|[\s;&|{(!])exit(?=[\s;)}]|$)[ \t]*([^\s;&|)}]*)/gm)]
        .filter((m) => !/^[1-9]\d*$/.test(m[1] ?? ""))
        .map((m) => `${s.file}: exit ${m[1]}`),
    );
    expect(found).toEqual([]);
  });

  test("on_exit を使う台本は、最後の行で finish を呼ぶ", () => {
    const last = (code: string) => code.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
    expect(users.filter((s) => !/^finish\b/.test(last(s.code))).map((s) => s.file)).toEqual([]);
  });

  test("on_exit を使う台本と scripts/on-exit.sh は、/bin/bash で構文が通る", () => {
    for (const file of ["scripts/on-exit.sh", ...users.map((s) => s.file)]) {
      const r = Bun.spawnSync([BASH, "-n", join(root, file)]);
      expect({ file, err: r.stderr.toString(), code: r.exitCode }).toEqual({ file, err: "", code: 0 });
    }
  });

  test("引用符の中、コメント、ヒアドキュメントの exit と trap は数えない", () => {
    const src = [
      "set -eu",
      "on_exit 'rm -f x'",
      `want "a" 1 "x" "echo x; [ \\$? = 0 ] && exit 0 || exit 1"`,
      `v="$(docker exec "$C" sh -c 'cat f || echo "{}"' | jq '.x')"`,
      "# exit 0",
      "node - <<'EOF'",
      "process.exit(0); exit 0",
      "EOF",
      "trap_like=1",
      "finish",
    ].join("\n");
    const code = codeOutsideQuotes(src);
    expect(code).not.toMatch(/\bexit\b/);
    expect(code).toContain("finish");
    expect(codeOutsideQuotes("a\nexit 0\n")).toContain("exit 0");
  });
});
