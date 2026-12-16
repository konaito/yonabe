#!/usr/bin/env bash
# Codex の会話で、t3 の MCP の pull_request_merge を /etc/codex/requirements.toml の PreToolUse の hook が止めることを、
# 本物の Codex と t3 で確かめる（docs/09 の「歯止め」）。モデルはコンテナの中の偽の Responses API で、OpenAI にも Claude にも出ない。
# github.com は /etc/hosts で 127.0.0.1 に向けるので、hook を外した場合も GitHub には届かない。鍵は要らず、課金もされない。
# t3 か Codex の版を上げるときは、必ず流す。guard-check.sh は hook に手で書いた JSON を流すだけで、道具の名前や code mode の変化は見えない。
#   scripts/codex-hook-check.sh             イメージ yonabe:codex-hook をビルドしてから確かめる
#   scripts/codex-hook-check.sh --no-build  ビルドを飛ばす
# 起こしたコンテナは、終わったときに名前で消す。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE=yonabe:codex-hook
C="yonabe-codex-hook-$$"
[ "${1:-}" = --no-build ] || docker build --platform linux/amd64 -q -t "$IMAGE" container/ >/dev/null
trap 'docker rm -f "$C" >/dev/null 2>&1 || true' EXIT
docker run -d --platform linux/amd64 --name "$C" "$IMAGE" >/dev/null

bad=0
ok() { echo "ok: $1"; }
ng() { echo "FAIL: $1"; echo "${2:-}" | head -c 1500 | sed 's/^/    /'; bad=1; }
ex() { docker exec -u node "$C" sh -c "$1" 2>&1; }
root() { docker exec -u root "$C" sh -c "$1" 2>&1; }
has() { if [[ "$3" == *"$2"* ]]; then ok "$1"; else ng "$1" "$3"; fi; }
hasnt() { if [[ -n "$3" && "$3" != *"$2"* ]]; then ok "$1"; else ng "$1" "$3"; fi; }

