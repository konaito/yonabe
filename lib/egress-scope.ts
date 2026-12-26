// main 以外の台から GitHub へ出る要求のうち、Worker が値を付けるものを、その台の repo に絞る（#65、docs/03 の「台のrepoに絞る」）。
// 書き込みはその repo だけ、読みは同じ owner まで。GraphQL の query は行き先を照合しない。
// GitHub の mutation は repo を名前でなく node id で指す（gh 2.107.0 の api/queries_pr.go の CreatePullRequest など）ので、
// id を GitHub に引いて確かめる
import { Kind, parse, type FieldNode, type FragmentDefinitionNode, type OperationDefinitionNode, type SelectionSetNode, type ValueNode } from "graphql";

/** repo が null の台は、台帳が repo を決められなかった台で、値を付けない */
export type Scope = { repo: string | null };
export type Narrowed = { kind: "attach" } | { kind: "strip"; what: string } | { kind: "refuse"; what: string; message: string };
/** node id ごとに、その id が属する repo（owner/repo）。分からなければ null */
export type NodeRepos = (ids: string[]) => Promise<(string | null)[]>;

type Access = { kind: "repo"; owner: string; repo: string; write: boolean } | { kind: "free" } | { kind: "graphql" } | { kind: "other" };

const OWNER = /^[a-z0-9][a-z0-9-]{0,38}$/i;
const REPO = /^[a-z0-9._-]{1,100}$/i;
const READ = new Set(["GET", "HEAD"]);
const FREE = new Set(["/", "/user", "/rate_limit"]);

/** 道の残り（repo の後ろ）。decode できない道と、. や .. や空の区切りを含む道は null */
function restOf(parts: string[]): string | null {
  let rest: string;
  try {
    rest = decodeURIComponent(`/${parts.join("/")}`);
  } catch {
    return null;
  }
  return rest.split("/").slice(1).some((p, i, all) => p === "." || p === ".." || (p === "" && i < all.length - 1)) ? null : rest;
}

function access(url: URL, method: string): Access {
  const parts = url.pathname.split("/").slice(1);
  if (url.hostname === "github.com") {
    const [owner = "", raw = "", ...more] = parts;
    const repo = raw.replace(/\.git$/i, "");
    const rest = restOf(more);
    if (!OWNER.test(owner) || !REPO.test(repo) || rest === null) return { kind: "other" };
    const service = url.searchParams.get("service");
    if ((rest === "/info/refs" && (service === null || service === "git-upload-pack")) || rest === "/git-upload-pack") return { kind: "repo", owner, repo, write: false };
    if ((rest === "/info/refs" && service === "git-receive-pack") || rest === "/git-receive-pack" || rest === "/info/lfs" || rest.startsWith("/info/lfs/"))
      return { kind: "repo", owner, repo, write: true };
    return { kind: "other" };
  }
  if (url.hostname === "api.github.com" && (url.pathname === "/graphql" || url.pathname === "/graphql/") && method === "POST") return { kind: "graphql" };
  if (url.hostname === "api.github.com" && READ.has(method) && FREE.has(url.pathname)) return { kind: "free" };
  const [top = "", owner = "", repo = "", ...more] = parts;
  const rest = more.length ? restOf(more) : "";
  if (top !== "repos" || !OWNER.test(owner) || !REPO.test(repo) || rest === null) return { kind: "other" };
  return { kind: "repo", owner, repo, write: !READ.has(method) };
}

const lower = (s: string) => s.toLowerCase();
const changes = (repo: string | null) =>
  repo ? `action app: this container only changes ${repo} on GitHub\n` : "action app: this container has no GitHub repository to change\n";

/** 目印の付いた GitHub への要求を、台の範囲で決める。body は settingsChange が読んだ GraphQL の本文 */
export async function narrow(req: Request, body: string | undefined, scope: Scope, nodeRepos: NodeRepos): Promise<Narrowed> {
  const url = new URL(req.url);
  const a = access(url, req.method);
  const refuse = (what: string): Narrowed => ({ kind: "refuse", what, message: changes(scope.repo) });
  if (a.kind === "graphql") {
    const m = await mutations(body, scope, nodeRepos);
    const what = `${url.pathname} ${m.names.join(",")}`.trimEnd();
    if (!m.ok || (m.names.length && !scope.repo)) return refuse(what);
    return scope.repo ? { kind: "attach" } : { kind: "strip", what };
  }
  const write = a.kind === "repo" ? a.write : a.kind === "other" && !READ.has(req.method);
  if (!scope.repo) return write ? refuse(url.pathname) : { kind: "strip", what: url.pathname };
  const [owner, repo] = scope.repo.split("/").map(lower);
  if (a.kind === "free") return { kind: "attach" };
  if (a.kind === "repo" && lower(a.owner) === owner && (!a.write || lower(a.repo) === repo)) return { kind: "attach" };
  return write ? refuse(url.pathname) : { kind: "strip", what: url.pathname };
}

