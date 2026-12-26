---
name: verify-yonabe
description: Yonabe（T3 Code と Claude Code のコンテナを Void で Cloudflare に載せた Web アプリ）を、画面から操作して動きを確かめる。起動と停止、Claude と GitHub の認証の保存、repo を開いて PR を出すまで、issue の番号を POST して PR が出る API、MCP の道具、スレッドのターン、止めた後の復元、未ログインの拒否、速さの計測を含む。Yonabe のコードを変えた後、PR を出す前、本番のデプロイの後に使う。
---

# Yonabe を画面から確かめる

触る面は Web の画面1つで、2種類ある。`/yonabe` が起動、停止、認証、repo を開く画面、それ以外の経路が t3 の画面。操作は `agent-browser` だけで行い、台本は `scripts/cloud.sh` にある。

画面の文は、ブラウザの一番の言語が日本語なら日本語、ほかは英語で出る。この文書の「起動して開く」などの名前は日本語の画面のもの。判定は文でなく id と data 属性で見る。言語を決めて開くときは `--args "--lang=en-US,--accept-lang=en-US"`（日本語は `ja-JP`）を付ける。

コンテナは、入口の `main` と、run と会話の専用の台が、合わせて `limits.containers`（既定も最小も2）まで並んで動く（`scripts/cloud.sh status | jq .runContainers`、docs/10 の「run の台」）。本番を2人で同時に操作しない。先に `scripts/cloud.sh phase` を見て、`stopped` でなければ本人が使っている可能性があるので、止めずに確かめる。

## Launch

公開した先（既定。どこを開くかは `yonabe.config.json` の `domain` か `workersSubdomain` で決まる。無ければ `bun run setup` で作るか、持ち主からもらう）

```sh
AC_EMAIL=<Access のポリシーに入っている email> scripts/cloud.sh login   # 入っていれば何もしない。PIN は gog で自分の Gmail から読む。gog が無ければ、`--headed` の agent-browser で手で入る
AC_ENV_FILE=<ANTHROPIC_API_KEY を書いたファイル> scripts/cloud.sh key      # 鍵が無いときだけ。値を画面の欄に入れる。値は出ない
scripts/cloud.sh start    # t3 の画面が出たら戻る。{"openSeconds":…} が出れば使える状態
```

手元（Docker が要る。Cloudflare には触らない。Anthropic には課金される）

```sh
printf 'AGENT_CLOUD_SECRET=%s\nDEV_NO_AUTH=1\n' "$(openssl rand -base64 32)" > .env   # 無いときだけ
bun install && mkdir -p artifacts && (nohup bunx vite --port 5291 --strictPort > artifacts/dev.log 2>&1 & echo $! > artifacts/dev.pid)
until curl -sf -o /dev/null http://localhost:5291/yonabe/api/status; do sleep 2; done   # 初回はイメージを組むので1分ほど
export AC_URL=http://localhost:5291 AC_SESSION=yonabe-local AC_PROFILE=$(mktemp -d)
```

`localhost:3773` はこの Mac の t3 で、別のもの。触らない。

## Doctor

```sh
scripts/cloud.sh open && scripts/cloud.sh status | jq '{phase,lastError,key,github,repo,usage}'   # 終了コード3なら login が要る
scripts/cf-instance.sh        # Cloudflare 側の状態。running は動いている台の数。main と専用の台を合わせて 0 から limits.containers（既定2）まで
bun run check       # 未ログインが全部断られる
```

本番のデプロイの直後は、5分待ってから `stop` と `start` をする。動いている Durable Object は最長5分、コンテナは止めるまで、前の版のまま残る。

`lastError` が null で、`phase` と `running` が合っていれば操作してよい。

## Drive

