// コンテナの操作の窓口。どのコンテナかは containerOf の id で決める。getSandbox を呼ぶのはこのファイルだけにする。
//
// getSandbox は呼ぶたびに設定を丸ごと上書きし、enableInternet の既定は false。省いた呼び出しが1回でもあると、
// 次の起動から Anthropic に届かなくなる。必ず OPTIONS を渡す。
import { getSandbox } from "void/sandbox";
import type { RestoreTiming } from "./backup";
import type { ClaudeAuth } from "./claude-auth";
import { claudeLaunchEnv } from "./egress";
import { EGRESS_CA } from "./egress-intercept";
import { dropCaps, type Hide } from "./exec-caps";
import { archiveFailure, type Head, saysNoThread } from "./links";
import { managedMcp } from "./mcp-servers";
import { settingsManagedMcp } from "./settings-chat";
import { AppError, msg, textOf } from "./messages";
import type { ThreadCopy } from "./transcript";
import { askedOf, holdingTasks, type Asked } from "./runs";
import { isT3Providers, T3_DEFAULTS_ARGV, T3_DEFAULTS_SCRIPT, T3_PROVIDERS_ARGV, T3_PROVIDERS_SCRIPT, T3_SETTINGS, type T3Providers } from "./t3-settings";

/** 入口のコンテナの id。プロジェクトの無い会話と、画面が使う（#4） */
export const MAIN_CONTAINER = "main";
/**
 * Workspace の alarm が1分ごとに触る間は動き続ける。alarm が途切れたら、この時間で Cloudflare が止める（止め忘れの保険）。
 * 止めるかどうかの本来の判断は lib/limits.ts の stopReason
 */
const OPTIONS = { enableInternet: true, inactivityTimeoutMs: 5 * 60_000 } as const;

const DIR = "/tmp/agent-cloud";
export const SAVE_FILE = `${DIR}/save.bin`;
const RESTORE_FILE = `${DIR}/restore.bin`;
const CLAUDE_CONFIG_FILE = `${DIR}/claude-config.bin`;
const CLAUDE_CONFIG_IN = `${DIR}/claude-config-in.bin`;

/**
 * envNeed は、コンテナの中の Claude が action-env need で知らせた名前（container/repo-env.mjs take の出力）。
 * projectStarts は、action-project start の頼み（container/projects.mjs takeStarts の出力）。
 * codexAuthAt は、Codex のログインのファイルを最後に書いた時刻で、無ければ null。この3つは古いイメージには無い。
 * latestTurnAt は、t3 の記録の一番新しいターンの依頼か終わりの時刻。前の版のイメージと、ターンの無いコンテナは返さない（#72）
 */
export type Turns = { active: number; waiting: number; completed: number; failed: number; latestTurnAt?: unknown; codexAuthAt?: number | null; envNeed?: unknown; projectStarts?: unknown; /** since を渡したときの、動いた会話（#94）。前の版のイメージは返さない */ moved?: unknown };
export type Saved = { path: string; size: number; ms: number; live: boolean };
export type ClaudeConfigSaved =
  | { changed: false; fingerprint: string }
  | { changed: true; fingerprint: string; path: string; size: number; ms: number; settings: "copied" | "none" | "link" | "unreadable" };
export type GitHubSetup = { default: string | null; tokens: { owner: string | null; token: string; name: string; email: string }[] };
/**
 * 決まった命令の run で、台帳が開けて渡す分。env は HOME と PATH のほかに渡す全部（repo の環境変数と Claude の目印）。
 * redact は出力で値を伏せる名前で、repo の環境変数だけを入れる。目印と設定の値（"1" など）まで伏せると、出力の数字が読めなくなる
 */
export type TaskLaunch = { argv: string[]; cwd: string; timeoutSec: number; env: Record<string, string>; redact: string[] };
/** container/task.mjs read の出力。exitCode はシグナルで終わったら 128+番号、走らなかったら null。lost は始めた後に監督を見失ったこと */
export type TaskSeen = {
  state: "running" | "done" | "missing";
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stopped: boolean;
  lost: boolean;
  spawnError: string | null;
  bytes: number;
  tail: string;
  startedAt: number | null;
  endedAt: number | null;
};
export type StartedThread = { threadId: string; projectId: string; runId: string | null };
export class McpAuthError extends AppError {
  constructor() {
    super(msg("t3_mcp_unauthorized"));
  }
}
export type ThreadRead = {
  status: string;
  pendingRequestCount: number;
  runCount: number;
  /** ターンの終わりを待たせる背面の作業（サブエージェントなど）の数 */
  background: number;
  worktreePath: string | null;
  branch: string | null;
  link: string | null;
  latestRunId: string | null;
  /** 最新のターンの error の項目と、最後の返事 */
  failureText: string;
  lastReply: string;
  asked: Asked[];
};
type Message = { type: string; text?: string | null; position: number; itemId?: string; textTruncated?: boolean; nextTextOffset?: number | null };
/** t3 v0.1.16 の t3_thread_read は、1件の文を maxCharsPerItem（2万字まで）で切り、続きを itemId と textOffset で読ませる */
const ITEM_MAX = 20_000;
/** Worker のメモリは128MB。文字列と、JSON を解いたものを一緒に持つ */
const SNAPSHOT_MAX = 8 * 1024 * 1024;
/**
 * 何も書かなければ capability を全部外して流す。env を渡すときは、会話の側から読ませない値かを hide に書く（lib/exec-caps.ts）。
 * user: "root" は外さない。会話が書き換えられるファイルを読み書きしない命令だけに使う
 */
