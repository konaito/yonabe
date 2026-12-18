import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "./files";
import { unsafeReads } from "./shell";

const PRELUDE = [
  'ab() { agent-browser --session x "$@"; }',
  'js() { printf %s "$1" | ab eval --stdin; }',
  "api() { js \"fetch('$1')\" | jq -r . ; }",
  "finished() { api metrics 2>/dev/null | jq -r .n || true; }",
  'delivery() { jq -r .x <<<"$1"; }',
].join("\n");
const check = (body: string) => unsafeReads(`${PRELUDE}\n${body}\n`);

describe("読み込みの失敗が止まらない形を見つける", () => {
  const hits: [string, string][] = [
    ["case の語", 'case "$(ab get url)" in x) ;; esac'],
    ["[ ] の中", '[ "$(api status)" = x ] && echo y'],
    ["[[ ]] の中", "[[ $(js 1) == 1 ]] && echo y"],
    ["2つ並べた代入", 'x="$(api mcp)$(js 2)"'],
    ["local と一緒の代入", "f() { local x=$(ab get url) || return 1; }"],
    ["コマンドの引数", 'jq -n --arg w "$(js 1)" .'],
    ["<<< の右", 'read -r a b <<<"$(finished)"'],
    ["<( )", "grep -f <(api mcp) f"],
    ["for の並び", "for x in $(api list); do :; done"],
    ["コマンドの前に置いた環境変数", "x=$(api status) env"],
    ["関数の中で || の無い代入", 'f() { x=$(api status); [ "$x" = 1 ]; }'],
    ["読む関数を呼ぶ関数", 'g() { api status | jq .k; }\n[ "$(g)" = 1 ]'],
  ];
  for (const [name, body] of hits) {
    test(`当たる: ${name}`, () => expect(check(body).length).toBeGreaterThan(0));
  }

  const misses: [string, string][] = [
    ["代入の右辺全体", "x=$(api status)"],
    ["|| で受けた代入", 'x="$(ab get url)" || x=""'],
    ["|| の後の代入", '[ -n "$e" ] || e=$(api status)'],
    ["die の文の中", "die \"読めない: $(ab get text '#e')\""],
    ["読まない $( ) の引数", "printf '%s' \"$(printf %s \"$1\" | jq -Rs .)\" | ab eval --stdin"],
    ["読まない $( ) の case", 'case "$(delivery "$s")" in sent) ;; esac'],
    ["読まない $( ) の [ ]", '[ "$(date +%s)" -gt 1 ]'],
    ["関数の中で die で受けた代入", 'f() { x=$(api status) || die "x"; }'],
    ["関数の中で || true を中に持つ代入", "f() { s=$(api status || true); }"],
    ["単引用符の中", "echo 'case \"$(ab get url)\" in'"],
    ["コメント", '# [ "$(api status)" = x ]'],
  ];
  for (const [name, body] of misses) {
    test(`当たらない: ${name}`, () => expect(check(body)).toEqual([]));
  }
});

test("scripts/cloud.sh は、ブラウザから読んだ値を、読めなければ止まる形か、|| で受けた形で使う", () => {
  expect(unsafeReads(readFileSync(join(root, "scripts/cloud.sh"), "utf8"))).toEqual([]);
});
