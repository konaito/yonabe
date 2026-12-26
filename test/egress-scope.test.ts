import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { CLAUDE_PLACEHOLDER, githubPlaceholder, relay, type EgressFrom, type EgressSecrets } from "../lib/egress";

const GH_ANY = "ghp_" + "A".repeat(36);
const GH_OCTO = "github_pat_" + "B".repeat(40);
const API_KEY = "sk-ant-api03-" + "C".repeat(40);
const UNIT: EgressFrom = { container: "run-x" };
const all = (): EgressSecrets => ({
  claude: { kind: "api-key", value: API_KEY },
  github: [
    { owner: null, token: GH_ANY },
    { owner: "Octo-Org", token: GH_OCTO },
  ],
});
const unit = (repo: string | null = "octo/app", token: string | null = GH_ANY): EgressSecrets => ({
  claude: { kind: "api-key", value: API_KEY },
  github: token ? [{ owner: null, token }] : [],
  scope: { repo },
});
const basic = (pass: string) => `Basic ${btoa(`x-access-token:${pass}`)}`;
const tokenAuth = (owner: string | null = null) => `token ${githubPlaceholder(owner)}`;

type Nodes = (token: string, ids: string[]) => Promise<(string | null)[]>;
const owners: Record<string, string> = { R_app: "octo/app", R_other: "octo/other", PR_app: "Octo/App", PR_other: "someone/lib", L_app: "octo/app", L_other: "octo/other", C_app: "octo/app", I_other: "octo/other", REF_other: "octo/other" };
const looked: { token: string; ids: string[] }[] = [];
const nodes: Nodes = async (token, ids) => (looked.push({ token, ids }), ids.map((id) => owners[id] ?? null));

let fetched: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
let warned: ReturnType<typeof spyOn<typeof console, "warn">>;
beforeEach(() => {
  looked.length = 0;
  fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("upstream")) as unknown as typeof fetch);
  warned = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  fetched.mockRestore();
  warned.mockRestore();
});

const sent = () => fetched.mock.calls.map(([r]) => r as Request);
async function send(from: EgressFrom, s: EgressSecrets, url: string, auth: string, init: RequestInit = {}, n: Nodes = nodes) {
  const before = fetched.mock.calls.length;
  const res = await relay(new Request(url, { ...init, headers: { authorization: auth, ...(init.headers as Record<string, string>) } }), from, async () => s, n);
  if (res.status === 403 && fetched.mock.calls.length === before) return { status: 403, text: await res.text(), auth: undefined };
  const r = sent().at(-1)!;
  return { status: res.status, text: await res.text(), auth: r.headers.get("authorization") };
}
const gql = (query: string, variables?: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(variables === undefined ? { query } : { query, variables }) });

test("台の git は、その repo への push と、同じ owner からの clone にだけ値を付ける。ほかの owner は値を付けずに送る", async () => {
  const s = unit();
  for (const [url, method, want] of [
    ["https://github.com/octo/app.git/info/refs?service=git-receive-pack", "GET", basic(GH_ANY)],
    ["https://github.com/octo/app.git/git-receive-pack", "POST", basic(GH_ANY)],
    ["https://github.com/Octo/App/git-receive-pack", "POST", basic(GH_ANY)],
    ["https://github.com/octo/app.git/info/lfs/objects/batch", "POST", basic(GH_ANY)],
    ["https://github.com/octo/app.git/info/refs?service=git-upload-pack", "GET", basic(GH_ANY)],
    ["https://github.com/octo/other.git/info/refs?service=git-upload-pack", "GET", basic(GH_ANY)],
    ["https://github.com/octo/other.git/git-upload-pack", "POST", basic(GH_ANY)],
    ["https://github.com/someone/lib.git/info/refs?service=git-upload-pack", "GET", null],
    ["https://github.com/someone/lib.git/git-upload-pack", "POST", null],
  ] as const)
    expect([url, (await send(UNIT, s, url, basic(githubPlaceholder(null)), { method, body: method === "POST" ? "x" : undefined })).auth]).toEqual([url, want]);
});

