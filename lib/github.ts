// 利用者の GitHub のトークンと、それで読める repo。値をログ、エラーの文、API の応答に入れない。
import { AppError, msg, type Msg } from "./messages";

const API = "https://api.github.com";

export type GitHubKind = "fine-grained" | "classic" | "oauth";
export type GitHubUser = { id: number; login: string; name: string | null };
export type Repo = { name: string; private: boolean };

/** 頭の文字列は docs.github.com の「GitHub's token formats」にある。GET /user が使えない App のトークン（ghs_）は受けない */
const KINDS: [string, GitHubKind][] = [["github_pat_", "fine-grained"], ["ghp_", "classic"], ["gho_", "oauth"]];

export function parseGitHubToken(input: unknown): { kind: GitHubKind; value: string } | { error: Msg } {
  const s = typeof input === "string" ? input.trim() : "";
  const kind = /^[A-Za-z0-9_]{20,255}$/.test(s) ? KINDS.find(([head]) => s.startsWith(head))?.[1] : undefined;
  return kind ? { kind, value: s } : { error: msg("github_token_invalid") };
}

/** owner/repo。コンテナの台本の引数とパスになるので、形をここで絞る。GitHub の URL を貼られたら読み替える */
export function parseRepo(input: unknown): string | null {
  const s = typeof input === "string" ? input.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "").replace(/\.git$/, "") : "";
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(s) ? s : null;
}

export function parseOwner(input: unknown): string | null {
  const s = typeof input === "string" ? input.trim().replace(/^@/, "") : "";
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(s) ? s : null;
}

/** コミットに書く名前とメール。メールは GitHub が利用者ごとに決めている noreply のアドレス */
export const commitIdentity = (u: GitHubUser) => ({ name: u.name?.trim() || u.login, email: `${u.id}+${u.login}@users.noreply.github.com` });

export class GitHubError extends AppError {
  constructor(m: Msg, readonly status = 0) {
    super(m);
  }
}

