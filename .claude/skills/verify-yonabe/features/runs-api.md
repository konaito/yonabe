# issue の番号から PR を出す API

台本は `scripts/runs.sh`。ブラウザは使わない。仕組みは `docs/04-runs-api.md` にある。

## 前に要るもの

- Claude の試験の鍵と、試験用 repo の owner の GitHub のトークンを、画面から入れてある（`claude-auth.md`、`github.md`）。本番に本人の鍵やトークンが入っていたら、触らずに止まる
- 画面の「API トークン」で作った値を、本体の checkout の `artifacts/` の下のファイルに1行で置き、`RUNS_TOKEN_FILE` で渡す。作るときに、許す repo に試験用 repo を入れる。`text` を試すときだけ「文を受ける」を選ぶ
- 本番だけ: `/api/runs` の Access アプリに入れたサービストークンを `{"client_id","client_secret"}` のファイルにし、`RUNS_ACCESS_FILE` で渡す
- 試験用の private repo に issue を作る。`gh issue create -R <owner/repo> --title … --body …`

## 手順

```sh
export RUNS_TOKEN_FILE=… RUNS_ACCESS_FILE=…      # 手元は RUNS_URL=http://localhost:5291 も
scripts/cloud.sh status | jq .phase             # stopped から始める
id=$(scripts/runs.sh post <owner/repo> <issue> key-1 | jq -r .run.id)
scripts/runs.sh wait "$id" | jq '.run|{state,prUrl,error,threadUrl}'
gh pr view <番号> -R <owner/repo> --json headRefName,body,files    # ブランチが run の branch、本文の1行目が Closes #N、差分が issue のとおり
```

| 確かめること | 命令 | 終わったと言える状態 |
| --- | --- | --- |
| 止まった状態から PR まで | 上の手順 | `state` が done、`prUrl` の PR の head が run の `branch` |
| model を省く | 画面の「既定のモデル」で `claude-haiku-5-5` を選び、`RUNS_MODEL= scripts/runs.sh post …` | `state` が done、run の `model` が選んだ値。`#model-section` の `data-model` も同じ値 |
| 同時の2件が混ざらない | 2件を続けて `post` し、両方 `wait` | PR が2つ、ブランチと差分がそれぞれの issue のものだけ |
| 専用のコンテナ | 2件を続けて `post` し、1件目が `done` になったら `raw POST /api/runs '{"repo":"<owner/repo>","pr":<番号>,"text":"…"}'` で続きを頼む | 2件とも、`/action` の記録の `run-started` の `container` が `run-…`（API の返答に `container` は無い）。既定の2台なら2件目は `queued` で待ち、1件目のコンテナが止まると人の操作なしで始まる。続きの記録の `container` と、返答の `threadId` は1件目と同じ。`scripts/cloud.sh status \| jq '{phase,runContainers}'` の `phase` は `stopped` のまま。`threadUrl` は `null`。全部終わった後、`scripts/cf-instance.sh` の行が全部 `failed` か `stopped` になる |
| 断り方 | `raw POST /api/runs '<本文>'`、トークンを外す（`RUNS_TOKEN_FILE` に違う値） | 401、403（消したトークン、範囲の外の repo、文を受けないトークンの `text`）、404（無い issue）、409（閉じた issue、動いている同じ issue）、422（PR の番号、トークンの無い owner）、同じ Idempotency-Key は 200 で同じ id |
| 聞かれて止まる | `AskUserQuestion` で聞くよう頼む issue で `post` し、`wait` する。終わったら `raw POST /api/runs/<id>/messages '{"text":"<答え>"}'`、もう一度 `get` | 1回目の `get` は `error.kind` が needs-input で、`error.questions` に2回目の質問と選択肢がある。issue のコメントと `scripts/cloud.sh history` には質問の文が無い。続きの run が `running` になった後の `get` では、前の run の `error.questions` が消えている |
| 利用上限の429 | 手元で、利用上限の失敗（429 と `anthropic-ratelimit-unified-*` のヘッダ）を返す偽の上流に向けて run を1件失敗させ、`curl -i` で `POST /api/runs` を送る | 429 で `code` が `claude_limit_hold`、`Retry-After` が1以上の整数。失敗した run の `error.resetAt` は文のリセットの時刻で、`Retry-After` は長くて21600（6時間）。画面で Claude の値を保存し直すと 202 に戻る。月の上限と順番待ちの429には `Retry-After` が無い |
| トークンの範囲 | 手元で `RUNS_URL=http://localhost:5291 scripts/token-scope-check.sh` | 全行 OK で終了コード0。範囲の外の repo（`repo`、`url`、PR）と、文を受けないトークンの `text` と `messages` が 403。範囲の中は 403 以外 |
| 途中で止める | 長いコマンドを頼む issue で `post` し、`running` になってから `cancel` | `cancelled`。コンテナの中にそのスレッドの claude と子のコマンドが残らない |
| Access | サービストークンで `/action`、`/action/api/status`、`/`、`/api/projects` を叩く | 全部 403。`/api/runs` だけ通る |

## 片付け

- 試験の run が動いていれば `cancel`
- 画面の「API トークン」で試験のトークンを消し、`raw GET /api/runs` が 403 になることを見る
- 試験のトークンのファイルを消す。試験用 repo の PR と issue は閉じる
