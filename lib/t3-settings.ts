// t3 のサーバーの設定（~/.t3/userdata/settings.json）の既定のモデルを書くスクリプト。コンテナの中で node -e で動かす（lib/container.ts）。
// 本文は環境変数で渡し、引数に入れない。失敗したときのエラーの文（lib/container.ts の run）に本文が丸ごと載るため。
// 退避の無い最初の起動では、t3 が起きる前で ~/.t3/userdata がまだ無いので、ディレクトリから作る。
// test/t3-settings.test.ts で、手元の node で同じ呼び方をして確かめる
export const T3_MODEL_ARGV = ["node", "-e", "eval(process.env.YONABE_T3_MODEL_SCRIPT)"];
export const T3_SETTINGS = "/home/node/.t3/userdata/settings.json";
export const T3_MODEL_SCRIPT = `
const fs = require("fs");
const [file, model, prev] = process.argv.slice(1);
let s = {};
try { s = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
const c = s.defaultModelSelection;
const current = c ? (c.instanceId === "claudeAgent" ? c.model : c.instanceId + "/" + c.model) : null;
if (c == null || (prev !== "" && current === prev)) {
  s.defaultModelSelection = { instanceId: "claudeAgent", model };
  fs.mkdirSync(require("path").dirname(file), { recursive: true });
  fs.writeFileSync(file + ".yonabe", JSON.stringify(s, null, 2) + "\\n");
  fs.renameSync(file + ".yonabe", file);
  console.log(JSON.stringify({ written: true, current: model }));
} else console.log(JSON.stringify({ written: false, current }));
`;