// ---- GraphQL の mutation

// 通す mutation と、入力のうち repo に属する id の名前。gh 2.107.0 が使うもののうち、PR、issue、コメント、ラベル、担当、レビュー、マージに当たるもの。
// repo の作成、移動、設定、削除、project、discussion、ほかの issue とのつなぎは入れない
const MUTATIONS: Record<string, readonly string[]> = {
  createPullRequest: ["repositoryId", "headRepositoryId"],
  updatePullRequest: ["pullRequestId", "labelIds", "milestoneId"],
  updatePullRequestBranch: ["pullRequestId"],
  requestReviews: ["pullRequestId"],
  requestReviewsByLogin: ["pullRequestId"],
  markPullRequestReadyForReview: ["pullRequestId"],
  convertPullRequestToDraft: ["pullRequestId"],
  closePullRequest: ["pullRequestId"],
  reopenPullRequest: ["pullRequestId"],
  mergePullRequest: ["pullRequestId"],
  enablePullRequestAutoMerge: ["pullRequestId"],
  disablePullRequestAutoMerge: ["pullRequestId"],
  addPullRequestReview: ["pullRequestId"],
  submitPullRequestReview: ["pullRequestId", "pullRequestReviewId"],
  addComment: ["subjectId"],
  updateIssueComment: ["id"],
  deleteIssueComment: ["id"],
  createIssue: ["repositoryId", "labelIds", "milestoneId"],
  updateIssue: ["id", "labelIds", "milestoneId"],
  closeIssue: ["issueId", "duplicateIssueId"],
  reopenIssue: ["issueId"],
  addLabelsToLabelable: ["labelableId", "labelIds"],
  removeLabelsFromLabelable: ["labelableId", "labelIds"],
  addAssigneesToAssignable: ["assignableId"],
  removeAssigneesFromAssignable: ["assignableId"],
  replaceActorsForAssignable: ["assignableId"],
  createCommitOnBranch: ["id"],
};
/** repo に属さない id。人、チーム、bot と、呼ぶ側が決める clientMutationId */
const FREE_IDS = new Set(["clientMutationId", "userIds", "teamIds", "botIds", "assigneeIds", "actorIds"]);
const ID_KEY = /^ids?$|Ids?$/;
const MAX_TOKENS = 20_000;
const MAX_IDS = 100;

type Checked = { ok: true; names: string[] } | { ok: false; names: string[] };