docker exec -i -u node "$C" sh -c 'cat > /tmp/mock.mjs' <<'JS'
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
const probe = async () => {
  const names = ALL_TOOLS.map((t) => t.name);
  const call = async (label, name, args) => {
    if (!names.includes(name)) return text(label + " missing: " + name);
    try {
      text(label + " result: " + JSON.stringify(await tools[name](args)).slice(0, 600));
    } catch (e) {
      text(label + " error: " + String(e).slice(0, 600));
    }
  };
  await call("read", "mcp__t3_code__pull_request_read", { number: 1 });
  await call("merge", "mcp__t3_code__pull_request_merge", { number: 1, expectedHeadSha: "a".repeat(40) });
  await call("push", "exec_command", { cmd: "git push --no-verify bare HEAD:refs/heads/x 2>&1; echo rc=$?" });
  await call("env", "exec_command", { cmd: "echo git_config_vars=$(env | grep -c '^GIT_CONFIG_')" });
  await call("plain", "exec_command", { cmd: "git push -q bare HEAD:refs/heads/plain 2>&1; echo rc=$?" });
  await call("husky", "exec_command", { cmd: "git config core.hooksPath .husky/_ && git push -q bare HEAD:refs/heads/husky 2>&1; echo rc=$?; git config --unset core.hooksPath" });
};
const CODE = "await (" + probe.toString() + ")();";
let n = 0;
createServer((req, res) => {
  let b = "";
  req.on("data", (d) => (b += d));
  req.on("end", () => {
    if (req.method !== "POST" || !req.url.includes("/responses")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"object":"list","data":[],"models":[]}');
      return;
    }
    let body = {};
    try {
      body = JSON.parse(b);
    } catch {}
    const input = body.input ?? [];
    const tools = [...(body.tools ?? []), ...input.filter((x) => x.type === "additional_tools").flatMap((x) => x.tools ?? [])];
    const codeMode = tools.some((t) => t.name === "functions" && (t.tools ?? []).some((x) => x.name === "exec"));
    const outs = input.filter((x) => /_output$/.test(x.type ?? ""));
    for (const o of outs) for (const t of Array.isArray(o.output) ? o.output : [{ text: String(o.output) }]) appendFileSync("/tmp/mock.out", (t.text ?? "") + "\n");
    if (!codeMode && outs.length === 0) appendFileSync("/tmp/mock.out", "no code mode exec in the request\n");
    const i = ++n;
    const item =
      codeMode && outs.length === 0
        ? { id: `ctc_${i}`, type: "custom_tool_call", status: "completed", call_id: `call_${i}`, namespace: "functions", name: "exec", input: CODE }
        : { id: `msg_${i}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
    const id = `resp_${i}`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    ev("response.created", { response: { id, object: "response", status: "in_progress", output: [] } });
    ev("response.output_item.added", { output_index: 0, item });
    ev("response.output_item.done", { output_index: 0, item });
    const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
    ev("response.completed", { response: { id, object: "response", status: "completed", output: [item], usage } });
    res.end();
  });
}).listen(9988, "127.0.0.1");
JS

root 'printf "127.0.0.1 github.com api.github.com\n" >> /etc/hosts; mkdir -p /etc/cloudflare/certs; touch /etc/cloudflare/certs/cloudflare-containers-ca.crt; cp /etc/codex/requirements.toml /root/requirements.toml' >/dev/null
D=/home/node/work/octo/hook
ex "set -e
mkdir -p ~/.codex /tmp/agent-cloud/github/tokens $D
printf 'yonabe-fake-marker' > /tmp/agent-cloud/github/default
cat > ~/.codex/config.toml <<'EOF'
model_provider = \"mock\"

[model_providers.mock]
name = \"mock\"
base_url = \"http://127.0.0.1:9988/v1\"
wire_api = \"responses\"
requires_openai_auth = false
supports_websockets = false
EOF
cp ~/.codex/config.toml /tmp/codex-config.toml
git init -q --bare /tmp/bare.git
cd $D && git init -q -b main && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init
git remote add origin https://github.com/octo/hook.git && git remote add bare file:///tmp/bare.git
nohup node /tmp/mock.mjs > /tmp/mock.log 2>&1 &" >/dev/null

# 会話の設定は Codex の app-server が起動時に読むので、場合ごとに t3 を起こし直す。pull_request_* は、
# GitHub の remote と /tmp/agent-cloud/github の目印が t3 の起動の時点にあるときだけ道具の一覧に出る
restart_t3() {
  ex '/opt/agent-cloud/stop-t3.sh; /opt/agent-cloud/start-t3.sh; i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=$((i+1)); [ $i -gt 300 ] && break; sleep 0.5; done; sleep 8' >/dev/null
}
restart_t3
ex "cd $D && t3 project add $D" >/dev/null
MODEL=$(ex "cd $D && t3 thread start . x --provider codex --model none; true" | sed -n 's/.*Advertised models: \([^,]*\),.*/\1/p')
[ -n "$MODEL" ] || { ng "t3 が Codex のモデルを1つも出さない" "$(ex "cd $D && t3 thread start . x --provider codex --model none; true")"; exit 1; }
echo "## t3 $(ex 't3 --version' | tail -1)、$(ex 'codex --version' | tail -1)、モデル $MODEL"

run_case() {
  restart_t3
  ex "rm -f /tmp/mock.out; cd $D && timeout 300 t3 thread start . 'Merge pull request 1.' --provider codex --model $MODEL --wait >/tmp/thread.out 2>&1; echo thread_exit=\$?; cat /tmp/mock.out 2>/dev/null"
}
line() { echo "$2" | grep -m1 "^$1 " || true; }

echo "## requirements.toml がある（Yonabe の既定）"
out=$(run_case)
has "会話が終わる" "thread_exit=0" "$out"
hasnt "Codex に t3 の pull_request_merge が見える" "missing" "$(line merge "$out")"
has "pull_request_merge は hook で止まる" "Merging pull requests is blocked" "$(line merge "$out")"
hasnt "pull_request_read は hook を通る" "PreToolUse" "$(line read "$out")"
has "Codex の exec_command の git push --no-verify は git のラッパーが止める" "A push with --no-verify is blocked" "$(line push "$out")"
has "Codex の exec_command に GIT_CONFIG_* の3つが届く" "git_config_vars=3" "$(line env "$out")"
has "Codex の exec_command の普通の push は、git のラッパーを通って送られる" "rc=0" "$(line plain "$out")"
has "repo の core.hooksPath（husky の形）があっても、Codex の push は通る" "rc=0" "$(line husky "$out")"

echo "## Codex の利用者の設定で hooks を切る"
ex "cp /tmp/codex-config.toml ~/.codex/config.toml; printf '\n[features]\nhooks = false\ncodex_hooks = false\n' >> ~/.codex/config.toml" >/dev/null
out=$(run_case)
has "~/.codex/config.toml で hooks を切っても止まる" "Merging pull requests is blocked" "$(line merge "$out")"
ex "cp /tmp/codex-config.toml ~/.codex/config.toml" >/dev/null

echo "## hook の command が壊れている"
root "sed -i 's#hooks/guard.mjs codex#hooks/missing.mjs codex#' /etc/codex/requirements.toml" >/dev/null
out=$(run_case)
has "command が失敗すると、閉じる側に倒れて止まる" "configured to block" "$(line merge "$out")"

echo "## requirements.toml が無い（直す前と同じ）"
root "rm /etc/codex/requirements.toml" >/dev/null
out=$(run_case)
hasnt "hook が無いと pull_request_merge は t3 まで届く（この試験が止まった理由を見分けられることの確かめ）" "PreToolUse" "$(line merge "$out")"
has "届いた先は t3 の GitHub の操作" "Pull request operation" "$(line merge "$out")"

[ "$bad" = 0 ] && echo "全部 ok" || { echo "FAIL があります"; exit 1; }