| 命令 | すること |
| --- | --- |
| `scripts/cloud.sh start [待つ秒]` / `stop` | 「起動して開く」「保存して止める」を押して待つ。`start` の FAIL の読み方は `features/lifecycle.md` |
| `scripts/cloud.sh project` | 起動した直後の t3 に `~/work/demo` を足す。復元した後は要らない |
| `scripts/cloud.sh new [worktree]` | 新しいスレッドの下書きを開く。プロジェクトは `AC_PROJECT` で選ぶ（既定は demo） |
| `scripts/cloud.sh claude` / `github [owner]` | 標準入力の値を画面の欄から保存する。`key` は API キー |
| `scripts/cloud.sh repo <owner/repo>` | 「repo を開く」で開き、専用の台の t3 の画面に移るまで待つ。`main` は起こさない |
| `scripts/cloud.sh github-default <owner>` / `github-delete <owner>` | 既定にする、消す。owner の無いものは `*` |
| `scripts/cloud.sh turn '<文>'` | Haiku 5.5 で送り、「Stop generation」が消えるか、終わったターンの数が増えるまで待つ。Enter が拾われなければ1回だけ送り直す |
| `scripts/cloud.sh status` / `metrics` | 状態、ターンの数、メモリの JSON |
| `scripts/runs.sh post <owner/repo> <issue>` / `wait <id>` / `cancel <id>` / `raw` | `POST /api/runs` を外から叩く。トークンはファイルで渡す（`features/runs-api.md`） |
| `scripts/runs.sh task <owner/repo> <task>` | `.yonabe/tasks.json` の決まった命令の run を並べる。`wait` と `get` で `exitCode` と `output` を見る（`features/task-runs.md`） |
| `scripts/task-run-check.sh <イメージ>` | 手元の Docker だけ。コンテナの台本 `task.mjs` を、本番と同じく capability を外した exec で流す（`features/task-runs.md`） |
| `scripts/task-run-local.sh <owner/repo>` | 手元だけ。決まった命令の run を本物の GitHub の試験用 repo で通しで見る。値を入れて消すのも台本が行う。`AC_ENV_FILE` を渡すと claude の task も流す（`features/task-runs.md`） |
| `bun scripts/mcp.ts discover` / `tools` / `call <道具> [JSON]` / `oauth` / `raw` | `/api/mcp` を外から叩く（`features/mcp.md`） |
| `scripts/mcp-gateway-check.sh` | 手元だけ。外部の MCP の中継を、登録から消すまで通しで見る（`features/mcp-gateway.md`） |
| `scripts/mcp-oauth-check.sh [画像の置き場]` | 手元だけ。OAuth でログインする外部の MCP を、偽のサービスを相手に「つなぐ」から消すまで通しで見る。vite も自分で起こす（`features/mcp-oauth.md`） |
| `scripts/settings-chat-check.sh [置き場]` | 手元だけ。設定のチャットの台を起こし、その台の中からは設定を読め、`main` の中と外からは読めないことを見る。本物の Claude Code も偽のモデルで動かす。鍵は要らず、課金されない（`features/settings-chat.md`） |
| `scripts/project-link-check.sh` | 手元の Docker だけ。No project の会話の hook と道具、t3 の文書に無い `/ws` の口を見る。t3 の版を上げるときは必ず流す（`features/project-link.md`） |
| `scripts/codex-hook-check.sh` | 手元の Docker だけ。本物の Codex と t3 を偽のモデルで動かし、`/etc/codex/requirements.toml` の hook が `pull_request_merge` を止めることを見る。権限が Auto の会話で、コマンドがサンドボックスの中で動き、歯止めが付くことも見る。t3 か Codex の版を上げるときは必ず流す（docs/09 の「歯止め」） |
| `scripts/routing-check.sh [置き場]` | 手元の Docker と agent-browser。t3 を2台起こし、要求の行き先の決め方、t3 より先に動くスクリプト、止まった台の画面を見る。モデルは偽物で、課金されない。t3 の版を上げるときと、`lib/routing.ts`、`lib/relay.ts`、`client/environment.js`、`lib/unit-page.ts`、`client/unit.js` を変えたときに流す |
| `scripts/transcript-read-check.sh [置き場]` | 手元の Docker と agent-browser。会話を作ってコンテナを止め、止めたまま写しから読み、「起こして続ける」で続きを送る。モデルは偽物で、課金されない。t3 の版を上げるときと、`lib/relay.ts`、`lib/transcript-view.ts`、`client/transcript.js` を変えたときに流す（`features/history.md`） |
| `scripts/turn-time-check.sh <イメージ>` | 手元の Docker だけ。本物の t3 に偽のモデルでターンを1本流し、`state.mjs turns` の `latestTurnAt` がそのターンの終わりの時刻になることを見る。課金されない。t3 の版を上げるときに流す（docs/10 の「放っておかれて止まるまでの時間」） |
| `scripts/cloud.sh mcp` / `mcp-add <名前> <URL>` / `mcp-delete <名前>` | 外部の MCP のサーバと呼び出しの記録の JSON、登録（トークンは標準入力）、削除。本番でも使う |
| `scripts/cloud.sh term <台本> <png> [引数...]` | t3 のスレッドの端末で台本を流して撮る。本番のコンテナの中を見るときに使う（例 `"$ROOT/scripts/mcp-gateway-inside.sh"`）。台本は絶対パスで渡す。`$ROOT` は cloud.sh と同じ版の checkout で、repo の中で流すなら `ROOT=$PWD`。相対パスは流した場所から読むので、checkout の外から流すと見つからない。台本が無いか、読めないか、空なら、端末に送らずに失敗にする |
| `scripts/cloud.sh env` / `env-set <owner/repo> <名前>` / `env-enter …` / `env-delete …` | repo の環境変数の一覧、保存（値は標準入力）、足りない行から保存、削除（`features/repo-env.md`） |
| `scripts/cloud.sh history [語]` / `open-session <threadId>` | 履歴の一覧の JSON。一覧の行を押して t3 のそのスレッドに移る（`features/history.md`） |
| `scripts/chat-check.sh <元の会話の道> <対象の会話の道> [画像の置き場]` | t3 の画面に足したスクリプトを確かめる（`features/joined-chat.md`） |
| `scripts/cloud.sh switch '<文>' [待つ秒]` | No project の下書きから送り、対象の会話の画面が出るまでの秒数を出す（`features/joined-chat.md` の「移るまでの時間を測る」） |
| `scripts/cloud.sh status \| scripts/logs-check.sh [時間]` | 本番だけ。status の記録が Workers Logs にも出ているかを突き合わせる。行は遅れて届く（`features/logs.md`） |
| `scripts/measure-prod.sh starts 5` など | 速さの計測。1試行1行の JSON |

