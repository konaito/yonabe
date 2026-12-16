import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const root = join(import.meta.dir, "..");

/**
 * この版が git の repo の根にあるときだけ、追跡しているファイルと、無視していない新しいファイルを返す。
 * ZIP で落とした版と、別の repo の中に書き出した版では null（git ls-files が空か、親の repo の一覧を返すため）
 */
export function gitFiles(...paths: string[]): string[] | null {
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd: root });
  if (top.exitCode !== 0 || realpathSync(top.stdout.toString().trim()) !== realpathSync(root)) return null;
  const ls = Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", ...paths], { cwd: root });
  return ls.stdout.toString().split("\n").filter((f) => f && existsSync(join(root, f)));
}

export function sourceFiles(...paths: string[]): string[] {
  const fromGit = gitFiles(...paths);
  if (fromGit) return fromGit;
  return paths
    .filter((p) => existsSync(join(root, p)))
    .flatMap((p) =>
      statSync(join(root, p)).isFile()
        ? [p]
        : readdirSync(join(root, p), { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => relative(root, join(d.parentPath, d.name))),
    )
    .filter((f) => !f.split("/").includes("node_modules"));
}
