// この repo は非公開なので、コメントや文書に書いた issue の番号は、公開版では別の issue を指すか、開けない。
// 書き出すとき（scripts/export-public.ts）に、決まった形の番号を外す。外れずに残ったものは NG にする。
// このファイルと test/issue-refs.test.ts も書き出されるので、番号をそのままの形では書かない

const N = String.raw`#\d+`;
const LIST = `${N}(?:、${N})*`;
/** 文書、試験、画面の文が、例として使う番号 */
const EXAMPLE = "#(?:12|34|123)(?![0-9])";

/** 上から順に当てる。外すと意味が変わりうる形（「（番号 の前）」など）は入れず、残して NG にする */
const RULES: [RegExp, string][] = [
  [new RegExp(`^Refs ${LIST}。`, "gm"), ""],
  [new RegExp(`(?<=[A-Za-z0-9])（${LIST}）(?=[ぁ-んァ-ヶ一-龠])`, "g"), " "],
  [new RegExp(`（${LIST}(?: の(?:コメント|指摘 \\d+|「[^」\\n]*」))?）`, "g"), ""],
  [new RegExp(`（${LIST}(?:、| のコメントにある(?=実測)| の(?=履歴|モデル)| で(?=確かめた))`, "g"), "（"],
  [new RegExp(`、${LIST}）`, "g"), "）"],
  [new RegExp(`${N} より前の`, "g"), "以前の版の"],
  [new RegExp(`人や ${N} が`, "g"), "人や API が"],
  [new RegExp(`^(\\s*(?://|#) )${N}: `, "gm"), "$1"],
  [new RegExp(`(^[\\s/*#]*|、)${N} の(?=再開|履歴|目印)`, "gm"), "$1"],
];

export const stripIssueRefs = (text: string): string => RULES.reduce((t, [re, to]) => t.replace(re, to), text);

// 文字参照（&#39;）、シェルの ${#1}、色（#18181b）、docker build の出力（#17 naming to …）は番号ではない
const LEFT = new RegExp(
  [
    String.raw`(?<![&{$])(?!${EXAMPLE})#\d{1,4}(?![0-9A-Za-z;]| naming to )`,
    `（${EXAMPLE}`,
    `${EXAMPLE} (?:の|で|から|より)`,
    String.raw`\bverify/issue-\d+`,
  ].join("|"),
);

/** 番号が残っている行 */
export const leftIssueRefs = (file: string, text: string): string[] =>
  text.split("\n").flatMap((line, i) => (LEFT.test(line) ? [`${file}:${i + 1} この repo の issue の番号`] : []));

const ts = new Bun.Transpiler({ loader: "ts" });

/** コメントと、試験や確認の名前（test("…")、want "…"）を除いた中身。文書は動かないので null */
export function codeOf(file: string, text: string): string | null {
  if (/\.(?:ts|mjs)$/.test(file)) return ts.transformSync(text).replace(/\btest\((["'`]).*?\1,/g, "test(");
  if (/\.md$/.test(file)) return null;
  return text.split("\n").map((l) => l.replace(/(^|\s)#\s.*$/, "").replace(/\bwant ".*?"/, "want").trimEnd()).join("\n");
}