test("台から、その repo の外への git の push と LFS は 403 で断り、GitHub に送らない", async () => {
  const s = unit();
  for (const [url, method] of [
    ["https://github.com/octo/other.git/info/refs?service=git-receive-pack", "GET"],
    ["https://github.com/octo/other.git/git-receive-pack", "POST"],
    ["https://github.com/someone/lib/git-receive-pack", "POST"],
    ["https://github.com/octo/app-2.git/git-receive-pack", "POST"],
    ["https://github.com/octo/other.git/info/lfs/objects/batch", "POST"],
    ["https://github.com/octo/app.git/../other.git/git-receive-pack", "POST"],
  ] as const) {
    const r = await send(UNIT, s, url, basic(githubPlaceholder(null)), { method, body: method === "POST" ? "x" : undefined });
    expect([url, r.status, r.auth]).toEqual([url, 403, undefined]);
    expect(r.text).toBe("action app: this container only changes octo/app on GitHub\n");
  }
  expect(fetched).not.toHaveBeenCalled();
});

test("台の REST は、読みは同じ owner の repo まで、書き込みはその repo だけ。repo に依らない道は決めたものだけに付ける", async () => {
  const s = unit();
  for (const [method, path, want] of [
    ["GET", "/repos/octo/app", `token ${GH_ANY}`],
    ["GET", "/repos/octo/app/pulls?head=octo:b", `token ${GH_ANY}`],
    ["POST", "/repos/octo/app/pulls", `token ${GH_ANY}`],
    ["PATCH", "/repos/OCTO/APP/issues/1", `token ${GH_ANY}`],
    ["DELETE", "/repos/octo/app/git/refs/heads/feat%2Fx", `token ${GH_ANY}`],
    ["GET", "/repos/octo/other/contents/a.ts", `token ${GH_ANY}`],
    ["HEAD", "/repos/octo/other", `token ${GH_ANY}`],
    ["GET", "/", `token ${GH_ANY}`],
    ["GET", "/user", `token ${GH_ANY}`],
    ["GET", "/rate_limit", `token ${GH_ANY}`],
    ["GET", "/repos/someone/lib/issues/3", null],
    ["GET", "/repositories/123/contents/a", null],
    ["GET", "/search/code?q=secret", null],
    ["GET", "/user/repos", null],
    ["GET", "/orgs/octo/repos", null],
    ["GET", "/users/octo/repos", null],
    ["GET", "/gists", null],
    ["GET", "/repos/octo/app/../../repos/someone/lib", null],
    ["GET", "/repos/octo%2Fx/app", null],
  ] as const) {
    const r = await send(UNIT, s, `https://api.github.com${path}`, tokenAuth(), { method, body: method === "POST" || method === "PATCH" ? "{}" : undefined });
    expect([method, path, r.status, r.auth]).toEqual([method, path, 200, want]);
  }
});

test("台から、その repo の外への REST の書き込みは 403 で断る。uploads も同じ", async () => {
  const s = unit();
  for (const [method, url] of [
    ["POST", "https://api.github.com/repos/octo/other/issues"],
    ["PUT", "https://api.github.com/repos/someone/lib/contents/a.ts"],
    ["POST", "https://api.github.com/user/repos"],
    ["POST", "https://api.github.com/gists"],
    ["PATCH", "https://api.github.com/user"],
    ["POST", "https://api.github.com/repositories/123/issues"],
    ["DELETE", "https://api.github.com/repos/octo/app/../other/git/refs/heads/x"],
    ["POST", "https://uploads.github.com/repos/octo/other/releases/1/assets?name=a"],
  ] as const) {
    const r = await send(UNIT, s, url, tokenAuth(), { method, body: method === "DELETE" ? undefined : "{}" });
    expect([method, url, r.status]).toEqual([method, url, 403]);
  }
  expect(fetched).not.toHaveBeenCalled();
  const up = await send(UNIT, s, "https://uploads.github.com/repos/octo/app/releases/1/assets?name=a", tokenAuth(), { method: "POST", body: "x" });
  expect(up.auth).toBe(`token ${GH_ANY}`);
});

