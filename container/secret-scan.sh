#!/bin/sh
# 差分（標準入力）の追加された行に、トークンに見える文字列があれば exit 1、無ければ 0（/opt/agent-cloud/secret-scan.sh）。
# git の pre-commit と pre-push が使う。見るのは次の2つ
#   1. 形: Claude の API キーと setup-token（sk-ant-…）、GitHub のトークン（ghp_、gho_、ghu_、ghs_、ghr_、github_pat_）
#   2. 中身: 画面から入れた GitHub のトークン（/tmp/agent-cloud/github の tokens/ と default）と、
#      環境変数の ANTHROPIC_API_KEY、CLAUDE_CODE_OAUTH_TOKEN。形の変わったトークンもそのまま探す
PATTERN='sk-ant-(api|usr|oat)[0-9]*-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}'
tmp=$(mktemp) || exit 1
lit=$(mktemp) || exit 1
trap 'rm -f "$tmp" "$lit"' EXIT
grep -a '^+' > "$tmp"
if grep -aqE "$PATTERN" "$tmp"; then exit 1; fi
for f in /tmp/agent-cloud/github/default /tmp/agent-cloud/github/tokens/*; do
  [ -f "$f" ] && [ -s "$f" ] && { cat "$f"; echo; } >> "$lit"
done
for v in "${ANTHROPIC_API_KEY:-}" "${CLAUDE_CODE_OAUTH_TOKEN:-}"; do
  [ -n "$v" ] && printf '%s\n' "$v" >> "$lit"
done
# 空の行は全部に当たるので落とす
sed -i '/^[[:space:]]*$/d' "$lit"
if [ -s "$lit" ] && grep -aqF -f "$lit" "$tmp"; then exit 1; fi
exit 0
