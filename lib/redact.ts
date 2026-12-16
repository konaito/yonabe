/** ログと画面に出す文の最後の守り。値が混ざる道は作っていないが、外の道具のエラーの文に入っていても出さない */
export const redact = (s: string) => s.replace(/(sk-ant-|github_pat_|gh[a-z]_)[A-Za-z0-9_-]+/g, "$1…");
/** ログに出す英語の文 */
export const message = (e: unknown) => redact(e instanceof Error ? e.message : String(e)).slice(0, 500);