判定は、`main` の `data-phase`、ボタンの名前、API の JSON で行う。画面の文章では判定しない。機能ごとの手順は `features/README.md` にある。

## Evidence

- 置き場は、worktree ではない本体の checkout の `artifacts/verify/<日時>/`（gitignore 済み）。`scripts/cloud.sh shot <ファイル>` で撮る
- 操作の前と後の両方を残す。ターンは、画面の「done」だけでなく「Changes」の差分でファイルが変わったことを見る
- 止まったことは、画面でなく `scripts/cf-instance.sh` で見る。一覧は遅れるので、`running` が 0 というだけで決めず、動いていたときと `started_at` が同じ行が `failed` か `stopped` に変わったことを見る
- API を直接叩いた結果だけで、画面の動きを確かめたことにしない
- 鍵とトークンの値、Cookie、PIN を証拠に入れない

## Cleanup

```sh
scripts/cf-instance.sh; scripts/cloud.sh stop      # 先に started_at を控える。動いている間は課金される
sleep 40; scripts/cf-instance.sh                   # 同じ started_at の行が failed か stopped になっていること
scripts/cloud.sh key-delete; scripts/cloud.sh github-delete '*'    # 試験の鍵とトークンを入れたときだけ
scripts/cloud.sh close
[ -f artifacts/dev.pid ] && kill "$(cat artifacts/dev.pid)" && rm artifacts/dev.pid    # 手元で立てたときだけ。自分の pid だけを止める
ls artifacts/verify                                # 証拠が残っていること
```
