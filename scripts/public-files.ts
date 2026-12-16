// 公開版に載せないファイルの表。載せるのは git が追跡しているファイルから DROP を除いたもの。
// 新しいファイルは自動で載るので、載せたくないものはここに足す

type Drop = {
  re: RegExp;
  why: string;
  /** 持ち主の値が入っている記録。この repo の中でも、値の検査から外す */
  ownerValues?: true;
};

export const DROP: Drop[] = [
  { re: /^void\.lock\.json$/, why: "導入ごとの記録。公開版では gitignore", ownerValues: true },
  { re: /^docs\/0[12]-/, why: "開発の記録。要る数字は README に写した", ownerValues: true },
  { re: /^\.claude\/rules\/production\.md$/, why: "持ち主の本番と、書き出しの決まり" },
  { re: /^(deploy\/|\.github\/workflows\/(void-deploy|deploy-public)\.yml$)/, why: "持ち主の本番のデプロイ" },
  { re: /^scripts\/(e2e\.sh|concurrency\.sh|measure-start\.sh|cost\.py|proxy\.ts)$/, why: "docs/01 の試作だけで使う台本" },
  { re: /^scripts\/gen-history\.mjs$/, why: "docs/02 の計測で使う合成データの台本" },
];

export const isPublic = (file: string): boolean => !DROP.some((d) => d.re.test(file));
export const holdsOwnerValues = (file: string): boolean => DROP.some((d) => d.ownerValues && d.re.test(file));
