// 画面とエラーの文（lib/messages.ts）の抜け、言語の選び方、API の code、表の外に残った日本語を見る
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "vite";
import { GitHubError } from "../lib/github";
import { STATES } from "../lib/history";
import type { StopReason } from "../lib/limits";
import { errorBody, msg, pickLang, render, scriptText, TABLES, textOf, type Text } from "../lib/messages";
import { page } from "../lib/page";
import { failureComment, publicRun, type Run } from "../lib/runs";
import { sourceFiles } from "./files";

const JA = /[ぁ-んァ-ヶ一-龠、。「」（）]/;
const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test("どの文も2言語そろい、英語に日本語が混ざらず、差し込む値の名前が同じ", () => {
  for (const [name, table] of Object.entries(TABLES))
    for (const [key, pair] of Object.entries(table) as [string, readonly string[]][]) {
      const at = `${name}.${key}`;
      expect([at, pair.length]).toEqual([at, 2]);
      expect([at, pair.every((s) => s.trim().length > 0)]).toEqual([at, true]);
      expect([at, JA.test(pair[0])]).toEqual([at, false]);
      expect([at, new Set(holes(pair[1]))]).toEqual([at, new Set(holes(pair[0]))]);
    }
});

test("言語は Accept-Language で一番に望まれているもの。日本語のときだけ ja で、ほかは en", () => {
  for (const h of ["ja", "ja-JP", "JA-jp,en;q=0.5", "ja,en-US;q=0.9,en;q=0.8", "en;q=0.5, ja;q=0.9", "ja;q=1.0"]) expect([h, pickLang(h)]).toEqual([h, "ja"]);
  for (const h of [null, undefined, "", "*", "en", "en-US,en;q=0.9,ja;q=0.8", "fr,ja;q=0.5", "ja;q=0", "jam", ";;,,q="]) expect([h, pickLang(h)]).toEqual([h, "en"]);
});

// 呼ぶ側が読む名前。消す、改名するとここで落ちる。足したときは、この一覧にも足す
const CODES = `transcript_missing transcript_read_only environment_not_found session_other_container link_not_found link_source_running link_source_stopped link_start_interrupted link_update_interrupted link_stopped link_target_lost link_target_running link_container_limit link_source_unreadable link_unit_slow t3_settings_unreadable t3_archive_failed env_name_invalid env_name_reserved env_repo_too_large env_repo_too_many env_repos_too_many env_value_invalid env_value_too_long run_needs_env about_repo api_token_allow_empty api_token_allow_entry api_token_allow_invalid api_token_allow_too_many api_token_default_outside api_token_limit api_token_no_text api_token_out_of_scope api_token_text_flag_invalid api_token_malformed api_token_missing api_token_name_invalid api_token_not_found api_token_rejected
api_token_repo_invalid backup_other_container backup_missing backup_restore_failed backup_size_mismatch backup_unreadable backups_broken boot_failed
boot_interrupted ciphertext_short claude_auth claude_auth_invalid claude_error claude_key_rejected claude_key_unchecked claude_limit
claude_limit_hold claude_limit_previous claude_unreachable container_lost container_stopping container_unreachable destroy_failed disabled
github_forbidden github_not_found github_owner_invalid github_owner_not_found github_owner_unreadable github_repo_unreadable
github_reviews_failed github_reviews_unreadable github_scope_missing github_status github_token_invalid github_token_missing
github_token_not_found github_token_not_saved github_unauthorized github_unreachable github_user_unreadable id_invalid
idempotency_key_invalid internal_error invalid_body issue_closed issue_invalid issue_is_pr issue_not_found issue_or_pr mcp_issue_only model_invalid
limit_out_of_range limit_out_of_range_integer mcp_oauth_client_invalid mcp_oauth_client_refused mcp_oauth_client_user_mismatch mcp_oauth_denied mcp_oauth_exchange_refused mcp_oauth_issuer_mismatch mcp_oauth_no_registration mcp_oauth_refused mcp_oauth_registration_refused mcp_oauth_state_invalid
mcp_oauth_unreachable mcp_oauth_unreadable mcp_oauth_unsupported mcp_oauth_url_refused mcp_server_limit mcp_server_name_invalid mcp_server_no_tools mcp_server_not_found mcp_server_runs_invalid mcp_server_status
mcp_server_token_invalid mcp_server_token_refused mcp_server_too_many_tools mcp_server_tools_invalid mcp_server_unreachable mcp_server_url_invalid month_limit container_limit container_id_invalid environment_conflict new_invalid no_route not_running pr_from_fork pr_invalid pr_not_found pr_nothing_to_fix pr_only_fields pr_session_not_found
queue_full relay_code_refused repo_archived repo_busy repo_invalid repo_container_limit repo_month_limit repo_open_interrupted repo_open_stopped repo_required run_cancelled run_ended run_exists run_target_issue run_target_task github_file_unreadable task_invalid task_not_found task_exit task_timeout task_spawn_failed task_too_large task_lost task_needs_env
run_follow_up_failed run_issue_closed run_needs_input run_no_pr run_no_thread run_not_found run_pr_missing run_start_failed
run_queue_timeout run_start_interrupted run_thread_stopped run_timeout run_timeout_unreadable run_without_pr run_without_pr_reply save_failed secret_invalid
change_arguments_invalid change_empty change_form_invalid change_model_invalid change_not_found change_raise_too_high change_stale change_too_many
session_gone session_not_found settings_chat_container_limit source_invalid state_invalid stopped stopped_boot_failed stopped_by_user stopped_disabled stopped_idle
stopped_env_conflict stopped_key_changed stopped_lost stopped_month_limit stopped_session_limit stopping t3_mcp_error t3_mcp_failed t3_mcp_status
t3_mcp_unauthorized t3_thread_id_missing t3_token_rejected text_invalid thread_id_invalid unknown_field unknown_reason url_invalid`;
test("API の code は変わらない", () => {
  expect(Object.keys(TABLES.ERRORS).sort()).toEqual(CODES.split(/\s+/).sort());
  for (const k of Object.keys(TABLES.ERRORS)) expect(k).toMatch(/^[a-z0-9_]+$/);
});

