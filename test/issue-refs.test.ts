import { expect, test } from "bun:test";
import { codeOf, leftIssueRefs, stripIssueRefs } from "../scripts/issue-refs";

// 書き出すときに番号を外すのはこのファイルも同じなので、番号は組み立てる
const a = "#" + 25;
const b = "#" + 7;

test("決まった形の番号を外し、残りが文として読める", () => {
  for (const [from, to] of [
    [`Refs ${b}。認証の情報をまとめる。`, "認証の情報をまとめる。"],
    [`## コンテナの外に置く（${a}）`, "## コンテナの外に置く"],
    [`絞り（${a}、${b}） | 許す repo`, "絞り | 許す repo"],
    [`続きの run（${a}）は、`, "続きの run は、"],
    [`（${a}、docs/03 の「外に置く」）。`, "（docs/03 の「外に置く」）。"],
    [`確かめた（Haiku 5.5、${a}）。`, "確かめた（Haiku 5.5）。"],
    [`弱めない（${a} の指摘 4）`, "弱めない"],
    [`範囲を持たない（${a} のコメント）`, "範囲を持たない"],
    [`始めない（${a} の「順番に並べる」）`, "始めない"],
    [`新しい値になる（${a} のコメントにある実測）。`, "新しい値になる（実測）。"],
    [`// ---- PR（${a} の履歴と PR への直し）`, "// ---- PR（履歴と PR への直し）"],
    [`作り直す（${a} で確かめた）`, "作り直す（確かめた）"],
    [`   * ${a} の再開も、この関数を使う`, "   * 再開も、この関数を使う"],
    [`hooksPath、${a} の目印、CA`, "hooksPath、目印、CA"],
    [`${a} より前の記録では日本語`, "以前の版の記録では日本語"],
    [`終わった後に人や ${a} が続きを頼んでも`, "終わった後に人や API が続きを頼んでも"],
    [`  // ${a}: model を省いた run`, "  // model を省いた run"],
  ]) {
    expect(stripIssueRefs(from)).toBe(to);
    expect(leftIssueRefs("f", to)).toEqual([]);
  }
});
test("例の番号、試験のデータ、番号でないものは、外さず、残っていても知らせない", () => {
  for (const s of [
    "`#12`のような番号", "repo と、#12 や 12 の形", "`#12` の形の番号", "Closes #N", "Closes #123", "octo/app の #12 が見つかりません", "pull request #34 is updated",
    "https://github.com/owner/repo/issues/12", "yonabe/issue-12-abc", "&#39;", '[ "${#1}" -le 128 ]', "color: #18181b; #71717b; #000000", `#${17} naming to docker.io/library/x`,
  ]) {
    expect(stripIssueRefs(s)).toBe(s);
    expect(leftIssueRefs("f", s)).toEqual([]);
  }
});
test("決まった形に当たらずに残った番号を、行で知らせる", () => {
  for (const s of [`理由は ${b} にある`, `${a} の作りでは`, `（${a} の後）`, `issue ${a}を読む`, `owner/repo${a}`, `（#${12}で決めた）`, `#${34} で絞った`, `artifacts/verify/issue-${11}/`]) {
    expect(leftIssueRefs("docs/x.md", `1行目\n${stripIssueRefs(s)}`)).toEqual(["docs/x.md:2 この repo の issue の番号"]);
  }
});
test("コメントと試験の名前だけが変わったかを見分ける", () => {
  const same = (file: string, from: string, to: string) => codeOf(file, from) === codeOf(file, to);
  expect(same("a.ts", "// x（1）\nexport const a = 1;", "// x\nexport const a = 1;")).toBe(true);
  expect(same("a.test.ts", 'test("x（1）", () => {});', 'test("x", () => {});')).toBe(true);
  expect(same("a.ts", 'export const a = "x（1）";', 'export const a = "x";')).toBe(false);
  expect(same("a.sh", "# x（1）\nrun a  # y（1）", "# x\nrun a  # y")).toBe(true);
  expect(same("a.sh", 'want "x（1）" 0 a', 'want "x" 0 a')).toBe(true);
  expect(same("a.sh", 'echo "x（1）"', 'echo "x"')).toBe(false);
});
