import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { holdsOwnerValues, isPublic } from "../scripts/public-files";
import { gitFiles, root } from "./files";

/** 載せない側の文書。公開版には無い */
const OWNER_FILES = ["void.lock.json", ".claude/rules/production.md", ".github/workflows/void-deploy.yml", ".github/workflows/deploy-public.yml", "deploy/README.md", "docs/01-t3-container-prototype.md", "docs/02-void-cloudflare.md"];
const isDocument = (f: string) => f.endsWith(".md") || f.startsWith(".github/");

test("公開版に、開発の決まり、報告の窓口、ひな形、CI が載り、持ち主の本番だけのものは載らない", () => {
  const needed = ["CLAUDE.md", "SECURITY.md", "SECURITY.ja.md", "CONTRIBUTING.md", "CONTRIBUTING.ja.md", ".github/pull_request_template.md", ".github/ISSUE_TEMPLATE/bug.yml", ".github/ISSUE_TEMPLATE/proposal.yml", ".github/workflows/ci.yml"];
  expect(needed.filter((f) => !isPublic(f))).toEqual([]);
  expect(needed.filter((f) => !Bun.file(join(root, f)).size)).toEqual([]);
  expect(OWNER_FILES.filter(isPublic)).toEqual([]);
});
test("値の検査から外すのは、公開版に載せない記録だけ", () => {
  const files = gitFiles() ?? [];
  expect(files.filter((f) => holdsOwnerValues(f) && isPublic(f))).toEqual([]);
  expect(OWNER_FILES.filter(holdsOwnerValues)).toEqual(["void.lock.json", "docs/01-t3-container-prototype.md", "docs/02-void-cloudflare.md"]);
});
test("公開版に載せる文書が、載せないファイルを指していない", () => {
  const all = gitFiles();
  if (!all) return;
  const published = all.filter(isPublic);
  const names = new Set(published.map((f) => basename(f)));
  // void.lock.json は、公開版では導入したときにできるので、指してよい
  const hidden = all.filter((f) => !isPublic(f) && f !== "void.lock.json");
  const words = hidden.flatMap((f) => [f, ...(names.has(basename(f)) ? [] : [basename(f)]), ...(f.match(/^docs\/\d\d/) ?? [])]);
  const mentions = words.map((w) => ({ w, re: new RegExp(`(?<![\\w-])${w.replaceAll(".", "\\.")}(?![\\w-])`) }));
  const bad = published.filter(isDocument).flatMap((f) => {
    const text = readFileSync(join(root, f), "utf8");
    // / で始まるリンクは、repo のファイルでなくアプリの画面の道
    const links = f.endsWith(".md") ? [...text.matchAll(/\]\((?!https?:|mailto:|[#/])([^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => normalize(join(dirname(f), m[1]))) : [];
    return [...mentions.filter(({ re }) => re.test(text)).map(({ w }) => w), ...links.filter((l) => !published.includes(l))].map((w) => `${f}: ${w}`);
  });
  expect(bad).toEqual([]);
});