test("エラーの応答は、error だけが言語で変わり、code は同じ", () => {
  const m = msg("issue_not_found", { repo: "octo/app", issue: 12 });
  expect(errorBody(m, "en")).toEqual({ error: "octo/app#12 was not found. The number is wrong, or the token has no access", code: "issue_not_found" });
  expect(errorBody(m, "ja")).toEqual({ error: "octo/app の #12 が見つかりません。番号が違うか、トークンに権限がありません", code: "issue_not_found" });
  // 前置きを足しただけの文では、中の理由の code を返す
  expect(errorBody(msg("about_repo", { repo: "octo/app", reason: msg("github_not_found") }), "en")).toEqual({ error: "octo/app: Not found. The name is wrong, or the token has no access", code: "github_not_found" });
  // 文の中の文も同じ言語になる
  const nested = msg("boot_failed", { reason: msg("backup_missing", { object: "a" }) });
  expect(render(nested, "en")).toBe("Could not start: Backup a is not in R2");
  expect(render(nested, "ja")).toBe("起動に失敗しました: 退避 a が R2 にありません");
});

test("差し込む値は1回だけ入れ、トークンに見える文字列は伏せる", () => {
  expect(render(msg("boot_failed", { reason: "{reason} $& ghp_" + "a".repeat(36) }), "en")).toBe("Could not start: {reason} $& ghp_…");
  expect(textOf(new Error("x sk-ant-api03-" + "a".repeat(30)))).toBe("x sk-ant-…");
  expect(textOf(new GitHubError(msg("github_unreachable")))).toEqual({ code: "github_unreachable" });
});

const run = (message: Text) => ({ id: "r_abc123def", repo: "octo/app", issue: 12, branch: "b", error: { kind: "no-pr", message, resetAt: null } }) as unknown as Run;
test("以前の版の記録と、入れ替わる前の Durable Object が返す文字列は、そのまま出す", () => {
  const old = "PR が出ませんでした";
  expect(render(old, "en")).toBe(old);
  expect(errorBody(old, "en")).toEqual({ error: old, code: "internal_error" });
  expect(publicRun(run(old), null, "en").error).toEqual({ kind: "no-pr", message: old, resetAt: null, code: null });
  expect(render({ code: "from_the_future" } as unknown as Text, "ja")).toBe("from_the_future");
});
test("run の error は kind と code が同じで、message だけが言語で変わる。issue へのコメントは英語", () => {
  const r = run(msg("run_without_pr"));
  expect(publicRun(r, null, "en").error).toEqual({ kind: "no-pr", message: "No pull request was opened", resetAt: null, code: "run_without_pr" });
  expect(publicRun(r, null, "ja").error).toEqual({ kind: "no-pr", message: "PR が出ませんでした", resetAt: null, code: "run_without_pr" });
  expect(JA.test(failureComment(r, r.error!))).toBe(false);
});

