// 預かっている GitHub のトークンの一覧。どの repo にどれを使うかの決まりはここだけに置き、test/github-tokens.test.ts で確かめる。
// fine-grained のトークンは1本で1つの owner（個人か organization）の repo しか扱えないので、owner ごとに入れられるようにする。
//
//   1. repo の owner に入れたものがあれば、それを使う
//   2. 無ければ、owner を決めずに入れたもの（owner: null。classic と gh のトークンだけ）を使う
//   3. それも無ければ使わない。どの owner のトークンが要るかを画面とエラーに出す
//
// 既定（defaultOf）は、repo が分からないときに使う1本。t3 の PR ボタンがこれを使う（docs/03）
import type { GitHubKind, GitHubUser } from "./github";

export type StoredToken = { owner: string | null; kind: GitHubKind; box: string; savedAt: number; user: GitHubUser };

const same = (a: string | null, b: string | null) => (a === null || b === null ? a === b : a.toLowerCase() === b.toLowerCase());

/** 同じ owner のものは置き換える。順番は変えない */
export function putToken(list: StoredToken[], t: StoredToken): StoredToken[] {
  return list.some((x) => same(x.owner, t.owner)) ? list.map((x) => (same(x.owner, t.owner) ? t : x)) : [...list, t];
}
export const removeToken = (list: StoredToken[], owner: string | null) => list.filter((x) => !same(x.owner, owner));
export const findToken = (list: StoredToken[], owner: string | null) => list.find((x) => same(x.owner, owner));

export const tokenFor = (list: StoredToken[], repo: string) => findToken(list, repo.split("/")[0]) ?? findToken(list, null);

/** 画面で選んだもの。選んでいないか、選んだものを消したときは、owner を決めないもの、無ければ最初に入れたもの */
export function defaultOf(list: StoredToken[], chosen: { owner: string | null } | undefined): StoredToken | undefined {
  return (chosen && findToken(list, chosen.owner)) ?? findToken(list, null) ?? list[0];
}
