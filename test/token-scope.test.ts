import { expect, test } from "bun:test";
import { parseAllow, PERSON_SCOPE, refuseRun, refuseSession, repoAllowed, scopeOf } from "../lib/token-scope";

test("許す repo の一覧は、owner/repo、owner/*、* を小文字でそろえ、重なりを除く", () => {
  expect(parseAllow("Acme/App, acme/app\nacme/*")).toEqual(["acme/app", "acme/*"]);
  expect(parseAllow(["acme/app", " other/* "])).toEqual(["acme/app", "other/*"]);
  expect(parseAllow("acme/app *")).toEqual(["*"]);
  expect(parseAllow("https://github.com/acme/app")).toEqual(["acme/app"]);
});

test("許す repo の一覧が空か、形の違うものを含めば断る", () => {
  for (const v of ["", "  ", [], "acme", "acme/", "/app", "acme/app/x", "*/app", "acme/a*", 3, null, undefined, { a: 1 }])
    expect(parseAllow(v)).toHaveProperty("error");
  expect(parseAllow(Array.from({ length: 21 }, (_, i) => `acme/r${i}`))).toHaveProperty("error");
});

test("範囲を持たない旧トークンは、全部の repo を許し、文は受けない", () => {
  expect(scopeOf({})).toEqual({ allow: ["*"], text: false, legacy: true });
  expect(scopeOf({ allow: ["acme/app"], text: true })).toEqual({ allow: ["acme/app"], text: true, legacy: false });
  expect(scopeOf({ allow: ["acme/app"] })).toEqual({ allow: ["acme/app"], text: false, legacy: false });
});

test("repo の比べ方は大文字と小文字を区別せず、前方の一致では通さない", () => {
  expect(repoAllowed(["acme/app"], "ACME/App")).toBe(true);
  expect(repoAllowed(["acme/app"], "acme/app2")).toBe(false);
  expect(repoAllowed(["acme/*"], "Acme/anything")).toBe(true);
  expect(repoAllowed(["acme/*"], "acme-co/app")).toBe(false);
  expect(repoAllowed(["*"], "other/x")).toBe(true);
  expect(repoAllowed([], "acme/app")).toBe(false);
});

test("範囲の外の repo と、受けないトークンへの文を断る", () => {
  const scope = scopeOf({ allow: ["acme/app"], text: false });
  expect(refuseRun(scope, { repo: "other/x" })).toEqual({ code: "api_token_out_of_scope", args: { repo: "other/x" } });
  expect(refuseRun(scope, { repo: "acme/app", text: "rm -rf" })).toEqual({ code: "api_token_no_text" });
  expect(refuseRun(scope, { repo: "acme/app" })).toBeNull();
  expect(refuseRun(scope, { repo: "acme/app", text: null })).toBeNull();
  expect(refuseRun(scopeOf({ allow: ["acme/app"], text: true }), { repo: "acme/app", text: "続けて" })).toBeNull();
  expect(refuseRun(scopeOf({}), { repo: "other/x", text: "続けて" })).toEqual({ code: "api_token_no_text" });
  expect(refuseRun(scopeOf({}), { repo: "other/x" })).toBeNull();
});

test("セッションは run と同じ範囲で断る。repo の無いものは、全部を許すときだけ見せる", () => {
  const scope = scopeOf({ allow: ["acme/*"], text: true });
  expect(refuseSession(scope, "Acme/app")).toBeNull();
  expect(refuseSession(scope, "other/x")).toEqual({ code: "api_token_out_of_scope", args: { repo: "other/x" } });
  expect(refuseSession(scope, null)).toEqual({ code: "session_not_found" });
  for (const all of [PERSON_SCOPE, scopeOf({}), scopeOf({ allow: ["*"] })]) expect([refuseSession(all, null), refuseSession(all, "other/x")]).toEqual([null, null]);
  expect(refuseSession({ allow: [], text: false, legacy: false }, null)).toEqual({ code: "session_not_found" });
});