test("画面は言語ごとに組み、英語の画面に日本語が無い。id と data の並びは同じ", () => {
  expect(page("en")).toContain('<html lang="en">');
  expect(page("ja")).toContain('<html lang="ja">');
  expect(page("en").split("\n").filter((l) => JA.test(l))).toEqual([]);
  const ids = (s: string) => [...s.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  expect(ids(page("en"))).toEqual(ids(page("ja")));
  expect(page("en").match(/<\/script>/g)?.length).toBe(1);
});

test("script が引く文は表にあり、要る値を全部渡している。表に余りは無い", () => {
  const script = page("en").split("<script>\n")[1].split("\n").filter((l) => !l.startsWith("const T = ")).join("\n");
  expect(() => new Function(script.replace(/<\/script>[\s\S]*/, ""))).not.toThrow();
  const keys = Object.keys(scriptText("en"));
  const used = new Set([...script.matchAll(/\bt\(([^()]*?)(?:,\s*\{|\))/g)].flatMap((m) => [...m[1].matchAll(/(?<!=== )"([\w-]+)"/g)].map((x) => x[1])));
  const reasons: Record<StopReason, true> = { idle: true, "max-session": true, "month-limit": true, disabled: true, user: true, "key-changed": true, lost: true, "boot-failed": true, "env-conflict": true };
  const families: Record<string, string[]> = {
    phase_: ["stopped", "starting", "running", "stopping"],
    reason_: Object.keys(reasons),
    kind_: ["api-key", "setup-token", "fine-grained", "classic", "oauth"],
    state_: STATES,
    outcome_: ["ok", "error", "refused", "started"],
  };
  for (const [head, names] of Object.entries(families)) {
    expect(used.delete(head)).toBe(true);
    for (const n of names) used.add(head + n);
  }
  expect([...used].sort()).toEqual(keys.sort());
  for (const k of keys) {
    const names = holes(scriptText("en")[k]);
    const calls = [...script.matchAll(new RegExp(`"${k}"(?: : "[\\w-]+")?, (\\{.*)`, "g"))].map((m) => m[1].slice(0, 260));
    expect([k, names.length === 0 || calls.length > 0]).toEqual([k, true]);
    for (const c of calls) for (const n of names) expect([k, n, new RegExp(`\\b${n}\\b`).test(c)]).toEqual([k, n, true]);
  }
});

test("表の外に日本語の文が残っていない（コメントは除く）", () => {
  const files = sourceFiles("lib", "routes", "middleware", "durable-objects", "container", "client");
  expect(files.length).toBeGreaterThan(30);
  const left: string[] = [];
  for (const f of files) {
    if (f === "lib/messages.ts") continue;
    const src = readFileSync(join(import.meta.dir, "..", f), "utf8");
    // TypeScript と JavaScript は Bun がコメントを落とす。シェルと Dockerfile は、# から始まる行と、空白の後の # から後ろを落とす
    const code = /\.(ts|mjs|js)$/.test(f) ? new Bun.Transpiler({ loader: "ts" }).transformSync(src) : src.replace(/(^|\s)#.*$/gm, "$1");
    for (const l of code.split("\n")) if (JA.test(l)) left.push(`${f}: ${l.trim().slice(0, 120)}`);
  }
  expect(left).toEqual([]);
});

test("枠が無くて会話の台を起こせないときの文は、画面に実際にある止め方だけを案内する（#63）", () => {
  const args = { max: 2, running: 2, runs: 0, chats: 1 };
  const en = render(msg("link_container_limit", args), "en");
  const ja = render(msg("link_container_limit", args), "ja");
  for (const [t, stop] of [[en, "Save and stop"], [ja, "保存して止める"]] as const) {
    expect(t).toContain(stop);
    expect(t).toContain("limits.containers");
  }
  expect(en).not.toContain("Stop one on the action page");
  expect(ja).not.toContain("action の画面でどれかを止める");
});

// 名前だけの action は、Claude Code には普通の語に読める（#122）。エージェントに渡す英語の文では、製品を the action app、/action の画面を the action page と書く。
// 道具の名前（action-env）、道（/action）、ブランチ（action/…）、リンクの表示（[action](/action)）、引用符で囲んだ名前（"action"）は、前後の記号で名前だと分かるので通す
const NAME = /(?<![\w$./=<>{-])action(?![\w/=<>}@-]|\.\w|\s*[=;])/g;
const KINDS = /^ (?:app|page)\b/;
function nameAlone(line: string): string[] {
  const found: string[] = [];
  for (const m of line.matchAll(NAME)) {
    const before = line.slice(0, m.index);
    const after = line.slice(m.index + m[0].length);
    if (KINDS.test(after)) continue;
    const inSentence = /[A-Za-z]+ $/.test(before) || (/[A-Za-z]+, $/.test(before) && after.startsWith(",")) || /^ [a-z]{2,}/.test(after);
    const atHead = /(?:^|["'`])$/.test(before) && /^: [A-Za-z$]/.test(after);
    if (inSentence || atHead) found.push(line.slice(Math.max(0, m.index - 40), m.index + 40).trim());
  }
  return found;
}
/** TypeScript と JavaScript は文字列の中だけ。変数の名前の action は文ではない。シェルと Dockerfile は、コメントを落とした行 */
function sentences(file: string, src: string): string[] {
  if (!/\.(ts|mjs|js)$/.test(file)) return src.replace(/(^|\s)#.*$/gm, "$1").split("\n");
  const parsed = parseSync(file, src);
  expect([file, parsed.errors]).toEqual([file, []]);
  const found: string[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    const node = n as { type?: string; value?: unknown; quasis?: { value: { cooked: string | null } }[]; expressions?: unknown };
    if (node.type === "Literal" && typeof node.value === "string") found.push(node.value);
    if (node.type === "TemplateLiteral" && node.quasis) {
      found.push(node.quasis.map((q) => q.value.cooked ?? "").join("${}"));
      return walk(node.expressions);
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(parsed.program);
  return found.flatMap((s) => s.split("\n"));
}

test("名前だけの action を見つける決まりは、文の中の名前に当たり、道具の名前、道、表示、変数の名前には当たらない（#122）", () => {
  const alone = [
    "Only action opens repositories.",
    "never mention moving, switching, action, or what will happen next",
    "is done right after you choose it, by action, so do not start on it",
    "Answer questions about how this action is set up",
    "action: no project is chosen for this conversation yet.",
    'echo "action: $1" >&2',
    "this tool is only for Claude Code conversations in action.",
    "action asks the owner for the values",
    "[hidden by action]",
    "Blocked by the action guard: ",
    "requested through the action API.",
    "saved for this repository in the action web UI",
  ];
  const named = [
    "Only the action app opens repositories.",
    "action app: this host is not relayed",
    "send them to the action page (/action).",
    "The Markdown link [action](/action) on its own line.",
    "run `action-env need NAME...` with the names only",
    "git push -u origin action/issue-12-abcd",
    "action.config.json (limits.containers), then deploy again",
    "with the mcp__action-settings__ tools",
    'COPY action-env.sh /usr/local/bin/action-env',
    'git -C "$WORK" -c user.name=action -c user.email=action@example.invalid commit -q -m "init"',
  ];
  for (const s of alone) expect([s, nameAlone(s).length > 0]).toEqual([s, true]);
  for (const s of named) expect([s, nameAlone(s)]).toEqual([s, []]);
  const code = 'for (const action of pos) if (action === undefined) call({ action: "read", name: "action" }, action ? `${action} is blocked` : /by action/);';
  expect(sentences("x.ts", code).flatMap(nameAlone)).toEqual([]);
  const said = 'const refused = (text: string) => [`action: ${text}\\n`, "saved in action.", `first line\nOnly action opens repositories.`];';
  expect(sentences("x.ts", said).flatMap(nameAlone).length).toBe(3);
});

test("エージェントに渡す英語の文は、製品を the action app、画面を the action page と書く（#122）", () => {
  // 人に見せる文（lib/messages.ts、設定の前に出る lib/access.ts）と、古い名前を受ける lib/legacy-names.ts は見ない
  const forPeople = ["lib/messages.ts", "lib/access.ts", "lib/legacy-names.ts"];
  const files = sourceFiles("lib", "routes", "middleware", "durable-objects", "container").filter((f) => !forPeople.includes(f));
  expect(files.length).toBeGreaterThan(30);
  const left: string[] = [];
  for (const f of files) for (const l of sentences(f, readFileSync(join(import.meta.dir, "..", f), "utf8"))) for (const hit of nameAlone(l)) left.push(`${f}: ${hit}`);
  expect(left).toEqual([]);
});
