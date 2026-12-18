// 動いている間の保存（checkpoint）をいつ取るか。Workspace の Durable Object の1分ごとの見回りが呼ぶ
import { recordedTurnAt } from "./limits";

export const CHECKPOINT_MS = 10 * 60_000;

export type CheckpointInput = {
  /** 対象の会話のターンを待つため、保存を後に回しているか（lib/links.ts の defersSave） */
  deferred: boolean;
  wasActive: boolean;
  active: boolean;
  now: number;
  savedAt: number;
  /** 前に見た Codex のログインのファイルの時刻。起動してから一度も見ていなければ undefined */
  seenCodexAuthAt: number | null | undefined;
  /** いまの時刻。ファイルが無ければ null、古いイメージで分からなければ undefined */
  codexAuthAt: number | null | undefined;
  /** t3 の記録の一番新しいターンの時刻（lib/container.ts の Turns）。前の版のイメージと run だけの台は undefined */
  latestTurnAt?: unknown;
};

/**
 * Codex のログインのファイルが書き換わったか。Codex は更新のたびに refresh token を替え、古いものは使えなくなる（docs/09）。
 * 起動の直後に初めて見た値と、消えたこと（ログアウト）は、変わったと数えない
 */
export const codexAuthChanged = (seen: number | null | undefined, now: number | null | undefined) =>
  seen !== undefined && now !== undefined && now !== null && now !== seen;

/**
 * ターンが終わった直後、長いターンの途中、Codex のログインが書き換わった直後に保存する。
 * 見回りの間に始まって終わったターンは、記録の時刻が前の保存より新しいことで知る（#75）。記録は会話が書き換えられるので、先の時刻は数えない
 */
export function checkpointDue(i: CheckpointInput): boolean {
  if (i.deferred) return false;
  if (i.wasActive && !i.active) return true;
  if (i.active && i.now - i.savedAt >= CHECKPOINT_MS) return true;
  if (!i.active && (recordedTurnAt(i.latestTurnAt, i.now) ?? -Infinity) > i.savedAt) return true;
  return codexAuthChanged(i.seenCodexAuthAt, i.codexAuthAt);
}
