import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "void/config";
import { parseSettings, voidConfig } from "./lib/settings";

// 導入ごとの値は yonabe.config.json（gitignore 済み）にあり、bun run setup が作る。
// 無いときは、ビルドとテストと手元の開発だけができる形になる。公開先も Access の値も持たないので、出しても誰にも開かない
const file = new URL("./yonabe.config.json", import.meta.url);
export default defineConfig(voidConfig(existsSync(file) ? parseSettings(JSON.parse(readFileSync(file, "utf8"))) : { name: "yonabe" }));