test("台では、目印がどの owner を名指ししても、その台の repo に使う1本を付ける。目印の無い認証は照合せずにそのまま送る", async () => {
  const s = unit("octo/app", GH_OCTO);
  expect((await send(UNIT, s, "https://api.github.com/repos/octo/app/pulls", tokenAuth("someone"), { method: "POST", body: "{}" })).auth).toBe(`token ${GH_OCTO}`);
  expect((await send(UNIT, s, "https://github.com/octo/app.git/git-receive-pack", basic(githubPlaceholder("octo-org")), { method: "POST", body: "x" })).auth).toBe(basic(GH_OCTO));
  const own = await send(UNIT, s, "https://github.com/someone/lib.git/git-receive-pack", basic("ghp_users_own_value"), { method: "POST", body: "x" });
  expect([own.status, own.auth]).toEqual([200, basic("ghp_users_own_value")]);
  const broken = await send(UNIT, s, "https://api.github.com/repos/octo/app", "token action-github-placeholder-../../etc");
  expect(broken.auth).toBeNull();
});

test("台の GraphQL の query には、その台のトークンを付けて通す。行き先は照合しない", async () => {
  const q = "query RepositoryInfo($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }";
  const r = await send(UNIT, unit(), "https://api.github.com/graphql", tokenAuth(), gql(q, { owner: "someone", name: "lib" }));
  expect([r.status, r.auth]).toEqual([200, `token ${GH_ANY}`]);
  expect(JSON.parse(await sent()[0].text())).toEqual({ query: q, variables: { owner: "someone", name: "lib" } });
  expect(looked).toEqual([]);
});

test("台の GraphQL の mutation は、許した名前で、入力の id が全部その台の repo のものなら通す。id は同じトークンで引く", async () => {
  const create = "mutation PullRequestCreate($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id url } } }";
  const r = await send(UNIT, unit(), "https://api.github.com/graphql", tokenAuth(), gql(create, { input: { repositoryId: "R_app", title: "t", headRefName: "b", baseRefName: "main", clientMutationId: "c1" } }));
  expect([r.status, r.auth]).toEqual([200, `token ${GH_ANY}`]);
  expect(looked).toEqual([{ token: GH_ANY, ids: ["R_app"] }]);

  const labels = `mutation { addLabelsToLabelable(input: { labelableId: "PR_app", labelIds: ["L_app"] }) { clientMutationId } }`;
  expect((await send(UNIT, unit(), "https://api.github.com/graphql", tokenAuth(), gql(labels))).auth).toBe(`token ${GH_ANY}`);
  const reviewers = "mutation($input: RequestReviewsInput!) { requestReviews(input: $input) { clientMutationId } }";
  expect((await send(UNIT, unit(), "https://api.github.com/graphql", tokenAuth(), gql(reviewers, { input: { pullRequestId: "PR_app", userIds: ["U_1"], teamIds: [] } }))).auth).toBe(`token ${GH_ANY}`);
  const commit = `mutation { createCommitOnBranch(input: { branch: { repositoryNameWithOwner: "octo/app", branchName: "b" }, expectedHeadOid: "abc", message: { headline: "m" } }) { commit { oid } } }`;
  expect((await send(UNIT, unit(), "https://api.github.com/graphql", tokenAuth(), gql(commit))).auth).toBe(`token ${GH_ANY}`);
  looked.length = 0;
  const edit = `mutation { updateIssueComment(input: { id: "C_app", body: "x" }) { clientMutationId } }`;
  expect((await send(UNIT, unit(), "https://api.github.com/graphql", tokenAuth(), gql(edit))).auth).toBe(`token ${GH_ANY}`);
  expect(looked).toEqual([{ token: GH_ANY, ids: ["C_app"] }]);
});