type RunOptions = { timeoutMs: number } & ({ env?: undefined; hide?: Hide; user?: undefined } | { env: Record<string, string>; hide: Hide | false; user?: undefined } | { env?: Record<string, string>; user: "root" });

export function containerOf(id: string) {
  const openSandbox = () => getSandbox(id, { ...OPTIONS });

  async function run(argv: string[], opts: RunOptions) {
    const sb = await openSandbox();
    const r = await sb.run(opts.user ? argv : dropCaps(argv, opts.hide || undefined), { cwd: "/home/node", ...(opts.env ? { env: opts.env } : {}), ...(opts.user ? { user: opts.user } : {}), signal: AbortSignal.timeout(opts.timeoutMs) });
    const text = (b: ArrayBuffer) => new TextDecoder().decode(b);
    // 標準エラーだけを載せる。鍵は引数にも標準エラーにも出ない（env で渡している）
    if (r.exitCode !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} (exit ${r.exitCode}): ${text(r.stderr).trim().slice(-400)}`);
    return text(r.stdout);
  }

  /** env は、会話の側から読ませない値として渡す */
  const tool = async (script: string, args: string[], timeoutMs: number, env?: Record<string, string>) =>
    JSON.parse(await run(["node", `/opt/agent-cloud/${script}`, ...args], env ? { timeoutMs, env, hide: "values" } : { timeoutMs }));
  const state = async <T>(args: string[], timeoutMs: number, env?: Record<string, string>) => (await tool("state.mjs", args, timeoutMs, env)) as T;

  const running = async () => (await openSandbox()).running();
  const destroy = async () => (await openSandbox()).destroy();
  /** コンテナを起こす。最初の exec が起動を待つ。イメージを置いた直後の最初の起動は約100秒かかったので長めに待つ */
  const boot = () => run(["mkdir", "-p", DIR], { timeoutMs: 300_000 });
  /**
   * GitHub と Anthropic への HTTPS は Worker が受ける（lib/egress.ts）。その証明書の CA を、git、gh、curl が読む OS の置き場に入れる。
   * CA は起動のたびに作られるので、イメージには焼けない。無ければ intercept が登録されていないので、起動を止める
   */
  const trustEgressCa = () =>
    run(["sh", "-c", 'test -s "$1" && cp "$1" /usr/local/share/ca-certificates/action-egress.crt && update-ca-certificates >/dev/null', "sh", EGRESS_CA], {
      timeoutMs: 60_000,
      user: "root",
    });
  /**
   * Claude の値はコンテナに渡さない。種類に合わせた目印だけを渡し、Worker の中継が本物に替える。
   * exec はイメージの ENV を継がず PATH だけを継ぐ（Cloudflare の Durable Object Container の exec）。t3 に要る値は env か start-t3.sh で渡す
   */
  /**
   * No project の会話から repo を始める頼みを拾うのは main だけなので、main 以外の台では t3 とその子の claude に入口でない印を渡し、
   * action-project と project-hook.sh に断らせる（#71）。印が無ければ入口として動く
   */
  const startT3 = (auth: ClaudeAuth | null, entrance = true) =>
    run(["/opt/agent-cloud/start-t3.sh"], { timeoutMs: 30_000, env: { ...claudeLaunchEnv(auth), ...(entrance ? {} : { ACTION_ENTRANCE: "0" }) }, hide: false });
  const stopT3 = () => run(["/opt/agent-cloud/stop-t3.sh"], { timeoutMs: 60_000 });
  const waitForT3 = () =>
    run(["sh", "-c", "i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=$((i+1)); [ $i -gt 600 ] && { tail -c 400 /tmp/agent-cloud/t3.log >&2; exit 1; }; sleep 0.2; done"], { timeoutMs: 150_000 });
  const issueBearer = async () => (await run(["t3", "auth", "session", "issue", "--token-only", "--ttl", "30d", "--label", "agent-cloud-worker"], { timeoutMs: 120_000, hide: "t3Token" })).trim();
  /** withEnv なら、足りない変数の知らせと、repo で始める頼みを読んでコンテナから消す。拾うのは1分ごとの見回りだけにする */
  const turns = (withEnv = false, since?: string) => state<Turns>(["turns", ...(withEnv ? ["--env"] : []), ...(since === undefined ? [] : [`--moved=${since}`])], 30_000);
  const metrics = () => state<Record<string, unknown>>(["metrics"], 30_000);
  const save = (live: boolean, key: string, withClaudeConfig = true) =>
    state<Saved>(["save", ...(live ? ["--live"] : []), ...(withClaudeConfig ? [] : ["--no-claude-config"])], 600_000, { AGENT_CLOUD_BACKUP_KEY: key });
  // 止めるときは保存の後、壊す前に流れる。止まったままコンテナの時間を延ばさないよう、退避より短く切る
  const saveClaudeConfig = (prev: string, key: string) => state<ClaudeConfigSaved>(["claude-save", prev], 120_000, { AGENT_CLOUD_BACKUP_KEY: key });

  const github = (args: string[], timeoutMs: number, env?: Record<string, string>) => tool("github.mjs", args, timeoutMs, env);
  /** コンテナの中の GitHub のトークンを丸ごと入れ替える。空なら全部消える */
  const applyGitHub = (g: GitHubSetup): Promise<{ tokens: number }> => github(["apply"], 30_000, { AGENT_CLOUD_GITHUB: JSON.stringify(g) });
  /** clone か取り込みをして、t3 のプロジェクトに足す。何度呼んでもよい */
  const openRepo = (repo: string): Promise<{ path: string; cloned: boolean; added: boolean }> => github(["open", repo], 360_000);

  /**
   * 登録した MCP を、managed settings の drop-in で Claude Code に渡す。歯止めの入った managed-settings.json は書き換えない。
   * 次に始まる claude から効く。/etc は退避に入らないので、起こすたびに置き直す。登録が無ければ、ファイルを置かない。
   * 設定の台には、外部の MCP の名前を置かず、設定のチャットの MCP だけを置く（docs/11）。
   * exec の umask が 0 の実行環境がある（手元の docker exec）。置き場を作る前に umask を決めないと、会話が置き場に自分の drop-in を足せる
   */
  const applyMcp = (names: string[], settings = false) =>
    run(["sh", "-c", 'umask 022; d=/etc/claude-code/managed-settings.d; f=$d/50-action-mcp.json; if [ -z "$ACTION_MCP" ]; then rm -f "$f"; exit; fi; mkdir -p "$d" && chmod 755 "$d" && printf "%s\\n" "$ACTION_MCP" > "$f.tmp" && mv "$f.tmp" "$f"'], {
      timeoutMs: 30_000,
      user: "root",
      env: { ACTION_MCP: settings ? JSON.stringify(settingsManagedMcp()) : names.length ? JSON.stringify(managedMcp(names)) : "" },
    });

  // ---- repo ごとの環境変数
  //
  // 値は exec の環境変数で渡し、/tmp/agent-cloud/env/<owner>/<repo>.sh に書く。/tmp は退避に入らない。
  // 台本は失敗しても値を標準エラーに出さない（run() は標準エラーの末尾をエラーの文に載せる）
  const repoEnv = (args: string[], env?: Record<string, string>) => tool("repo-env.mjs", args, 30_000, env);
  /** その repo の変数を丸ごと入れ替える。空なら消える */
  const putRepoEnv = (repo: string, vars: Record<string, string>): Promise<{ names: number }> => repoEnv(["put", repo], { AGENT_CLOUD_REPO_ENV: JSON.stringify(vars) });
  const clearRepoEnv = (): Promise<{ cleared: boolean }> => repoEnv(["clear"]);
  /** 足りない変数の知らせを読み、コンテナから消す */
  const takeEnvReports = (): Promise<unknown> => repoEnv(["take"]);

  // ---- 決まった命令の run（container/task.mjs、docs/04 の「決まった命令の run」）
  //
  // 命令は監督のプロセスが切り離して走らせ、終わりと出力の末尾をファイルに書く。Worker は start の後すぐ戻り、毎分の見回りで read する。
  // exec を開いたまま待たない（#57）。命令は repo のコードを動かすので、値を渡す start も capability を全部外す（docs/03）

  /** 受けたときの commit を run ごとの作業場所に取り出し、命令を走らせる。同じ run の2回目は走らせずに started が false */
  const startTask = async (a: { run: string; repo: string; commit: string } & TaskLaunch): Promise<{ started: boolean }> =>
    JSON.parse(
      await run(["node", "/opt/agent-cloud/task.mjs", "start", a.run], {
        timeoutMs: 180_000,
        env: { ACTION_TASK: JSON.stringify({ repo: a.repo, commit: a.commit, cwd: a.cwd, argv: a.argv, timeoutSec: a.timeoutSec, env: a.env, redact: a.redact }) },
        hide: false,
      }),
    );
  const task = async (args: string[], timeoutMs: number) => JSON.parse(await run(["node", "/opt/agent-cloud/task.mjs", ...args], { timeoutMs }));
  /** 状態と、台本が値を伏せた後の出力の末尾 */
  const readTask = (run: string): Promise<TaskSeen> => task(["read", run], 30_000);
  /** 動いていれば組ごと止め、作業場所（worktree）だけを消す。状態と出力の末尾は残すので、後で read できる */
  const stopTask = (run: string): Promise<TaskSeen> => task(["stop", run], 60_000);
  /** 動いていれば組ごと止めてから、状態と作業場所を消す */
  const cleanTask = (run: string): Promise<{ removed: boolean }> => task(["clean", run], 120_000);

  // ---- No project の会話から対象の repo を選ぶ道具（container/projects.mjs）

  /** 候補の道具が読むファイルを置く。書き終えてから名前を替え、途中のものを読ませない */
  async function putProjectFile(name: "projects.json" | "project-links.json", body: unknown) {
    await (await openSandbox()).files.writeFile(`${DIR}/${name}.tmp`, JSON.stringify(body));
    await run(["mv", "-f", `${DIR}/${name}.tmp`, `${DIR}/${name}`], { timeoutMs: 30_000 });
  }
  /** repo で始める頼みを読み、コンテナから消す。画面が数秒ごとに呼ぶので、頼みが無いときは node を起こさない */
  const takeProjectStarts = async (): Promise<unknown> =>
    JSON.parse(await run(["sh", "-c", 'ls /tmp/agent-cloud/project-start/*.json >/dev/null 2>&1 || { echo "[]"; exit 0; }; exec node /opt/agent-cloud/projects.mjs take'], { timeoutMs: 30_000 }));

  // ---- t3 の既定のモデルと、Codex と Antigravity の既定
  //
  // t3 のサーバーの設定（~/.t3/userdata/settings.json）の defaultModelSelection。t3 の画面で新しく始める会話と、モデルを省いた
  // t3 thread start に効く（t3 v0.1.16 で確かめた）。t3 は動いている間もこのファイルを読み直す。プロジェクトの既定を書く
  // MCP の t3_project_update は、外から発行できるトークンでは断られる（docs/04）。t3 の SQLite には触らない。
  // 同じファイルの providerInstances に、Codex と Antigravity を止めておく設定を書く（lib/t3-settings.ts、docs/09）
  /**
   * t3 の既定のモデルを model にする。欄が空のときと、前に action が入れた値（prev）のままのときだけ書く。
   * Codex と Antigravity は、欄が無いときだけ止める。人が t3 の設定で選んだ値は、どちらも上書きしない。今ある会話のモデルは変わらない
   */
  const applyT3Defaults = async (model: string, prev: string | null, providers?: T3Providers): Promise<{ written: boolean; current: string | null; disabled: string[]; enabled?: string[] }> =>
    JSON.parse(
      await run([...T3_DEFAULTS_ARGV, T3_SETTINGS, model, prev ?? "", ...(providers ? [JSON.stringify(providers)] : [])], {
        timeoutMs: 30_000,
        env: { ACTION_T3_DEFAULTS_SCRIPT: T3_DEFAULTS_SCRIPT },
        hide: false,
      }),
    );
  /** main の Codex と Antigravity の有効の値。会話の台に写す（#63）。ほかの欄は読み出さない */
  const readT3Providers = async (): Promise<T3Providers> => {
    const v: unknown = JSON.parse(await run([...T3_PROVIDERS_ARGV, T3_SETTINGS], { timeoutMs: 30_000, env: { ACTION_T3_PROVIDERS_SCRIPT: T3_PROVIDERS_SCRIPT }, hide: false }));
    if (!isT3Providers(v)) throw new AppError(msg("t3_settings_unreadable"));
    return { codex: v.codex, antigravity: v.antigravity };
  };

  async function bearerWorks(bearer: string) {
    const sb = await openSandbox();
    const r = await sb.fetch(3780, new Request("http://localhost:3780/api/auth/session", { headers: { authorization: `Bearer ${bearer}` } }));
    if (!r.ok) return false;
    return ((await r.json()) as { authenticated?: boolean }).authenticated === true;
  }

  /** t3 が初めて起動したときに作り、退避に入る id（#4）。読めなければ null */
  async function environmentId(): Promise<string | null> {
    const sb = await openSandbox();
    const r = await sb.fetch(3780, new Request("http://localhost:3780/.well-known/t3/environment"));
    if (!r.ok) return null;
    const id = ((await r.json().catch(() => null)) as { environmentId?: unknown } | null)?.environmentId;
    return typeof id === "string" && id.length > 0 ? id : null;
  }

  async function t3Version(): Promise<string> {
    const r = await (await openSandbox()).fetch(3780, new Request("http://localhost:3780/.well-known/t3/environment"));
    const v = r.ok ? ((await r.json()) as { serverVersion?: unknown }).serverVersion : null;
    if (typeof v !== "string") throw new Error(`t3 environment: HTTP ${r.status}`);
    return v;
  }

  /** t3 の画面が会話を開くときの snapshot。t3 は、コマンドの出力や diff の本文をここから抜いて返す */
  async function threadSnapshot(bearer: string, threadId: string): Promise<unknown> {
    const headers = { authorization: `Bearer ${bearer}`, "x-t3-orchestration-protocol": "2" };
    const r = await (await openSandbox()).fetch(3780, new Request(`http://localhost:3780/api/orchestration/threads/${encodeURIComponent(threadId)}`, { headers }));
    if (!r.ok || !r.body) throw new Error(`t3 thread snapshot: HTTP ${r.status}`);
    const parts: string[] = [];
    const text = new TextDecoder();
    let size = 0;
    for (const reader = r.body.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > SNAPSHOT_MAX) {
        await reader.cancel();
        throw new Error(`t3 thread snapshot is over ${SNAPSHOT_MAX} bytes`);
      }
      parts.push(text.decode(value, { stream: true }));
    }
    return JSON.parse(parts.join("") + text.decode());
  }
  /** 会話1つの中身（lib/transcript.ts）。行を開いたときの中身は、t3 の DB から読む */
  async function threadCopy(bearer: string, threadId: string): Promise<ThreadCopy> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, ng) => (timer = setTimeout(() => ng(new Error("t3 thread snapshot: timeout")), 20_000)));
    try {
      const view = await Promise.race([threadSnapshot(bearer, threadId), late]);
      return { view, ...(await state<Omit<ThreadCopy, "view">>(["transcript", threadId], 30_000)) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function readFile(path: string): Promise<ReadableStream<Uint8Array>> {
    const res = await (await openSandbox()).files.readFile(path);
    if (!res.body) throw new AppError(msg("backup_unreadable"));
    return res.body;
  }
  const readSaved = () => readFile(SAVE_FILE);
  const readClaudeConfig = () => readFile(CLAUDE_CONFIG_FILE);

  async function restore(body: ReadableStream<Uint8Array>, key: string): Promise<RestoreTiming> {
    const t0 = Date.now();
    await (await openSandbox()).files.writeFile(RESTORE_FILE, body);
    const sendMs = Date.now() - t0;
    const { size, checkMs, ms } = await state<{ ms: number; checkMs: number; size: number }>(["restore"], 600_000, { AGENT_CLOUD_BACKUP_KEY: key });
    return { size, sendMs, checkMs, unpackMs: ms - checkMs };
  }

  async function applyClaudeConfig(body: ReadableStream<Uint8Array>, key: string) {
    await (await openSandbox()).files.writeFile(CLAUDE_CONFIG_IN, body);
    return state<{ ms: number; size: number }>(["claude-apply"], 120_000, { AGENT_CLOUD_BACKUP_KEY: key });
  }

  // ---- API の run が使う t3 のスレッド
  //
  // 起こすのと続きを送るのは t3 の CLI（t3 thread start / send）。CLI は full-access の上限で t3 の MCP に入るので、
  // プロジェクトの既定の権限（full-access）でスレッドが起きる。外から発行できる MCP のトークンは approval-required が上限で、
  // full-access のスレッドへの送信と中止は断られた（docs/04）。読むのは、読むだけのトークンで t3 の MCP を直接呼ぶ。
  // 本文はファイルに置いて標準入力で渡す。issue の本文を引数に入れない

  const RUNS_DIR = `${DIR}/runs`;
  const MSG_DIR = `${DIR}/messages`;

  async function putMessage(name: string, text: string) {
    const sb = await openSandbox();
    await run(["mkdir", "-p", MSG_DIR], { timeoutMs: 30_000 });
    const file = `${MSG_DIR}/${name.replace(/[^A-Za-z0-9._-]/g, "_")}.md`;
    await sb.files.writeFile(file, text);
    return file;
  }

  /**
   * スレッドを worktree で起こす。base は origin/<既定のブランチ>、branch は run が決めた名前。
   * モデルはいつも渡す。省くと、既定のモデルの無いプロジェクトで t3 が断る
   */
  async function startThread(a: { path: string; base: string; branch: string; title: string; model: string; message: string; key: string }): Promise<StartedThread> {
    const file = await putMessage(a.key, a.message);
    const out = await run(
      ["sh", "-c", 'exec t3 thread start "$1" - --worktree "$2" --branch "$3" --title "$4" --provider claudeAgent --model "$6" --json < "$5"', "sh", a.path, a.base, a.branch, a.title, file, a.model],
      { timeoutMs: 180_000 },
    );
    const j = JSON.parse(out.trim().split("\n").pop() ?? "null") as Partial<StartedThread> | null;
    if (typeof j?.threadId !== "string") throw new AppError(msg("t3_thread_id_missing"));
    return { threadId: j.threadId, projectId: String(j.projectId ?? ""), runId: typeof j.runId === "string" ? j.runId : null };
  }

  /**
   * スレッドに続きを送る。動いていれば次のターンに並び、質問を待っていればその答えになる（t3 thread send）。
   * 再開と PR への直しも、この関数で送る
   */
  async function sendTurn(threadId: string, text: string, key: string): Promise<void> {
    const file = await putMessage(key, text);
    await run(["sh", "-c", 'exec t3 thread send "$1" - --json < "$2"', "sh", threadId, file], { timeoutMs: 120_000 });
  }

  /** そのスレッドの claude を止める。T3CODE_THREAD_ID で見分ける。t3 はそのターンを failed にする（docs/04） */
  const stopThread = (threadId: string) =>
    run(
      [
        "sh",
        "-c",
        'n=0; for p in $(pgrep -x claude); do if tr "\\0" "\\n" < /proc/$p/environ 2>/dev/null | grep -qxF "T3CODE_THREAD_ID=$1"; then kill -TERM "$p" 2>/dev/null && n=$((n+1)); fi; done; ' +
          'sleep 3; for p in $(pgrep -x claude); do if tr "\\0" "\\n" < /proc/$p/environ 2>/dev/null | grep -qxF "T3CODE_THREAD_ID=$1"; then kill -KILL "$p" 2>/dev/null; fi; done; echo $n',
        "sh",
        threadId,
      ],
      { timeoutMs: 30_000 },
    );

  /** 歯止め（container/agent-context.sh）が run のスレッドを見分けるファイル */
  async function writeRunFile(name: string, body: string) {
    await run(["mkdir", "-p", RUNS_DIR], { timeoutMs: 30_000 });
    await (await openSandbox()).files.writeFile(`${RUNS_DIR}/${name}`, body);
  }

  /**
   * 全部の run のファイルを、まとめて書き直す。/tmp は退避しないので、起こすたびに t3 を立てる前に呼ぶ。
   * 書かないと、API のスレッドを人が t3 の画面から再開したときに、歯止めが画面のスレッドとして扱う
   */
  async function writeRunFiles(files: Record<string, string>) {
    await run(["mkdir", "-p", DIR], { timeoutMs: 30_000 });
    await (await openSandbox()).files.writeFile(`${DIR}/runfiles.json`, JSON.stringify(files));
    return state<{ written: number }>(["runfiles"], 60_000);
  }

  /** PR が終わった worktree を片付ける。変更があるもの、push していないもの、node_modules のほかに無視されたファイルがあるものは消さない（state.mjs の prune） */
  const pruneWorktree = (path: string) => state<{ removed: boolean; reason?: string }>(["prune", path], 120_000);

  /** worktree に残るもの。kept は、origin の base より進んだコミットがあるか、同じ名前のブランチを push したとき。読むだけ */
  const worktreeLeft = (path: string, branch: string, base: string) => state<{ kept: boolean; changes: boolean }>(["left", path, branch, base], 30_000);

  /** t3 の MCP を読むだけのトークン。subject が mcp-client でないと /mcp は受けない */
  const issueMcpToken = async () =>
    (await run(["t3", "auth", "session", "issue", "--subject", "mcp-client", "--scope", "orchestration:read", "--ttl", "30d", "--label", "action-runs", "--token-only"], { timeoutMs: 120_000, hide: "t3Token" })).trim();

  async function mcpPost(token: string, body: unknown, session?: string) {
    const sb = await openSandbox();
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    };
    if (session) headers["mcp-session-id"] = session;
    const post = async () => {
      const r = await sb.fetch(3780, new Request("http://localhost:3780/mcp", { method: "POST", headers, body: JSON.stringify(body) }));
      return { r, text: await r.text() };
    };
    // Void の sandbox の中継が、前の接続を使い回したときに時々この文で落ちる（手元で7回に1回）。読むだけのトークンなので、もう一度送ってよい
    const { r, text } = await post().catch((e) => {
      if (!/connection closed unexpectedly/i.test(e instanceof Error ? e.message : "")) throw e;
      return post();
    });
    if (r.status === 401) throw new McpAuthError();
    if (!r.ok) throw new AppError(msg("t3_mcp_status", { status: r.status }));
    // 応答は JSON か、SSE の data: 行
    const json = r.headers.get("content-type")?.includes("event-stream")
      ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop() ?? "null"
      : text;
    return { session: r.headers.get("mcp-session-id") ?? session, msg: JSON.parse(json) as { result?: Record<string, unknown>; error?: { message?: string } } };
  }

  async function mcpTool(token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const init = await mcpPost(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "action", version: "1" } } });
    const { msg: reply } = await mcpPost(token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, init.session ?? undefined);
    const failed = (reason: string | undefined) => new AppError(reason ? msg("t3_mcp_error", { tool: name, reason: reason.slice(0, 300) }) : msg("t3_mcp_failed", { tool: name }));
    if (reply.error) throw failed(reply.error.message);
    const res = reply.result as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: { text?: string }[] } | undefined;
    if (res?.isError || !res?.structuredContent) throw failed(res?.content?.[0]?.text);
    return res.structuredContent;
  }

  /** t3_thread_read は質問を JSON の文字列にして途中で切るので、質問だけを返す道具で読む。読めなくても run の終わりは決められるので投げない */
  const readQuestions = async (token: string, threadId: string, ids: unknown): Promise<unknown[]> =>
    (
      await Promise.all(
        (Array.isArray(ids) ? ids : []).map((requestId) => mcpTool(token, "t3_pending_request", { action: "read", threadId, requestId }).then((r) => (Array.isArray(r.questions) ? r.questions : []), () => [])),
      )
    ).flat();

  /** スレッドの状態と、最新のターンの失敗の文と最後の返事と、答えを待っている質問 */
  async function readThread(token: string, threadId: string): Promise<ThreadRead> {
    const head = (await mcpTool(token, "t3_thread_read", { threadId, limit: 1, runLimit: 1 })) as { thread: Record<string, unknown> };
    const t = head.thread;
    const latest = typeof t.latestRunId === "string" ? t.latestRunId : null;
    const count = typeof t.itemCount === "number" ? t.itemCount : 0;
    const pending = typeof t.pendingRequestCount === "number" ? t.pendingRequestCount : 0;
    const tail = pending > 0 ? 100 : 30;
    let failureText = "";
    let lastReply = "";
    let approvals: unknown[] = [];
    if (latest && count > 0) {
      const page = (await mcpTool(token, "t3_thread_read", { threadId, view: "activity", afterPosition: Math.max(-1, count - 1 - tail), limit: tail, runLimit: 1, maxCharsPerItem: 2_000 })) as {
        items: { type: string; status?: string; runId?: string | null; text?: string | null; position: number }[];
      };
      // 自動で送った答えは次のターンに並び、latestRunId がそちらへ移る。許可の待ちは前のターンに残る
      approvals = page.items.filter((i) => i.type === "approval_request" && i.status === "waiting");
      const mine = page.items.filter((i) => i.runId === latest).sort((a, b) => a.position - b.position);
      failureText = mine.filter((i) => i.type === "error").map((i) => i.text ?? "").join("\n");
      lastReply = mine.filter((i) => i.type === "assistant_message").pop()?.text ?? "";
      if (failureText) failureText = `${failureText}\n${lastReply}`;
    }
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    return {
      status: String(t.status ?? "unknown"),
      pendingRequestCount: pending,
      runCount: typeof t.runCount === "number" ? t.runCount : 0,
      background: holdingTasks(t.pendingBackgroundTasks),
      worktreePath: str(t.worktreePath),
      branch: str(t.branch),
      link: str(t.link),
      latestRunId: latest,
      failureText,
      lastReply,
      asked: pending > 0 ? askedOf(await readQuestions(token, threadId, t.pendingQuestionRequestIds), approvals) : [],
    };
  }

  /** スレッドの状態だけ */
  const readHead = async (token: string, threadId: string): Promise<Head> =>
    ((await mcpTool(token, "t3_thread_read", { threadId, limit: 1, runLimit: 1 })) as { thread: Head }).thread;

  const hasThread = (token: string, threadId: string): Promise<boolean> =>
    readHead(token, threadId).then(
      () => true,
      (e) => {
        if (saysNoThread(textOf(e))) return false;
        throw e;
      },
    );

  /** 会話の発言を頭から読む。1000件まで */
  /** 会話の最初の本人の発言を、切らずに読む。action が渡した文を読むので、大きさは handover の上限で決まる。10回で打ち切る */
  async function firstMessage(token: string, threadId: string): Promise<string | null> {
    const r = (await mcpTool(token, "t3_thread_read", { threadId, view: "messages", afterPosition: -1, limit: 1, runLimit: 1, maxCharsPerItem: ITEM_MAX })) as { items: Message[] };
    const first = r.items.find((i) => i.type === "user_message");
    if (!first) return null;
    let text = first.text ?? "";
    let at = first.textTruncated ? (first.nextTextOffset ?? null) : null;
    for (let page = 0; at !== null && first.itemId && page < 10; page++) {
      const more = (await mcpTool(token, "t3_thread_read", { threadId, itemId: first.itemId, textOffset: at, runLimit: 1, maxCharsPerItem: ITEM_MAX })) as { items: Message[] };
      const m = more.items.find((i) => i.itemId === first.itemId);
      if (!m) break;
      text += m.text ?? "";
      at = m.textTruncated ? (m.nextTextOffset ?? null) : null;
    }
    return text;
  }
  async function readMessages(token: string, threadId: string): Promise<{ thread: Head; items: Message[] }> {
    const items: Message[] = [];
    let after = -1;
    for (let page = 0; ; page++) {
      const r = (await mcpTool(token, "t3_thread_read", { threadId, view: "messages", afterPosition: after, limit: 100, runLimit: 1, maxCharsPerItem: ITEM_MAX })) as {
        thread: Head;
        items: Message[];
        nextPosition?: number | null;
        hasMore?: boolean;
      };
      items.push(...r.items);
      if (!r.hasMore || typeof r.nextPosition !== "number" || r.nextPosition <= after || page >= 9) return { thread: r.thread, items };
      after = r.nextPosition;
    }
  }

  // ---- 戻した会話のアーカイブ
  //
  // t3 の MCP の t3_thread_organize は、外から発行できるトークンでは full-access のスレッドを断る（runtime_mode_escalation_denied）。
  // 本人が「戻す」を押したときだけ、画面の中継に使う bearer で、t3 の画面と同じ /ws の口に thread.archive を1回送る。
  // 文書に無い口で、t3 v0.1.16 で確かめた（docs/08）。送れる command をここで固定し、ほかのものは送れない形にする
  const ARCHIVE_MS = 10_000;
  async function archiveThread(bearer: string, threadId: string, commandId: string): Promise<void> {
    const sb = await openSandbox();
    const res = await sb.fetch(3780, new Request("http://localhost:3780/ws?orchestrationProtocol=2", { headers: { upgrade: "websocket", authorization: `Bearer ${bearer}` } }));
    const ws = res.webSocket;
    if (!ws) throw new AppError(msg("t3_archive_failed", { reason: `HTTP ${res.status}` }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      ws.accept();
      const reply = await new Promise<string>((ok, ng) => {
        timer = setTimeout(() => ng(new AppError(msg("t3_archive_failed", { reason: "timeout" }))), ARCHIVE_MS);
        ws.addEventListener("close", () => ng(new AppError(msg("t3_archive_failed", { reason: "closed" }))));
        ws.addEventListener("error", () => ng(new AppError(msg("t3_archive_failed", { reason: "socket" }))));
        ws.addEventListener("message", (e) => {
          const text = typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer);
          if (/"_tag":"(Exit|Defect)"/.test(text)) ok(text);
        });
        ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", payload: { type: "thread.archive", commandId, threadId }, headers: [] }));
      });
      const failed = archiveFailure(reply);
      if (failed !== null) throw new AppError(msg("t3_archive_failed", { reason: failed }));
    } finally {
      clearTimeout(timer);
      try {
        ws.close(1000);
      } catch {}
    }
  }

  return {
    openSandbox,
    running,
    destroy,
    boot,
    trustEgressCa,
    startT3,
    stopT3,
    waitForT3,
    issueBearer,
    turns,
    metrics,
    save,
    saveClaudeConfig,
    applyGitHub,
    openRepo,
    applyMcp,
    putRepoEnv,
    clearRepoEnv,
    takeEnvReports,
    startTask,
    readTask,
    stopTask,
    cleanTask,
    putProjectFile,
    takeProjectStarts,
    applyT3Defaults,
    readT3Providers,
    bearerWorks,
    environmentId,
    t3Version,
    threadCopy,
    readSaved,
    readClaudeConfig,
    restore,
    applyClaudeConfig,
    startThread,
    sendTurn,
    stopThread,
    writeRunFile,
    writeRunFiles,
    pruneWorktree,
    worktreeLeft,
    issueMcpToken,
    mcpTool,
    readThread,
    readHead,
    hasThread,
    readMessages,
    firstMessage,
    archiveThread,
  };
}
export type Container = ReturnType<typeof containerOf>;
