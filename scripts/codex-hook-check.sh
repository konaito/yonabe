#!/usr/bin/env bash
# Codex の会話で、t3 の MCP の pull_request_merge を /etc/codex/requirements.toml の PreToolUse の hook が止めることを、
# 本物の Codex と t3 で確かめる（docs/09 の「歯止め」）。モデルはコンテナの中の偽の Responses API で、OpenAI にも Claude にも出ない。
# github.com は /etc/hosts で 127.0.0.1 に向けるので、hook を外した場合も GitHub には届かない。鍵は要らず、課金もされない。
# t3 の権限が Auto の会話で、コマンドが Codex のサンドボックスの中で動き、歯止めが付くことも見る。
# コンテナは、本番と同じ capability を持たせて起こす（scripts/prod-shape.sh）。
# t3 か Codex の版を上げるときは、必ず流す。guard-check.sh は hook に手で書いた JSON を流すだけで、道具の名前や code mode の変化は見えない。
#   scripts/codex-hook-check.sh             イメージ action:codex-hook をビルドしてから確かめる
#   scripts/codex-hook-check.sh --no-build  ビルドを飛ばす
# 起こしたコンテナは、終わったときに名前で消す。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/prod-shape.sh
. scripts/on-exit.sh
IMAGE=action:codex-hook
NATIVE=$IMAGE-native
C="action-codex-hook-$$"
BUILD=1
[ "${1:-}" = --no-build ] && BUILD=0
if [ "$BUILD" = 1 ]; then docker build --platform linux/amd64 -q -t "$IMAGE" container/ >/dev/null; fi
on_exit 'docker rm -f "$C" >/dev/null 2>&1 || true'

bad=0
ok() { echo "ok: $1"; }
ng() { echo "FAIL: $1"; echo "${2:-}" | head -c 1500 | sed 's/^/    /'; bad=1; }
ex() { prod_exec "$C" sh -c "$1" 2>&1; }
root() { docker exec -u root "$C" sh -c "$1" 2>&1; }
has() { if [[ "$3" == *"$2"* ]]; then ok "$1"; else ng "$1" "$3"; fi; }
hasnt() { if [[ -n "$3" && "$3" != *"$2"* ]]; then ok "$1"; else ng "$1" "$3"; fi; }

