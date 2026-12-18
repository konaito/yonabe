import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { root, sourceFiles } from "./files";
import { emptyReadPasses } from "./shell";

const PRELUDE = [
  "api() { curl -sS \"$URL/$2\"; }",
  'js() { printf %s "$1" | agent-browser eval --stdin | jq -r .; }',
  'server() { api GET mcp | jq -c --arg n "$1" \'.servers[]|select(.name==$n)\'; }',
  'ex() { docker exec "$C" sh -c "$1" 2>&1; }',
  'check() { if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "FAIL: $1"; bad=1; fi; }',
  'see() { check "$1" "$(js "$2" | jq -r tostring)" "${3-true}"; }',
].join("\n");
const check = (body: string) => emptyReadPasses(`${PRELUDE}\n${body}\n`);

describe("読めなかった回も通る比較を見つける", () => {
  const hits: [string, string][] = [
    ["読み込みを grep -c に渡して 0 を期待する（#78）", `check x "$(grep -cF -f <(printf '%s\\n' "$v") <<<"$(api GET mcp)$(curl -sS "$URL")" || true)" 0`],
    ["空を期待する", 'check x "$(api GET status)" ""'],
    ["つないだ読み込みの1つに空を期待する", "check x \"$(js 'a') $(server b)\" \"mcp_oauth_denied \""],
    ["-z", '[ -z "$(docker exec "$C" find /x)" ] || fail y'],
    ["!=", '[ "$(api GET status)" != "$before" ] && echo changed'],
    ["wc -l に 0 を期待する", '[ "$(curl -s "$URL" | wc -l)" -eq 0 ]'],
    ["包んだ関数に空を渡す", 'see x "document.title" ""'],
    ["読む関数を呼ぶ関数", 'title() { js document.title; }\ncheck x "$(title)" ""'],
    ["別のファイルの worker_exec", 'st() { worker_exec values "$1" node /s.mjs "$2"; }\n[ -z "$(st c list)" ]'],
    ["別の台本の container-scan.sh", 'check x "$(printf %s "$v" | scripts/container-scan.sh "$C")" ""'],
  ];
  for (const [name, body] of hits) {
    test(`当たる: ${name}`, () => expect(check(body).length).toBeGreaterThan(0));
  }

  const misses: [string, string][] = [
    ["空でない値を期待する", 'check x "$(api GET status)" running'],
    ["先に変数に入れる", 'got="$(api GET status)"; check x "$got" ""'],
    ["期待が変数", 'check x "$(api GET status)" "$want"'],
    ["読まない $( )", 'check x "$(date +%s | tr -d 0-9)" ""'],
    ["grep -c に 0 でない値を期待する", 'check x "$(docker exec "$C" cat /f | grep -c y)" 1'],
    ["失敗の文も出す読み込み（2>&1）", "check x \"$(ex 'ls /x')\" \"\""],
    ["包んだ関数の既定の期待", 'see x "document.title"'],
    ["包んだ関数に 0 を渡す（読めなければ空）", 'see x "document.title" 0'],
    ["包んだ関数に JSON の空文字を渡す", "see x \"JSON.stringify(document.title)\" '\"\"'"],
    ["-n", '[ -n "$(api GET status)" ]'],
    ["空の枠が読み込みでない", "list=\"$(api GET mcp)\"\ncheck x \"$(js 'a') $(jq -c .b <<<\"$list\")\" \"|true \""],
    ["単引用符の中", "echo '[ -z \"$(api GET status)\" ]'"],
    ["コメント", '# check x "$(api GET status)" ""'],
    ["heredoc の中", 'cat <<EOF\ncheck x "$(api GET status)" ""\nEOF'],
  ];
  for (const [name, body] of misses) {
    test(`当たらない: ${name}`, () => expect(check(body)).toEqual([]));
  }

  test("行の番号と、書いた行をそのまま返す", () => {
    expect(emptyReadPasses('set -eu\napi() { curl -sS "$1"; }\n[ -z "$(api x)" ] || exit 1\n')).toEqual(['3: [ -z "$(api x)" ] || exit 1']);
  });
});

const scripts = sourceFiles("scripts").filter((f) => f.endsWith(".sh"));

test("scripts/ の台本は、読み込みの $( ) を、空か 0 を期待する比較にそのまま渡さない", () => {
  expect(scripts.length).toBeGreaterThan(20);
  const found = scripts.flatMap((f) => emptyReadPasses(readFileSync(join(root, f), "utf8")).map((hit) => `${f}:${hit}`));
  expect(found).toEqual([]);
});