async function mutations(body: string | undefined, scope: Scope, nodeRepos: NodeRepos): Promise<Checked> {
  let doc: ReturnType<typeof parse>;
  let given: unknown;
  try {
    const json = JSON.parse(body ?? "") as { query?: unknown; variables?: unknown };
    if (typeof json.query !== "string") return { ok: false, names: [] };
    given = json.variables ?? {};
    doc = parse(json.query, { maxTokens: MAX_TOKENS });
  } catch {
    return { ok: false, names: [] };
  }
  if (typeof given !== "object" || given === null || Array.isArray(given)) return { ok: false, names: [] };
  const frags = new Map<string, FragmentDefinitionNode>();
  for (const d of doc.definitions) if (d.kind === Kind.FRAGMENT_DEFINITION) frags.set(d.name.value, d);
  const ops = doc.definitions.filter((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
  if (!ops.length || doc.definitions.some((d) => d.kind !== Kind.OPERATION_DEFINITION && d.kind !== Kind.FRAGMENT_DEFINITION)) return { ok: false, names: [] };

  const names: string[] = [];
  const ids = new Set<string>();
  let ok = true;
  for (const op of ops) {
    if (op.operation === "query") continue;
    if (op.operation !== "mutation") return { ok: false, names: [op.operation] };
    const vars = variables(op, given as Record<string, unknown>);
    const fields = rootFields(op.selectionSet, frags, new Set());
    if (!fields) return { ok: false, names };
    for (const f of fields) {
      names.push(f.name.value);
      if (!checkField(f, vars, scope, ids)) ok = false;
    }
  }
  if (!ok || ids.size > MAX_IDS) return { ok: false, names };
  if (!names.length || !ids.size || !scope.repo) return { ok: true, names };
  let owners: (string | null)[];
  try {
    owners = await nodeRepos([...ids]);
  } catch {
    return { ok: false, names };
  }
  const want = lower(scope.repo);
  return { ok: owners.length === ids.size && owners.every((o) => o !== null && lower(o) === want), names };
}

function variables(op: OperationDefinitionNode, given: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of op.variableDefinitions ?? []) {
    const name = d.variable.name.value;
    out[name] = Object.hasOwn(given, name) ? given[name] : d.defaultValue ? valueOf(d.defaultValue, {}) : undefined;
  }
  return out;
}

function valueOf(v: ValueNode, vars: Record<string, unknown>): unknown {
  switch (v.kind) {
    case Kind.VARIABLE:
      return vars[v.name.value];
    case Kind.OBJECT:
      return Object.fromEntries(v.fields.map((f) => [f.name.value, valueOf(f.value, vars)]));
    case Kind.LIST:
      return v.values.map((x) => valueOf(x, vars));
    case Kind.NULL:
      return null;
    case Kind.INT:
    case Kind.FLOAT:
      return Number(v.value);
    default:
      return v.value;
  }
}

/** mutation の一番上の field。fragment と inline fragment は開く。知らない fragment と循環は null */
function rootFields(set: SelectionSetNode, frags: Map<string, FragmentDefinitionNode>, open: Set<string>): FieldNode[] | null {
  const out: FieldNode[] = [];
  for (const s of set.selections) {
    if (s.kind === Kind.FIELD) out.push(s);
    else {
      let inner: SelectionSetNode;
      if (s.kind === Kind.INLINE_FRAGMENT) inner = s.selectionSet;
      else {
        const f = frags.get(s.name.value);
        if (!f || open.has(f.name.value)) return null;
        open.add(f.name.value);
        inner = f.selectionSet;
      }
      const more = rootFields(inner, frags, open);
      if (!more) return null;
      out.push(...more);
    }
  }
  return out;
}

/** 許した名前で、引数が input だけで、input の中の id の名前が全部分かるか。repo に属する id を ids に足す */
function checkField(f: FieldNode, vars: Record<string, unknown>, scope: Scope, ids: Set<string>): boolean {
  const allowed = Object.hasOwn(MUTATIONS, f.name.value) ? MUTATIONS[f.name.value] : null;
  if (!allowed || f.arguments?.length !== 1 || f.arguments[0].name.value !== "input") return false;
  const input = valueOf(f.arguments[0].value, vars);
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  let anchored = false;
  const walk = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.every(walk);
    if (typeof v !== "object" || v === null) return true;
    for (const [k, x] of Object.entries(v)) {
      if (k === "repositoryNameWithOwner") {
        if (typeof x !== "string" || !scope.repo || lower(x) !== lower(scope.repo)) return false;
        anchored = true;
      } else if (ID_KEY.test(k) && !FREE_IDS.has(k)) {
        if (!allowed.includes(k)) return false;
        const list = Array.isArray(x) ? x : x === null || x === undefined ? [] : [x];
        if (!list.every((id) => typeof id === "string")) return false;
        for (const id of list as string[]) ids.add(id);
        if (list.length) anchored = true;
      } else if (!walk(x)) return false;
    }
    return true;
  };
  return walk(input) && anchored;
}

const NODE_REPOS = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Repository { nameWithOwner } ${[
  "Issue",
  "PullRequest",
  "IssueComment",
  "PullRequestReview",
  "Label",
  "Milestone",
  "Ref",
]
  .map((t) => `... on ${t} { repository { nameWithOwner } }`)
  .join(" ")} } }`;

/** node id の repo を GitHub に1回で引く。エラーが1つでもあれば投げ、呼ぶ側は断る */
export async function githubNodeRepos(token: string, ids: string[]): Promise<(string | null)[]> {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `bearer ${token}`, "content-type": "application/json", "user-agent": "action" },
    body: JSON.stringify({ query: NODE_REPOS, variables: { ids } }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const j = (await res.json()) as { data?: { nodes?: ({ nameWithOwner?: string; repository?: { nameWithOwner?: string } } | null)[] }; errors?: unknown[] };
  if (j.errors?.length || !Array.isArray(j.data?.nodes)) throw new Error("GitHub did not resolve the ids");
  return j.data.nodes.map((n) => n?.nameWithOwner ?? n?.repository?.nameWithOwner ?? null);
}
