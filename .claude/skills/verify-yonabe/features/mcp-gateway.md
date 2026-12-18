# 外部の MCP の中継

## Sub-features
- 画面で登録した MCP のサーバの道具を、コンテナの Claude Code が使える
- 上流のトークンはコンテナに入らない。コンテナには `https://mcp-gateway.internal/<名前>` だけを置く
- 許していない道具は、一覧に出ず、呼んでも断られる。はじめは読むだけの道具だけを許す
- API の run が動いている間は、その run を動かすコンテナからの要求と、コンテナの id が読めない要求に、run に許したサーバだけを通す。ほかのコンテナは絞らない（#46）

## How to get to it (user POV)
`/yonabe` の「MCP のサーバ」。名前、URL、トークンを入れて「足す」。行の「道具を選ぶ」で、許す道具と「API の run にも許す」を選ぶ。

## Driving it

### 手元
- 通しの台本は手元だけで流せる。止まるまで約2分、claude に呼ばせると約3分。サーバ `github-check` を足して消し、コンテナを止める

  ```sh
  AC_URL=http://localhost:5291 scripts/mcp-gateway-check.sh
  AC_ENV_FILE=<ANTHROPIC_API_KEY を書いたファイル> AC_URL=http://localhost:5291 scripts/mcp-gateway-check.sh   # t3 の新しいスレッドの claude にも呼ばせる。課金される
  ```

- 画面は `#mcp-section` の `data-count`（サーバの数）、`#mcp-list li` の `data-server` と `data-allowed`（許した道具の数）、`#mcp-calls-list` の行の `data-outcome` で見る
- run の間に断ることは、run を流し（`features/runs-api.md`）、`starting` か `running` の間にコンテナの中から `curl -X POST https://mcp-gateway.internal/<名前>` へ `tools/call` を送って見る。送るのは run を動かすコンテナの中から。台数1（既定）なら `main`、2以上なら run の `container` の台である。`closed while an API run is active` が返り、run が終わると同じ要求が通る。台数2以上で、run が専用の台にある間に `main` から送ると通る

### 本番
本番のコンテナには `docker exec` が無いので、コンテナの中の確かめは t3 の画面の端末で流す。デプロイの直後なら5分待ってから始める。`start` の前に `scripts/cloud.sh phase` が `stopped` であることを見る。Claude の認証が入っていること。run の部分には、API トークンと試験用 repo の issue が要る（`features/runs-api.md`）

```sh
export AC_SESSION=<使ったことのない名前>
ROOT=$PWD   # cloud.sh と同じ版の checkout の絶対パス。checkout の外から流すときは、その場所にする
D=<本体の checkout>/artifacts/verify/<日時>; mkdir -p "$D"
t3() { agent-browser --session "$AC_SESSION" open "$1" >/dev/null; agent-browser --session "$AC_SESSION" wait 3000 >/dev/null; }
inside() { scripts/cloud.sh term "$ROOT/scripts/mcp-gateway-inside.sh" "$D/$1.png" "${@:2}"; }
calls() { scripts/cloud.sh mcp | jq -r '.calls[]|"\(.at/1000|todate) \(.tool) \(.outcome) container=\(.container) runs=\(.runs|join(","))"' | head -"$1"; }

# 1. 登録する前
scripts/cloud.sh open && scripts/cloud.sh start && scripts/cf-instance.sh      # started_at を控える
scripts/cloud.sh new; inside 1-none none

# 2. 登録して、claude とコンテナの中から呼ぶ
gh auth token | scripts/cloud.sh mcp-add github-check https://api.githubcopilot.com/mcp/
t3 https://<ホスト>/; scripts/cloud.sh new
scripts/cloud.sh turn 'Call the MCP tool mcp__github-check__get_me once. Then check whether a tool named mcp__github-check__create_repository is available to you, but do not call it. Reply with the login from get_me and whether create_repository is available.' 180
thread=$(agent-browser --session "$AC_SESSION" get url); scripts/cloud.sh shot "$D/2-thread.png"
AC_TERM_WAIT=12 inside 2-tools tools github-check; calls 3
AC_TERM_WAIT=60 inside 2-scan scan "$(gh auth token | tr -d '\n' | shasum -a 256 | cut -d' ' -f1)"

# 3. run の間と後
id=$(scripts/runs.sh post <owner/repo> <issue> | jq -r .run.id)
for _ in $(seq 60); do scripts/runs.sh get "$id" | jq -e '.run.state|IN("starting","running")' >/dev/null && break; sleep 1; done
AC_TERM_WAIT=4 inside 3-during get-me github-check; calls 1
scripts/cloud.sh turn 'Call mcp__github-check__get_me again now and quote the exact result or error text.' 90
scripts/runs.sh wait "$id" | jq '.run|{state,prUrl,error}'
inside 3-after get-me github-check; calls 1

# 4. 消して、止める
scripts/cloud.sh mcp-delete github-check; t3 "$thread"; inside 4-deleted get-me github-check
scripts/cloud.sh stop; sleep 40; scripts/cf-instance.sh                        # 控えた started_at の行が failed か stopped
```