async function request(path: string, token: string, fetchFn: typeof fetch, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  let r: Response;
  try {
    r = await fetchFn(`${API}${path}`, {
      method: init.method ?? "GET",
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "action",
        authorization: `Bearer ${token}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new GitHubError(msg("github_unreachable"));
  }
  if (r.ok) return r;
  await r.body?.cancel();
  if (r.status === 401) throw new GitHubError(msg("github_unauthorized"), 401);
  if (r.status === 403) throw new GitHubError(msg("github_forbidden"), 403);
  if (r.status === 404) throw new GitHubError(msg("github_not_found"), 404);
  throw new GitHubError(msg("github_status", { status: r.status }), r.status);
}

const get = async (path: string, token: string, fetchFn: typeof fetch): Promise<unknown> => (await request(path, token, fetchFn)).json();

export async function fetchUser(token: string, fetchFn: typeof fetch = fetch): Promise<GitHubUser> {
  const r = await request("/user", token, fetchFn);
  const j = (await r.json()) as Partial<GitHubUser> | null;
  // classic と gh のトークンだけに付くヘッダー（docs.github.com の「Scopes for OAuth apps」）
  const scopes = r.headers.get("x-oauth-scopes");
  if (scopes !== null && !scopes.split(/,\s*/).includes("repo")) throw new GitHubError(msg("github_scope_missing"));
  if (typeof j?.id !== "number" || typeof j.login !== "string") throw new GitHubError(msg("github_user_unreadable"));
  return { id: j.id, login: j.login, name: typeof j.name === "string" ? j.name : null };
}

/** 個人か organization の正しい名前。公開の情報なので、どのトークンでも読める */
export async function fetchOwner(token: string, owner: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const login = parseOwner(((await get(`/users/${owner}`, token, fetchFn)) as { login?: unknown }).login);
  if (!login) throw new GitHubError(msg("github_owner_unreadable"));
  return login;
}

type Row = { full_name?: unknown; private?: unknown; description?: unknown; pushed_at?: unknown; archived?: unknown };
/** 新しく push された順。max は読むページの数（1ページ100件） */
async function pages<T>(path: string, token: string, fetchFn: typeof fetch, max: number, read: (r: Row) => T | null): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= max; page++) {
    const rows = (await get(`${path}${path.includes("?") ? "&" : "?"}sort=pushed&per_page=100&page=${page}`, token, fetchFn)) as Row[];
    for (const r of rows) {
      const x = read(r);
      if (x) out.push(x);
    }
    if (rows.length < 100) break;
  }
  return out;
}

async function reposOf<T extends { name: string }>(token: string, owner: string | null, login: string, fetchFn: typeof fetch, max: number, read: (r: Row) => T | null): Promise<T[]> {
  if (owner === null) return pages("/user/repos", token, fetchFn, max, read);
  const mine = (rs: T[]) => rs.filter((r) => r.name.toLowerCase().startsWith(`${owner.toLowerCase()}/`));
  if (owner.toLowerCase() === login.toLowerCase()) return mine(await pages("/user/repos?affiliation=owner", token, fetchFn, max, read));
  try {
    return await pages(`/orgs/${owner}/repos`, token, fetchFn, max, read);
  } catch (e) {
    // organization でなく、ほかの人の repo に招かれているとき
    if (e instanceof GitHubError && e.status === 404) return mine(await pages("/user/repos", token, fetchFn, max, read));
    throw e;
  }
}

/**
 * そのトークンを使う repo の一覧。新しく push された順に300件まで。
 * fine-grained のトークンで /user/repos が何を返すかは文書に無いので、画面では名前の手入力でも開けるようにする
 */
export const listRepos = (token: string, owner: string | null, login: string, fetchFn: typeof fetch = fetch): Promise<Repo[]> =>
  reposOf(token, owner, login, fetchFn, 3, (r) => (typeof r.full_name === "string" ? { name: r.full_name, private: r.private === true } : null));

export type RepoClue = { name: string; private: boolean; description: string | null; pushedAt: number | null; archived: boolean };
/** 候補の道具が使う一覧は2000件まで。1000件で10回の呼び出しになる。呼ぶ側は、起動のたびと30分おきにだけ読む */
export const CLUE_PAGES = 20;
export const listRepoClues = (token: string, owner: string | null, login: string, fetchFn: typeof fetch = fetch): Promise<RepoClue[]> =>
  reposOf(token, owner, login, fetchFn, CLUE_PAGES, (r) => {
    if (typeof r.full_name !== "string") return null;
    const pushed = typeof r.pushed_at === "string" ? Date.parse(r.pushed_at) : NaN;
    return {
      name: r.full_name,
      private: r.private === true,
      description: typeof r.description === "string" && r.description.trim() ? r.description.trim().slice(0, 300) : null,
      pushedAt: Number.isFinite(pushed) ? pushed : null,
      archived: r.archived === true,
    };
  });

/** clone の前に、このトークンで読めるかを見る。大文字と小文字は GitHub の正しい名前に直して返す */
export async function fetchRepo(token: string, name: string, fetchFn: typeof fetch = fetch): Promise<Repo> {
  const r = (await get(`/repos/${name}`, token, fetchFn)) as { full_name?: unknown; private?: unknown };
  const full = parseRepo(r.full_name);
  if (!full) throw new GitHubError(msg("github_repo_unreadable"));
  return { name: full, private: r.private === true };
}

export type RepoInfo = { name: string; private: boolean; defaultBranch: string; archived: boolean };

/** run の前に、repo の正しい名前と既定のブランチを読む */
export async function fetchRepoInfo(token: string, name: string, fetchFn: typeof fetch = fetch): Promise<RepoInfo> {
  const r = (await get(`/repos/${name}`, token, fetchFn)) as { full_name?: unknown; private?: unknown; default_branch?: unknown; archived?: unknown };
  const full = parseRepo(r.full_name);
  const branch = typeof r.default_branch === "string" && /^[A-Za-z0-9._\/-]{1,200}$/.test(r.default_branch) ? r.default_branch : null;
  if (!full || !branch) throw new GitHubError(msg("github_repo_unreadable"));
  return { name: full, private: r.private === true, defaultBranch: branch, archived: r.archived === true };
}

/** ブランチの先頭の commit の sha */
export async function fetchBranchHead(token: string, repo: string, branch: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const r = (await get(`/repos/${repo}/branches/${branch.split("/").map(encodeURIComponent).join("/")}`, token, fetchFn)) as { commit?: { sha?: unknown } };
  const sha = r.commit?.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new GitHubError(msg("github_repo_unreadable"));
  return sha;
}

/** その commit のファイルの中身。無ければ null。ディレクトリや大きすぎて中身の無い答えは、読めないものとして投げる */
export async function fetchFileAt(token: string, repo: string, path: string, sha: string, fetchFn: typeof fetch = fetch): Promise<string | null> {
  let r: { type?: unknown; encoding?: unknown; content?: unknown };
  try {
    r = (await get(`/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`, token, fetchFn)) as typeof r;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
  if (r.type !== "file" || r.encoding !== "base64" || typeof r.content !== "string") throw new GitHubError(msg("github_file_unreadable", { path }));
  const bin = atob(r.content.replace(/\s+/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/**
 * 持ち主、組織のメンバー、協力者。issue、コメント、レビューの author_association がこのどれかなら、run の依頼に文を入れる。
 * 公開の repo ではだれでも書けるので、ほかの人（bot を含む）の文は full-access の run に入れない
 */
export const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"] as const;
export const isTrusted = (association: string) => (TRUSTED_ASSOCIATIONS as readonly string[]).includes(association);
const associationOf = (v: unknown) => (typeof v === "string" && /^[A-Z_]{1,40}$/.test(v) ? v : "NONE");

export type Issue = {
  number: number;
  title: string;
  body: string;
  author: string;
  association: string;
  state: "open" | "closed";
  isPull: boolean;
  comments: { author: string; association: string; body: string }[];
};

/** issue と、新しいコメント20件まで。PR の番号を渡すと isPull が true になる（GitHub の issues の API は PR も返す） */
export async function fetchIssue(token: string, repo: string, n: number, fetchFn: typeof fetch = fetch): Promise<Issue> {
  const i = (await get(`/repos/${repo}/issues/${n}`, token, fetchFn)) as Record<string, unknown>;
  const login = (u: unknown) => (typeof (u as { login?: unknown })?.login === "string" ? (u as { login: string }).login : "unknown");
  const issue: Issue = {
    number: n,
    title: typeof i.title === "string" ? i.title : "",
    body: typeof i.body === "string" ? i.body : "",
    author: login(i.user),
    association: associationOf(i.author_association),
    state: i.state === "closed" ? "closed" : "open",
    isPull: typeof i.pull_request === "object" && i.pull_request !== null,
    comments: [],
  };
  const count = typeof i.comments === "number" ? i.comments : 0;
  if (!issue.isPull && issue.state === "open" && count > 0) {
    const page = Math.max(1, Math.ceil(count / 20));
    const rows = (await get(`/repos/${repo}/issues/${n}/comments?per_page=20&page=${page}`, token, fetchFn)) as Record<string, unknown>[];
    issue.comments = rows.map((c) => ({ author: login(c.user), association: associationOf(c.author_association), body: typeof c.body === "string" ? c.body : "" }));
  }
  return issue;
}

export type Pull = { number: number; url: string; body: string | null; state: string };

/** そのブランチから出た PR。無ければ null。閉じたものも探す */
export async function findPull(token: string, repo: string, branch: string, fetchFn: typeof fetch = fetch): Promise<Pull | null> {
  const owner = repo.split("/")[0];
  const rows = (await get(`/repos/${repo}/pulls?state=all&per_page=5&head=${encodeURIComponent(`${owner}:${branch}`)}`, token, fetchFn)) as Record<string, unknown>[];
  const p = rows.find((x) => typeof x.number === "number" && typeof x.html_url === "string");
  return p ? { number: p.number as number, url: p.html_url as string, body: typeof p.body === "string" ? p.body : null, state: String(p.state) } : null;
}

export async function updatePullBody(token: string, repo: string, n: number, body: string, fetchFn: typeof fetch = fetch): Promise<void> {
  await (await request(`/repos/${repo}/pulls/${n}`, token, fetchFn, { method: "PATCH", body: { body } })).body?.cancel();
}

export async function commentIssue(token: string, repo: string, n: number, body: string, fetchFn: typeof fetch = fetch): Promise<void> {
  await (await request(`/repos/${repo}/issues/${n}/comments`, token, fetchFn, { method: "POST", body: { body } })).body?.cancel();
}

// ---- PR（履歴と PR への直し）

export type PullState = "open" | "merged" | "closed";
export type PullInfo = { number: number; url: string; title: string; state: PullState; head: string; headRepo: string | null; base: string; headSha: string };

const pullState = (p: Record<string, unknown>): PullState => (p.merged_at ? "merged" : p.state === "closed" ? "closed" : "open");

/** PR の番号から。issue の番号なら 404 になる */
export async function fetchPull(token: string, repo: string, n: number, fetchFn: typeof fetch = fetch): Promise<PullInfo> {
  const p = (await get(`/repos/${repo}/pulls/${n}`, token, fetchFn)) as Record<string, unknown>;
  const head = (p.head ?? {}) as { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null };
  const base = (p.base ?? {}) as { ref?: unknown };
  return {
    number: n,
    url: typeof p.html_url === "string" ? p.html_url : `https://github.com/${repo}/pull/${n}`,
    title: typeof p.title === "string" ? p.title : "",
    state: pullState(p),
    head: typeof head.ref === "string" ? head.ref : "",
    headRepo: typeof head.repo?.full_name === "string" ? head.repo.full_name : null,
    base: typeof base.ref === "string" ? base.ref : "",
    headSha: typeof head.sha === "string" ? head.sha : "",
  };
}

/** PR の状態だけ。一覧の控えを、コンテナが止まっている間も新しくする */
export async function fetchPullState(token: string, repo: string, n: number, fetchFn: typeof fetch = fetch): Promise<PullState> {
  return pullState((await get(`/repos/${repo}/pulls/${n}`, token, fetchFn)) as Record<string, unknown>);
}

export type Feedback = {
  /** 解決していない、古くなっていないレビューのスレッド */
  threads: { path: string; line: number | null; comments: { author: string; body: string }[] }[];
  /** 最後のコミットより後に出たレビューの本文と、PR へのコメント */
  notes: { author: string; kind: string; body: string }[];
  /** 最後のコミットで落ちた CI。fork の PR では、CI の中身を PR を出した人が決められるので空 */
  checks: { name: string; conclusion: string; url: string; summary: string }[];
};

const FEEDBACK_QUERY = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){
isCrossRepository
commits(last:1){nodes{commit{committedDate}}}
reviewThreads(first:50){nodes{isResolved isOutdated path line comments(first:20){nodes{author{login} authorAssociation body}}}}
reviews(last:20){nodes{author{login} authorAssociation state body submittedAt}}
comments(last:20){nodes{author{login} authorAssociation body createdAt}}}}}`;

/**
 * まだ対応していないレビューの指摘と、落ちた CI。持ち主、組織のメンバー、協力者の文だけを返す（isTrusted）。
 * それでも中身は信用できない入力として、呼ぶ側が印の中に入れる
 */
export async function fetchFeedback(token: string, repo: string, n: number, headSha: string, fetchFn: typeof fetch = fetch): Promise<Feedback> {
  const [owner, name] = repo.split("/");
  const res = (await (await request("/graphql", token, fetchFn, { method: "POST", body: { query: FEEDBACK_QUERY, variables: { owner, name, n } } })).json()) as {
    data?: { repository?: { pullRequest?: Record<string, { nodes?: Record<string, unknown>[] }> | null } | null };
    errors?: { message?: string }[];
  };
  const pr = res.data?.repository?.pullRequest as (Record<string, { nodes?: Record<string, unknown>[] }> & { isCrossRepository?: unknown }) | null | undefined;
  const reason = res.errors?.[0]?.message;
  if (!pr) throw new GitHubError(reason ? msg("github_reviews_failed", { pr: n, reason }) : msg("github_reviews_unreadable", { pr: n }), 404);
  const login = (u: unknown) => (typeof (u as { login?: unknown })?.login === "string" ? (u as { login: string }).login : "unknown");
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const nodes = (k: string) => pr[k]?.nodes ?? [];
  const lastCommit = Date.parse(str((nodes("commits")[0]?.commit as { committedDate?: unknown } | undefined)?.committedDate)) || 0;
  const after = (t: unknown) => (Date.parse(str(t)) || 0) > lastCommit;
  const trusted = (c: Record<string, unknown>) => isTrusted(associationOf(c.authorAssociation));
  const threads = nodes("reviewThreads")
    .filter((t) => !t.isResolved && !t.isOutdated)
    .map((t) => ({
      path: str(t.path),
      line: typeof t.line === "number" ? t.line : null,
      comments: ((t.comments as { nodes?: Record<string, unknown>[] } | undefined)?.nodes ?? []).filter(trusted).map((c) => ({ author: login(c.author), body: str(c.body) })),
    }))
    .filter((t) => t.comments.length > 0);
  const notes = [
    ...nodes("reviews").filter((r) => trusted(r) && str(r.body).trim() && after(r.submittedAt)).map((r) => ({ author: login(r.author), kind: `review ${str(r.state).toLowerCase()}`, body: str(r.body) })),
    ...nodes("comments").filter((c) => trusted(c) && str(c.body).trim() && after(c.createdAt)).map((c) => ({ author: login(c.author), kind: "comment", body: str(c.body) })),
  ];
  const checks: Feedback["checks"] = [];
  if (headSha && pr.isCrossRepository === false) {
    const runs = (await get(`/repos/${repo}/commits/${headSha}/check-runs?per_page=50`, token, fetchFn)) as { check_runs?: Record<string, unknown>[] };
    for (const c of runs.check_runs ?? []) {
      if (!["failure", "timed_out", "action_required", "startup_failure"].includes(str(c.conclusion))) continue;
      const out = (c.output ?? {}) as { title?: unknown; summary?: unknown };
      checks.push({ name: str(c.name), conclusion: str(c.conclusion), url: str(c.html_url), summary: [str(out.title), str(out.summary)].filter(Boolean).join("\n") });
    }
  }
  return { threads, notes, checks };
}