test("台の GraphQL の mutation は、ほかの repo の id、許していない名前、隠した名前、確かめられない入力を 403 で断る", async () => {
  const cases: [string, unknown?][] = [
    ["mutation($input: CreatePullRequestInput!) { createPullRequest(input: $input) { clientMutationId } }", { input: { repositoryId: "R_other", title: "t" } }],
    [`mutation { addComment(input: { subjectId: "PR_other", body: "x" }) { clientMutationId } }`],
    [`mutation { addLabelsToLabelable(input: { labelableId: "PR_app", labelIds: ["L_app", "L_other"] }) { clientMutationId } }`],
    [`mutation { addComment(input: { subjectId: "UNKNOWN", body: "x" }) { clientMutationId } }`],
    [`mutation { createRepository(input: { name: "x", visibility: PRIVATE }) { clientMutationId } }`],
    [`mutation { transferIssue(input: { issueId: "PR_app", repositoryId: "R_app" }) { clientMutationId } }`],
    [`mutation { mergeBranch(input: { repositoryId: "R_app", base: "main", head: "b" }) { clientMutationId } }`],
    [`mutation { ok: addComment(input: { subjectId: "PR_app", body: "x" }) { clientMutationId } bad: createRepository(input: { name: "x", visibility: PRIVATE }) { clientMutationId } }`],
    [`mutation { ...M } fragment M on Mutation { createRepository(input: { name: "x", visibility: PRIVATE }) { clientMutationId } }`],
    [`mutation { ... on Mutation { deleteIssue(input: { issueId: "PR_app" }) { clientMutationId } } }`],
    [`mutation($input: AddCommentInput = { subjectId: "PR_other", body: "x" }) { addComment(input: $input) { clientMutationId } }`, {}],
    ["mutation($labels: [ID!] = [\"L_other\"]) { addLabelsToLabelable(input: { labelableId: \"PR_app\", labelIds: $labels }) { clientMutationId } }", {}],
    [`mutation { addComment(input: { subjectId: "PR_app", body: "x", someNewId: "R_other" }) { clientMutationId } }`],
    [`mutation { addComment(input: { subjectId: "PR_app", body: "x", someNewId: "R_app" }) { clientMutationId } }`],
    [`mutation { updatePullRequest(input: { pullRequestId: "PR_app", projectIds: ["P_1"] }) { clientMutationId } }`],
    [`mutation { createCommitOnBranch(input: { branch: { repositoryNameWithOwner: "octo/other", branchName: "b" }, expectedHeadOid: "abc", message: { headline: "m" } }) { clientMutationId } }`],
    [`mutation { createCommitOnBranch(input: { branch: { id: "R_other" }, expectedHeadOid: "abc", message: { headline: "m" } }) { clientMutationId } }`],
    [`mutation { updateIssue(input: { id: "I_other", title: "x" }) { clientMutationId } }`],
    [`mutation { updateIssue(input: { id: "I_other", labelIds: ["L_app"] }) { clientMutationId } }`],
    [`mutation { createCommitOnBranch(input: { branch: { id: "REF_other", repositoryNameWithOwner: "octo/app", branchName: "b" }, expectedHeadOid: "abc", message: { headline: "m" } }) { clientMutationId } }`],
    [`mutation { addComment(input: { subjectId: 12, body: "x" }) { clientMutationId } }`],
    [`mutation { addComment(subjectId: "PR_app", input: { body: "x" }) { clientMutationId } }`],
    ["mutation($input: AddCommentInput!) { addComment(input: $input) { clientMutationId } }", "{\"input\":{\"subjectId\":\"PR_other\"}}"],
    [`subscription { x }`],
    [`mutation { addComment(input: { subjectId: "PR_app" `],
  ];
  for (const [q, v] of cases) {
    const r = await send(UNIT, unit(), "https://api.github.com/graphql", tokenAuth(), gql(q, v));
    expect([q, r.status]).toEqual([q, 403]);
  }
  expect(fetched).not.toHaveBeenCalled();
  const failing: Nodes = async () => {
    throw new Error("GitHub is down");
  };
  const down = await send(UNIT, unit(), "https://api.github.com/graphql", tokenAuth(), gql(`mutation { addComment(input: { subjectId: "PR_app", body: "x" }) { clientMutationId } }`), failing);
  expect(down.status).toBe(403);
  expect(fetched).not.toHaveBeenCalled();
});

test("repo の分からない台には値を付けない。読みは目印を消して送り、書き込みと mutation は断る", async () => {
  const s = unit(null, null);
  expect((await send(UNIT, s, "https://github.com/octo/app.git/info/refs?service=git-upload-pack", basic(githubPlaceholder(null)))).auth).toBeNull();
  expect((await send(UNIT, s, "https://api.github.com/user", tokenAuth())).auth).toBeNull();
  const q = await send(UNIT, s, "https://api.github.com/graphql", tokenAuth(), gql("query { viewer { login } }"));
  expect([q.status, q.auth]).toEqual([200, null]);
  const before = fetched.mock.calls.length;
  const push = await relay(new Request("https://github.com/octo/app.git/git-receive-pack", { method: "POST", body: "x", headers: { authorization: basic(githubPlaceholder(null)) } }), UNIT, async () => s, nodes);
  expect([push.status, await push.text()]).toEqual([403, "action app: this container has no GitHub repository to change\n"]);
  const m = await relay(new Request("https://api.github.com/graphql", { ...gql(`mutation { addComment(input: { subjectId: "PR_app", body: "x" }) { clientMutationId } }`), headers: { authorization: tokenAuth() } }), UNIT, async () => s, nodes);
  expect(m.status).toBe(403);
  expect(fetched.mock.calls.length).toBe(before);
  expect(looked).toEqual([]);
});

