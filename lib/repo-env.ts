// repo ごとの環境変数の決まり。Durable Object から切り離し、test/repo-env.test.ts で確かめる。
// 値は Durable Object に seal して置き、コンテナには起動のたびと保存のたびに /tmp へ書く（container/repo-env.mjs）。
// Claude Code の SessionStart の hook が、そのセッションの repo のファイルを CLAUDE_ENV_FILE から読ませる（docs/03）
import { parseRepo } from "./github";
import { LEGACY_RESERVED_PREFIX } from "./legacy-names";
import { msg, type Msg } from "./messages";
import type { Run } from "./runs";

export type EnvVar = { box: string; savedAt: number };
export type EnvNeed = { at: number; threads: string[] };
/** repo は表示に使う最初の書き方。キーは小文字（envKey） */
export type RepoEnv = { repo: string; vars: Record<string, EnvVar>; need: Record<string, EnvNeed> };
export type EnvReport = { repo: string; names: string[]; thread: string | null };

export const envKey = (repo: string) => `env:${repo.toLowerCase()}`;
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const THREAD = /^[A-Za-z0-9:._-]{1,200}$/;
const MAX_VALUE_BYTES = 32 * 1024;
export const MAX_VARS = 50;
export const MAX_REPOS = 100;
/** container/repo-env.mjs に exec の環境変数1つで渡す。Linux の1つの文字列の上限（128KiB）より小さくする */
const MAX_JSON_BYTES = 100_000;
const MAX_NEED = 50;
const MAX_REPORTS = 50;
const MAX_REPORT_NAMES = 20;
/** これより前に終えた run は、値を保存しても続けない */
export const RESUME_WINDOW_MS = 7 * 24 * 3_600_000;

// Bash のたびに読むので、managed settings で固定した git の hooksPath、目印、CA、PATH を上書きできる名前は受けない。
// bash の読み取り専用の名前（UID など）は、値を読む1行ごと失敗させ、その repo の Bash を動かなくする。
// GitHub のトークンは画面の GitHub の欄で預かる（コンテナには目印だけを置く）。
// container/action-env.sh にも同じ一覧があり、test/repo-env.test.ts が比べる
export const RESERVED_NAMES = [
  ..."PATH HOME USER LOGNAME SHELL PWD OLDPWD SHLVL IFS PS4 ENV CDPATH TMPDIR TERM UID EUID PPID GROUPS SHELLOPTS".split(" "),
  ..."NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS GITHUB_TOKEN DO_NOT_TRACK SSL_CERT_FILE SSL_CERT_DIR CURL_CA_BUNDLE REQUESTS_CA_BUNDLE HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY".split(" "),
] as const;
export const RESERVED_PREFIXES = ["GIT_", "GH_", "ANTHROPIC_", "CLAUDE", "T3CODE_", "ACTION_", LEGACY_RESERVED_PREFIX, "AGENT_CLOUD_", "LD_", "BASH"] as const;
const RESERVED = new Set<string>(RESERVED_NAMES);

export function checkName(name: unknown): Msg | null {
  if (typeof name !== "string" || !ENV_NAME.test(name)) return msg("env_name_invalid");
  const upper = name.toUpperCase();
  if (RESERVED.has(upper) || RESERVED_PREFIXES.some((p) => upper.startsWith(p))) return msg("env_name_reserved", { name });
  return null;
}

export function checkValue(value: unknown): Msg | null {
  if (typeof value !== "string" || value === "" || value.includes("\0")) return msg("env_value_invalid");
  if (new TextEncoder().encode(value).length > MAX_VALUE_BYTES) return msg("env_value_too_long", { max: MAX_VALUE_BYTES / 1024 });
  return null;
}

/** 1つの repo の全部の値（平文）。保存する前に、足した後の形で確かめる */
export function checkRepoSize(vars: Record<string, string>): Msg | null {
  if (Object.keys(vars).length > MAX_VARS) return msg("env_repo_too_many", { max: MAX_VARS });
  if (new TextEncoder().encode(JSON.stringify(vars)).length > MAX_JSON_BYTES) return msg("env_repo_too_large");
  return null;
}

