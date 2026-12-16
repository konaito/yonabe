import { expect, test } from "bun:test";
import { defaultOf, putToken, removeToken, tokenFor, type StoredToken } from "../lib/github-tokens";

const t = (owner: string | null, box = String(owner)): StoredToken => ({ owner, kind: "classic", box, savedAt: 1, user: { id: 1, login: "u", name: null } });

test("owner のもの、owner を決めないものの順に選び、ほかの owner のものは使わない", () => {
  const list = [t("alice"), t("Org-1")];
  expect(tokenFor(list, "Alice/r")?.owner).toBe("alice");
  expect(tokenFor(list, "org-1/r")?.owner).toBe("Org-1");
  expect(tokenFor(list, "org-2/r")).toBeUndefined();
  expect(tokenFor([...list, t(null)], "org-2/r")?.owner).toBeNull();
});
test("同じ owner に入れ直すと置き換わり、順番は変わらない", () => {
  const list = putToken([t("alice"), t("org")], t("Alice", "new"));
  expect(list.map((x) => x.box)).toEqual(["new", "org"]);
  expect(putToken([t("alice")], t(null)).length).toBe(2);
  expect(removeToken(list, "ALICE").map((x) => x.owner)).toEqual(["org"]);
});
test("既定は、選んだもの、owner を決めないもの、最初のものの順", () => {
  const list = [t("alice"), t("org"), t(null)];
  expect(defaultOf(list, undefined)?.owner).toBeNull();
  expect(defaultOf(list, { owner: "org" })?.owner).toBe("org");
  expect(defaultOf(removeToken(list, "org"), { owner: "org" })?.owner).toBeNull();
  expect(defaultOf([t("alice"), t("org")], undefined)?.owner).toBe("alice");
  expect(defaultOf([], { owner: "org" })).toBeUndefined();
});