test("台で値を付けなかった要求と断った要求は、Workers Logs に1行ずつ残す。値は出さない", async () => {
  await send(UNIT, unit(), "https://github.com/someone/lib.git/info/refs?service=git-upload-pack", basic(githubPlaceholder(null)));
  await send(UNIT, unit(), "https://github.com/octo/other.git/git-receive-pack", basic(githubPlaceholder(null)), { method: "POST", body: "x" });
  await send(UNIT, unit(), "https://api.github.com/graphql", tokenAuth(), gql(`mutation { createRepository(input: { name: "x", visibility: PRIVATE }) { clientMutationId } }`));
  await send(UNIT, unit(), "https://api.github.com/repos/octo/app/pulls", tokenAuth(), { method: "POST", body: "{}" });
  expect(warned.mock.calls).toEqual([
    ["egress narrowed: run-x GET github.com/someone/lib.git/info/refs"],
    ["egress narrowed: run-x POST github.com/octo/other.git/git-receive-pack"],
    ["egress narrowed: run-x POST api.github.com/graphql createRepository"],
  ]);
  expect(JSON.stringify(warned.mock.calls)).not.toContain(GH_ANY);
});

// main と、id の読めない要求は、今までと同じ。台数1（既定）では main だけが動く
const SAME: [string, string, string, string | null][] = [
  ["GET", "https://github.com/someone/lib.git/info/refs?service=git-receive-pack", basic(githubPlaceholder(null)), basic(GH_ANY)],
  ["POST", "https://github.com/octo-org/x.git/git-receive-pack", basic(githubPlaceholder("octo-org")), basic(GH_OCTO)],
  ["POST", "https://api.github.com/repos/someone/lib/issues", tokenAuth(), `token ${GH_ANY}`],
  ["POST", "https://api.github.com/user/repos", tokenAuth("octo-org"), `token ${GH_OCTO}`],
  ["GET", "https://api.github.com/search/code?q=x", tokenAuth(), `token ${GH_ANY}`],
  ["POST", "https://uploads.github.com/repos/a/b/releases/1/assets", tokenAuth("nobody"), `token ${GH_ANY}`],
  ["POST", "https://api.github.com/graphql", tokenAuth(), `token ${GH_ANY}`],
];
const SAME_BODY = JSON.stringify({ query: `mutation { createRepository(input: { name: "x", visibility: PRIVATE }) { clientMutationId } }` });

test("main からの要求は、台数1でも2以上でも今までどおり。全部のトークンから目印の owner で選び、行き先を照合しない", async () => {
  for (const [method, url, auth, want] of SAME) {
    const r = await send({ container: "main" }, all(), url, auth, { method, body: method === "POST" ? SAME_BODY : undefined });
    expect([method, url, r.status, r.auth]).toEqual([method, url, 200, want]);
  }
  expect(warned).not.toHaveBeenCalled();
  expect(looked).toEqual([]);
});

test("id の読めない要求は、今までどおり全部のトークンから選んで付け、付けたときに Workers Logs に1行残す", async () => {
  for (const [method, url, auth, want] of SAME) {
    const r = await send({ container: null }, all(), url, auth, { method, body: method === "POST" ? SAME_BODY : undefined });
    expect([method, url, r.status, r.auth]).toEqual([method, url, 200, want]);
  }
  expect(warned.mock.calls.map(([m]) => m)).toEqual(SAME.map(([method, url]) => `egress unscoped: ${method} ${new URL(url).hostname}${new URL(url).pathname}`));
  warned.mockClear();
  await send({ container: null }, all(), "https://api.github.com/user", "token ghp_users_own_value");
  await send({ container: null }, all(), "https://api.anthropic.com/v1/messages", "x", { method: "POST", body: "{}", headers: { "x-api-key": CLAUDE_PLACEHOLDER["api-key"] } });
  expect(warned).not.toHaveBeenCalled();
});