export const emptyEnv = (repo: string): RepoEnv => ({ repo, vars: {}, need: {} });

export function publicEnv(e: RepoEnv) {
  return {
    repo: e.repo,
    vars: Object.entries(e.vars)
      .map(([name, v]) => ({ name, savedAt: v.savedAt }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    need: Object.entries(e.need)
      .map(([name, n]) => ({ name, at: n.at }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** container/repo-env.mjs take の出力。コンテナの中の Claude が書けるので、信用しない入力として形と数を確かめる */
export function parseReports(raw: unknown): EnvReport[] {
  if (!Array.isArray(raw)) return [];
  const out: EnvReport[] = [];
  for (const x of raw.slice(0, MAX_REPORTS)) {
    if (typeof x !== "object" || x === null) continue;
    const r = x as Record<string, unknown>;
    const repo = parseRepo(r.repo);
    if (!repo || repo !== r.repo || !Array.isArray(r.names)) continue;
    const names = [...new Set(r.names.filter((n): n is string => typeof n === "string" && checkName(n) === null))].slice(0, MAX_REPORT_NAMES);
    if (!names.length) continue;
    out.push({ repo, names, thread: typeof r.thread === "string" && THREAD.test(r.thread) ? r.thread : null });
  }
  return out;
}

/** 保存済みの名前は足さない。数が上限なら、新しい名前は捨てる */
export function addNeed(e: RepoEnv, names: string[], thread: string | null, at: number): RepoEnv {
  const need = { ...e.need };
  for (const name of names) {
    if (e.vars[name]) continue;
    const prev = need[name];
    if (!prev && Object.keys(need).length >= MAX_NEED) continue;
    const threads = prev?.threads ?? [];
    need[name] = { at, threads: thread && !threads.includes(thread) ? [...threads, thread].slice(-20) : threads };
  }
  return { ...e, need };
}

/** name を保存したとき、ほかに足りない名前が残っていないスレッド。before は保存する前の形 */
export function readyThreads(before: RepoEnv, name: string): string[] {
  const waiting = before.need[name]?.threads ?? [];
  return waiting.filter((t) => !Object.entries(before.need).some(([n, x]) => n !== name && x.threads.includes(t)));
}

/** 値を保存した後に、同じスレッドへ続きを並べる run */
export function resumable(runs: Run[], e: RepoEnv, now: number): Run[] {
  return runs.filter(
    (r) =>
      r.kind !== "task" &&
      r.repo.toLowerCase() === e.repo.toLowerCase() &&
      r.state === "failed" &&
      r.error?.kind === "needs-env" &&
      !r.envResumed &&
      Boolean(r.threadId) &&
      r.endedAt !== undefined &&
      now - r.endedAt <= RESUME_WINDOW_MS &&
      (r.envNeeded ?? []).length > 0 &&
      (r.envNeeded ?? []).every((n) => Boolean(e.vars[n])),
  );
}

/** 続きの文。Claude への依頼なので英語だけ */
export const envReadyText = (names: string[]) =>
  `The repository environment variables you reported as missing are now set: ${names.join(", ")}. Every Bash command reads them, so they are available from your next command. Do not print their values. Continue the original task and finish it as the original request said.`;

/**
 * issue に1回書くコメント。読む人の言語は分からないので英語で書く。action のホスト名は書かない（公開の repo に導入先が出る）。
 * 名前は checkName を通ったものだけが来る
 */
export function needsEnvComment(r: Pick<Run, "id" | "branch" | "repo">, names: string[]): string {
  return `Claude Code on the action app needs repository environment variables that are not set (run ${r.id}, branch ${r.branch}):

${names.map((n) => `- \`${n}\``).join("\n")}

The owner can set them on the action page, under Repository environment variables for ${r.repo}. When all of them are saved, the action app continues this run in the same session.

Values are never written here.`;
}