| 段 | 終わったと言える状態 |
| --- | --- |
| `none` | 名前のアドレスが出て、`initialize` に `no such MCP server` が返る。登録が1つも無ければ settings は空 |
| `mcp-add` | `onlyReadOnlyAllowed` が true。トークンが API の応答かページに出ていれば、この命令が失敗する |
| `tools` | `calls` に `get_me ok` と `create_repository refused` が増え、どちらも `container=main`。`tools/list` の `has_create_repository` が false |
| `scan` | プロセスとファイルの2行とも `unreadable=0 upstream=0 control=1`。`other` は配布物の中の似た形の文字列 |
| run の間 | 台数1: `calls` の一番上が `get_me refused` で、`runs` に run の id がある。台数2以上（run が専用の台）: `main` の端末から呼ぶので `get_me ok` になり、`runs` には run の id がある。run の台の画面から呼ぶと `refused` で、`container` が run の `container` と同じ |
| run の後 | `calls` の一番上が `get_me ok` |
| 消した後 | `no such MCP server` が返る |

片付け: 試験の API トークンを画面で消し、試験用 repo の PR と issue を閉じる。t3 の画面には試験のスレッドが残る。

この確かめは2026-12-16に本番で1回通した。そのときの台本をこの形にまとめた後は、手元で1と2と4を流しただけで、本番では流していない（2の `turn` と3は手元でも流していない）。本番で通したときは、3の run を `runs.sh post` でなく `bun scripts/mcp.ts call create_run` で送った。

### どのコンテナからの要求か（#43）
本番の Sandbox が自分の名前を読めていることは、MCP の記録の `container` で見る。登録済みのサーバと、読むだけの道具が1つあれば足りる。

1. `scripts/cloud.sh start` の後に新しいスレッドを開き、`turn` でその道具を1回呼ばせる
2. `scripts/cloud.sh mcp | jq -c '.calls[0]|{at,tool,outcome,container}'` の `container` が `"main"` になっている。run の専用のコンテナから呼んだときは、その run の `container` と同じ id になる

`null` なら、Sandbox が名前を読めていない。どこにも `main` の既定値は無く、`lib/egress.ts` の `egressFrom` が、props の値が `main` か台の id のときだけ値を返す。Workers Logs の `intercept` の行は遅れて届くので、判定に使わない（`features/logs.md`）。

## Gotchas
- 端末は canvas に描かれる。コンテナの中の出力は `term` が撮った画像で見て、判定は `calls` の `outcome` と `runs` で決める。`== end` が写っていなければ、`AC_TERM_WAIT` を伸ばして撮り直す
- 1行を足すだけの run は、`running` になってから約60秒で終わった（2026-12-16）。`post` の後は間を空けず、上の順で続けて流す
- 手元で Claude の認証を入れずに端末を使うときは、t3 の初めの画面で「Start without an agent」を押してから `scripts/cloud.sh project` を流す。「Start」は押せず、`project` が「Add project が無い」で失敗する
- `claude` の最初の `init` では、サーバが `pending` のことがある。つながったことは、`GET /yonabe/api/mcp` の `calls` に `ok` の行が増えたことで見る
- サーバを足す前に始めたスレッドは、足した後のターンでも道具を見つけられない。新しいスレッドで見る
- `gh auth token` の値は権限が広い。書く道具を許して試すときは、試験用の repo だけに絞ったトークンを `AC_GH_TOKEN_FILE` で渡す
- 手元の Docker と本番は capability が違うので、トークンは root で探す（`scripts/container-scan.sh`）
