#!/usr/bin/env bash
# GitHub のトークンの振り分け（container/github.mjs、git-credential-agent-cloud.sh、gh-shim.sh）を、偽のトークンで確かめる。GitHub には触らない
set -euo pipefail
IMAGE="${1:-yonabe:dev}"; C="ac-gh-$$"
. "$(dirname "$0")/on-exit.sh"
on_exit 'docker rm -f "$C" >/dev/null 2>&1 || true'
docker run -d --platform linux/amd64 --name "$C" "$IMAGE" >/dev/null
bad=0
is() { if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "FAIL: $1: 「$2」（期待は「$3」）"; bad=1; fi; }
ex() { docker exec "$C" sh -c "$1" 2>&1; }
apply() { docker exec -e AGENT_CLOUD_GITHUB="$1" "$C" node /opt/agent-cloud/github.mjs apply >/dev/null; }
# 本物の gh を、受け取ったトークンを出すだけのものに替える
docker exec -u 0 "$C" sh -c 'printf "#!/bin/sh\necho \"\$GH_TOKEN\"\n" > /usr/bin/gh'
ex 'for o in Alice org-b carol; do mkdir -p /tmp/$o; git -C /tmp/$o init -q; git -C /tmp/$o remote add origin https://github.com/$o/r.git; done' >/dev/null
git_token() { ex "printf 'protocol=https\nhost=$2\npath=$1\n\n' | GIT_TERMINAL_PROMPT=0 git credential fill 2>&1 | sed -n 's/^password=//p'"; }
gh() { ex "cd $1; gh $2 2>/dev/null"; }
author() { ex "git -C /tmp/$1 commit -q --allow-empty -m x && git -C /tmp/$1 log -1 --format='%an <%ae>'"; }

apply '{"default":"org-b","tokens":[{"owner":"Alice","token":"TA","name":"Alice","email":"1+Alice@example.com"},{"owner":"org-b","token":"TB","name":"Bob \"B\" C","email":"2+bob@example.com"}]}'
is "git: owner のトークン" "$(git_token alice/x.git github.com)" TA
is "git: 大文字と小文字を分けない" "$(git_token ORG-B/y.git github.com)" TB
is "git: トークンの無い owner には返さない" "$(git_token carol/z.git github.com)" ""
is "git: どの owner のものが要るかを出す" "$(ex "printf 'protocol=https\nhost=github.com\npath=carol/z\n\n' | GIT_TERMINAL_PROMPT=0 git credential fill" | grep -c 'no GitHub token for carol')" 1
is "git: github.com 以外には返さない" "$(git_token alice/x example.com)" ""
is "gh: 今の repo の origin" "$(gh /tmp/Alice 'pr create')" TA
is "gh: repo の外では既定" "$(gh /home/node 'auth token')" TB
is "gh: -R" "$(gh /tmp/org-b 'pr list -R alice/r')" TA
is "gh: --repo=" "$(gh /tmp/org-b 'pr list --repo=alice/r')" TA
is "gh: GH_REPO" "$(ex 'cd /tmp/org-b; GH_REPO=alice/r gh pr list')" TA
is "gh: repo clone" "$(gh /home/node 'repo clone alice/r')" TA
is "gh: api" "$(gh /tmp/org-b 'api -X POST /repos/alice/r/pulls')" TA
is "gh: PR の URL" "$(gh /tmp/org-b 'pr view https://github.com/alice/r/pull/1')" TA
is "gh: トークンの無い owner では既定と注意" "$(ex 'cd /tmp/carol; gh pr list 2>&1' | tr '\n' ' ' | grep -c 'no GitHub token for carol.*TB')" 1
is "名義: owner のトークンの持ち主" "$(author Alice)" 'Alice <1+Alice@example.com>'
is "名義: それ以外は既定の持ち主" "$(author carol)" 'Bob "B" C <2+bob@example.com>'

apply '{"default":null,"tokens":[{"owner":"org-b","token":"TB","name":"b","email":"b@x"},{"owner":null,"token":"ANY","name":"any","email":"any@x"}]}'
is "classic: 入れていない owner に使う" "$(git_token carol/z.git github.com)" ANY
is "classic: owner のものがあればそちら" "$(git_token org-b/z.git github.com)" TB
is "gh: classic" "$(gh /tmp/carol 'pr list')" ANY
is "入れ替えた後に前のものが残らない" "$(ex 'grep -rl TA /tmp/agent-cloud | wc -l' | tr -d ' ')" 0

is "git の設定とリモート URL にトークンが無い" "$(ex 'cd /tmp/org-b; git config --list | grep -cE "ANY|TB"')" 0
apply '{"default":null,"tokens":[]}'
is "消すと git に返さない" "$(git_token org-b/z.git github.com)" ""
is "消すと gh に渡さない" "$(gh /tmp/org-b 'auth token')" ""
is "消すとファイルが残らない" "$(ex 'ls /tmp/agent-cloud | wc -l' | tr -d ' ')" 0
finish "$bad"