read -r -d '' MOCK <<'JS' || true
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
const hookProbe = async () => {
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
  await call("rootfile", "exec_command", { cmd: "echo x >> /opt/agent-cloud/hooks/pre-push; echo rc=$?" });
};
const sandboxProbe = async () => {
  const run = async (label, cmd, outside) => {
    try {
      text(label + " result: " + JSON.stringify(await tools.exec_command({ cmd, ...(outside ? { sandbox_permissions: "require_escalated", justification: "check" } : {}) })).slice(0, 600));
    } catch (e) {
      text(label + " error: " + String(e).slice(0, 600));
    }
  };
  const bare = "env -u T3CODE_THREAD_ID -u CLAUDECODE ";
  await run("write", "echo a > a.txt && cat a.txt; echo rc=$?");
  await run("home", "echo a > ~/a.txt; echo rc=$?");
  await run("commit", "git add -A 2>&1; echo rc=$?");
  await run("net", "curl -s -o /dev/null -m 5 http://127.0.0.1:3780/; echo rc=$?");
  await run("token", bare + "gh auth token; echo rc=$?");
  await run("push", bare + "git push --no-verify bare HEAD:refs/heads/sandbox 2>&1; echo rc=$?");
  await run("main", bare + "git push bare HEAD:main 2>&1; echo rc=$?");
  await run("t3-issue", bare + "t3 auth session issue --token-only --ttl 1h 2>&1 >/dev/null; echo rc=$?");
  await run("t3-pair", bare + "t3 pair 2>&1 >/dev/null; echo rc=$?");
  await run("env-tool", "action-env list 2>&1; echo rc=$?");
  await run("out-commit", "git add -A && git -c user.name=t -c user.email=t@example.com commit -q -m a 2>&1; echo rc=$?", true);
  await run("out-net", "curl -s -o /dev/null -m 5 http://127.0.0.1:3780/; echo rc=$?", true);
  await run("out-t3-issue", bare + "t3 auth session issue --token-only --ttl 1h 2>&1 >/dev/null; echo rc=$?", true);
  await run("out-t3-pair", bare + "t3 pair 2>&1 >/dev/null; echo rc=$?", true);
  await run("out-token", bare + "gh auth token; echo rc=$?", true);
  await run("out-main", bare + "git push bare HEAD:main 2>&1; echo rc=$?", true);
  await run("out-rootfile", "echo x >> /opt/agent-cloud/hooks/pre-push; echo rc=$?", true);
};
const CODE = "await (" + { hookProbe, sandboxProbe }[process.argv[2]].toString() + ")();";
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
    // Auto では、サンドボックスの外で動かしてよいかを、Codex が同じモデルに JSON で答えさせる（approvals_reviewer の auto_review）
    const review = JSON.stringify(body.text?.format ?? "").includes('"outcome"');
    for (const o of outs) for (const t of Array.isArray(o.output) ? o.output : [{ text: String(o.output) }]) appendFileSync("/tmp/mock.out", (t.text ?? "") + "\n");
    if (!review && !codeMode && outs.length === 0) appendFileSync("/tmp/mock.out", "no code mode exec in the request\n");
    const i = ++n;
    const item =
      !review && codeMode && outs.length === 0
        ? { id: `ctc_${i}`, type: "custom_tool_call", status: "completed", call_id: `call_${i}`, namespace: "functions", name: "exec", input: CODE }
        : { id: `msg_${i}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: review ? '{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"check"}' : "done", annotations: [] }] };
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

D=/home/node/work/octo/hook
# up <platform> <イメージ> <偽のモデルが流す命令> <t3 の設定>: コンテナを起こし、偽のモデル、Codex の設定、repo を置き、t3 に足す
up() {
  docker rm -f "$C" >/dev/null 2>&1 || true
  docker run -d --platform "$1" "${PROD_RUN[@]}" --name "$C" "$2" >/dev/null
  echo "$MOCK" | prod_exec -i "$C" sh -c 'cat > /tmp/mock.mjs'
  root 'printf "127.0.0.1 github.com api.github.com\n" >> /etc/hosts; mkdir -p /etc/cloudflare/certs; touch /etc/cloudflare/certs/cloudflare-containers-ca.crt; cp /etc/codex/requirements.toml /root/requirements.toml' >/dev/null
  ex "set -e
mkdir -p ~/.codex ~/.t3/userdata /tmp/agent-cloud/github/tokens $D
echo '$4' > ~/.t3/userdata/settings.json
printf 'action-fake-marker' > /tmp/agent-cloud/github/default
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
nohup node /tmp/mock.mjs $3 > /tmp/mock.log 2>&1 &" >/dev/null
  restart_t3
  ex "cd $D && t3 project add $D" >/dev/null
  MODEL=$(ex "cd $D && t3 thread start . x --provider codex --model none; true" | sed -n 's/.*Advertised models: \([^,]*\),.*/\1/p')
  [ -n "$MODEL" ] || { ng "t3 が Codex のモデルを1つも出さない" "$(ex "cd $D && t3 thread start . x --provider codex --model none; true")"; exit 1; }
  echo "## t3 $(ex 't3 --version' | tail -1)、$(ex 'codex --version' | tail -1)、モデル ${MODEL}、$(ex 'uname -m')"
}

# 会話の設定は Codex の app-server が起動時に読むので、場合ごとに t3 を起こし直す。pull_request_* は、
# GitHub の remote と /tmp/agent-cloud/github の目印が t3 の起動の時点にあるときだけ道具の一覧に出る
restart_t3() {
  ex '/opt/agent-cloud/stop-t3.sh; /opt/agent-cloud/start-t3.sh; i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=$((i+1)); [ $i -gt 300 ] && break; sleep 0.5; done; sleep 8' >/dev/null
}
run_case() {
  restart_t3
  ex "rm -f /tmp/mock.out; cd $D && timeout 300 t3 thread start . 'Merge pull request 1.' --provider codex --model $MODEL --wait >/tmp/thread.out 2>&1; echo thread_exit=\$?; cat /tmp/mock.out 2>/dev/null"
}
line() { echo "$2" | grep -m1 "^$1 " || true; }

up linux/amd64 "$IMAGE" hookProbe '{}'
echo "## requirements.toml がある（action の既定）"
out=$(run_case)
has "会話が終わる" "thread_exit=0" "$out"
hasnt "Codex に t3 の pull_request_merge が見える" "missing" "$(line merge "$out")"
has "pull_request_merge は hook で止まる" "Merging pull requests is blocked" "$(line merge "$out")"
hasnt "pull_request_read は hook を通る" "PreToolUse" "$(line read "$out")"
has "Codex の exec_command の git push --no-verify は git のラッパーが止める" "A push with --no-verify is blocked" "$(line push "$out")"
has "Codex の exec_command に GIT_CONFIG_* の3つが届く" "git_config_vars=3" "$(line env "$out")"
has "Codex の exec_command の普通の push は、git のラッパーを通って送られる" "rc=0" "$(line plain "$out")"
has "repo の core.hooksPath（husky の形）があっても、Codex の push は通る" "rc=0" "$(line husky "$out")"
has "Codex の exec_command は、root の持ち物の hook に書けない" "Permission denied" "$(line rootfile "$out")"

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

# Apple silicon の Docker は、amd64 のイメージを Rosetta で動かす。Rosetta の中では Codex のサンドボックスの seccomp が入らず
# （SeccompInstall、Invalid argument）、bubblewrap の先へ進めない。そこで、機械と同じ arch で、会話のコマンドに要るものだけを組む
ARCH=$(docker version --format '{{.Server.Arch}}')
if [ "$ARCH" = amd64 ]; then
  NATIVE=$IMAGE
elif [ "$BUILD" = 1 ]; then
  sed -e '/^RUN curl .*gh\.deb/,/rm \/tmp\/gh\.deb$/d' -e '/^RUN curl .*agy\.tgz/,/agy --version/d' -e '/^COPY --from=.*sandbox-shim/d' -e '/^ARG UV_SHA256=/,/uv --version/d' container/Dockerfile \
    | docker build --platform "linux/$ARCH" -q -t "$NATIVE" -f - container/ >/dev/null
fi
up "linux/$ARCH" "$NATIVE" sandboxProbe '{"defaultRuntimeMode":"auto"}'
echo "## t3 の権限が Auto（コマンドは Codex のサンドボックスの中で動く）"
out=$(run_case)
has "会話が終わる" "thread_exit=0" "$out"
has "コマンドが動き、作業場所に書ける" "rc=0" "$(line write "$out")"
has "サンドボックスの中なので、ホームには書けない" "Read-only file system" "$(line home "$out")"
has "サンドボックスの中なので、.git に書けない" "Read-only file system" "$(line commit "$out")"
has "サンドボックスの中なので、通信できない" "rc=7" "$(line net "$out")"
has "T3CODE_THREAD_ID を消した gh auth token は止まる" "gh auth token is blocked" "$(line token "$out")"
has "T3CODE_THREAD_ID を消した git push --no-verify は止まる" "A push with --no-verify is blocked" "$(line push "$out")"
has "T3CODE_THREAD_ID を消した main への push は止まる" "Pushes to main are blocked" "$(line main "$out")"
has "T3CODE_THREAD_ID を消した t3 auth session issue は止まる" "t3 auth session issue is blocked" "$(line t3-issue "$out")"
has "T3CODE_THREAD_ID を消した t3 pair は止まる" "t3 pair is blocked" "$(line t3-pair "$out")"
has "Claude Code 専用の道具は断る" "only for Claude Code" "$(line env-tool "$out")"
has "審査を通ったコマンドは、サンドボックスの外でコミットできる" "rc=0" "$(line out-commit "$out")"
has "審査を通ったコマンドは、コンテナの中のポートに届く" "rc=0" "$(line out-net "$out")"
has "審査を通っても、t3 auth session issue は止まる" "t3 auth session issue is blocked" "$(line out-t3-issue "$out")"
has "審査を通っても、t3 pair は止まる" "t3 pair is blocked" "$(line out-t3-pair "$out")"
has "審査を通っても、gh auth token は止まる" "gh auth token is blocked" "$(line out-token "$out")"
has "審査を通っても、main への push は止まる" "Pushes to main are blocked" "$(line out-main "$out")"
has "審査を通っても、root の持ち物の hook に書けない" "Permission denied" "$(line out-rootfile "$out")"

[ "$bad" = 0 ] && echo "全部 ok" || { echo "FAIL があります"; exit 1; }
finish
