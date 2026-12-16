import { expect, test } from "bun:test";
import { commitIdentity, fetchFeedback, fetchIssue, fetchRepo, fetchUser, listRepos, parseGitHubToken, parseRepo } from "../lib/github";
import { redact } from "../lib/redact";

const tail = "A".repeat(36);
const reply = (f: (url: string) => [number, unknown]) =>
  (async (url: string) => { const [status, body] = f(String(url)); return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch;

test("トークンの種類を頭の文字列で見分け、それ以外は値を出さずに断る", () => {
  expect(parseGitHubToken(` github_pat_${tail}\n`)).toEqual({ kind: "fine-grained", value: `github_pat_${tail}` });
  expect(parseGitHubToken(`ghp_${tail}`)).toMatchObject({ kind: "classic" });
  expect(parseGitHubToken(`gho_${tail}`)).toMatchObject({ kind: "oauth" });
  for (const bad of [`ghs_${tail}`, `ghp_${tail}\nx`, `ghp_${tail}$(id)`, "ghp_short", tail, "", null]) {
    const r = parseGitHubToken(bad);
    expect("error" in r).toBe(true);
    expect(JSON.stringify(r)).not.toContain(tail);
  }
});
test("repo の名前の形だけを通す", () => {
  expect(parseRepo("o-1/r.e_p-o")).toBe("o-1/r.e_p-o");
  expect(parseRepo("https://github.com/o/r.git")).toBe("o/r");
  for (const bad of ["o", "o/..", "o/.", "../r", "o/r/x", "-o/r", "o/r;id", "o/$(id)", "https://evil.example/o/r", "", null]) expect(parseRepo(bad)).toBeNull();
});
test("コミットのメールは noreply、名前が無ければ login", () => {
  expect(commitIdentity({ id: 7, login: "u", name: "U N" })).toEqual({ name: "U N", email: `7+u@${"users.noreply.github.com"}` });
  expect(commitIdentity({ id: 7, login: "u", name: null }).name).toBe("u");
});
test("一覧は100件ずつ、300件で止まる", async () => {
  const urls: string[] = [];
  const page = Array.from({ length: 100 }, (_, i) => ({ full_name: `o/r${i}`, private: i === 0 }));
  const rows = await listRepos("t", null, "u", reply((u) => (urls.push(u), [200, page])));
  expect(rows.length).toBe(300);
  expect(urls.length).toBe(3);
  expect(rows[0]).toEqual({ name: "o/r0", private: true });
});
test("owner を決めたトークンでは、その owner の repo だけを出す", async () => {
  const all = [{ full_name: "u/a" }, { full_name: "Org/b" }];
  const urls: string[] = [];
  const f = reply((u) => (urls.push(u), u.includes("/orgs/friend/") ? [404, {}] : [200, u.includes("/orgs/") ? [{ full_name: "Org/b" }] : [...all, { full_name: "friend/c" }]]));
  expect((await listRepos("t", "U", "u", f)).map((r) => r.name)).toEqual(["u/a"]);
  expect((await listRepos("t", "org", "u", f)).map((r) => r.name)).toEqual(["Org/b"]);
  expect((await listRepos("t", "friend", "u", f)).map((r) => r.name)).toEqual(["friend/c"]);
  expect(urls[1]).toContain("/orgs/org/repos?sort=pushed&per_page=100&page=1");
});
test("GitHub が断ったときのエラーに、トークンも応答の本文も入れない", async () => {
  for (const s of [401, 403, 404, 500]) {
    const e = await fetchUser(`ghp_${tail}`, reply(() => [s, { message: "secret-body" }])).catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect(String(e)).not.toContain(tail);
    expect(String(e)).not.toContain("secret-body");
  }
});
test("repo の名前は GitHub の応答のものに直す", async () => {
  expect(await fetchRepo("t", "O/R", reply(() => [200, { full_name: "o/r", private: true }]))).toEqual({ name: "o/r", private: true });
});
test("ログの文からトークンを落とす", () => {
  const s = redact(`a sk-ant-oat01-${tail} https://x:github_pat_${tail}@github.com gho_${tail}`);
  expect(s).not.toContain(tail);
  expect(s).toContain("sk-ant-…");
});
test("repo のスコープが無い classic のトークンを断る", async () => {
  const f = (scopes?: string) => (async () => new Response(JSON.stringify({ id: 1, login: "u" }), { headers: scopes === undefined ? {} : { "x-oauth-scopes": scopes } })) as unknown as typeof fetch;
  expect((await fetchUser("t", f("gist, repo"))).login).toBe("u");
  expect((await fetchUser("t", f())).login).toBe("u");
  for (const s of ["", "public_repo", "read:org, repo:status"]) expect(fetchUser("t", f(s))).rejects.toThrow("repo scope");
});

test("issue と、そのコメントの author_association を読む。無いときは NONE", async () => {
  const f = reply((u) =>
    u.includes("/comments")
      ? [200, [{ user: { login: "m" }, author_association: "MEMBER", body: "a" }, { user: { login: "x" }, body: "b" }]]
      : [200, { title: "t", body: "b", user: { login: "s" }, author_association: "NONE", state: "open", comments: 2 }],
  );
  const i = await fetchIssue("t", "o/r", 1, f);
  expect(i.association).toBe("NONE");
  expect(i.comments.map((c) => c.association)).toEqual(["MEMBER", "NONE"]);
});

test("PR の続きに入れるレビューとコメントは、持ち主、組織のメンバー、協力者のものだけ。fork の PR の CI は入れない", async () => {
  const pr = (cross: boolean) => ({
    data: {
      repository: {
        pullRequest: {
          isCrossRepository: cross,
          commits: { nodes: [{ commit: { committedDate: "2026-12-01T00:00:00Z" } }] },
          reviewThreads: {
            nodes: [
              { isResolved: false, isOutdated: false, path: "a.ts", line: 1, comments: { nodes: [{ author: { login: "me" }, authorAssociation: "OWNER", body: "OWNER-THREAD" }, { author: { login: "x" }, authorAssociation: "NONE", body: "EVIL-REPLY" }] } },
              { isResolved: false, isOutdated: false, path: "b.ts", line: 2, comments: { nodes: [{ author: { login: "x" }, authorAssociation: "CONTRIBUTOR", body: "EVIL-THREAD" }] } },
            ],
          },
          reviews: { nodes: [{ author: { login: "c" }, authorAssociation: "COLLABORATOR", state: "CHANGES_REQUESTED", body: "COLLAB-REVIEW", submittedAt: "2026-12-02T00:00:00Z" }, { author: { login: "bot" }, authorAssociation: "NONE", state: "COMMENTED", body: "EVIL-REVIEW", submittedAt: "2026-12-02T00:00:00Z" }] },
          comments: { nodes: [{ author: { login: "m" }, authorAssociation: "MEMBER", body: "MEMBER-COMMENT", createdAt: "2026-12-02T00:00:00Z" }, { author: { login: "y" }, body: "EVIL-COMMENT", createdAt: "2026-12-02T00:00:00Z" }] },
        },
      },
    },
  });
  const checks = { check_runs: [{ name: "test", conclusion: "failure", html_url: "u", output: { title: "CI-LOG", summary: "" } }] };
  const run = (cross: boolean) => fetchFeedback("t", "o/r", 3, "sha", reply((u) => (u.endsWith("/graphql") ? [200, pr(cross)] : [200, checks])));
  const same = await run(false);
  const text = JSON.stringify(same);
  for (const ok of ["OWNER-THREAD", "COLLAB-REVIEW", "MEMBER-COMMENT", "CI-LOG"]) expect(text).toContain(ok);
  for (const bad of ["EVIL-REPLY", "EVIL-THREAD", "EVIL-REVIEW", "EVIL-COMMENT"]) expect(text).not.toContain(bad);
  expect(same.threads.length).toBe(1);
  expect((await run(true)).checks).toEqual([]);
});
