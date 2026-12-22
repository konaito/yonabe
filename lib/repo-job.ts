// 画面の「リポジトリを開く」の仕事（#97、docs/08 の「画面から開く」）。一度に1つだけで、台帳が repoJob に持つ。
// clone は、開くために起こした専用の台が自分の alarm で行う。main では行わない
import { MAX_TRIES } from "./links";
import { msg, type Text } from "./messages";

export type RepoJob = {
  name: string;
  state: "queued" | "opening" | "ready" | "failed";
  at: number;
  tries: number;
  /** 開く台。無いのは、main で開いていた版が残したもの */
  container?: string;
  error?: Text;
};
/** 台帳が台に渡す仕事と、台が返す結果 */
export type RepoWork = { open: string };
export type RepoDone = { cloned: boolean; added: boolean; ms: number } | { error: Text };

export const pending = (j: RepoJob | undefined): j is RepoJob => j?.state === "queued" || j?.state === "opening";
export const worn = (j: RepoJob) => j.tries >= MAX_TRIES;
/** 仕事を書いてから、台帳が台を数えるまでの余裕 */
const LAUNCH_MS = 60_000;
/** 進める台がもう無い仕事を、失敗として読む。書いた直後に台帳が切れると、待ちの仕事だけが残るため */
export function repoJobSeen(j: RepoJob | undefined, up: (container: string | undefined) => boolean, now: number): RepoJob | undefined {
  if (!pending(j) || up(j.container) || (j.container !== undefined && now - j.at < LAUNCH_MS)) return j;
  return { ...j, state: "failed", error: msg("repo_open_stopped") };
}
