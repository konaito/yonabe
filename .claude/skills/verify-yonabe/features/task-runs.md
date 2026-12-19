# 決まった命令の run

台本は `scripts/runs.sh task`。ブラウザは使わない。仕組みは `docs/04-runs-api.md` の「決まった命令の run」にある。

## Sub-features
- `POST /api/runs` に `{repo, task}` を送ると、repo の既定のブランチの先頭の commit の `.yonabe/tasks.json` を読み、その task の命令をコンテナで1回走らせる。202 の run は `kind` が `task` で、`commit` に読んだ commit が入る
- 終了コード0で `done`、0以外で `failed`（`error.kind` が `exit`、`exitCode` に値）。t3 のスレッドを作らず、PR を探さず、issue に書かない
- `GET /api/runs/:id` だけが `output`（出力の末尾16KiB）を返す。`env` で渡した repo の環境変数の値は `[redacted]` に替わる
- `timeoutMinutes` を過ぎると、命令の組を止めて `failed`（`timeout`）にする
- `env` の名前が repo の環境変数に無いと、命令を走らせずに `failed`（`needs-env`）にする。値を保存しても続きの run は並ばない
- ファイルが無い、決まりに合わない、名前が無いときは 400（`task_invalid`、`task_not_found`）。同じ repo の同じ task が動いている間は 409

## How to get to it (user POV)
画面は無い。API だけで使う。repo の環境変数は `/yonabe` の「repo の環境変数」（`#env-section`）で保存する。

## Driving it
試験用の private repo の既定のブランチに、次の `.yonabe/tasks.json` を置く（PR を出してマージする）。どれも repo を変えず、外へ送らない。

```json
{
  "tasks": {
    "ok": { "command": ["python3", "-c", "print('ok from a task')"], "timeoutMinutes": 5 },
    "fail": { "command": ["sh", "-c", "echo 'failing on purpose'; exit 3"], "timeoutMinutes": 5 },
    "secret": { "command": ["sh", "-c", "echo \"value=$TASK_SECRET\"; echo done"], "timeoutMinutes": 5, "env": ["TASK_SECRET"] },
    "uv": { "command": ["uv", "run", "--no-project", "python", "-c", "import sys; print(sys.version)"], "timeoutMinutes": 5 },
    "slow": { "command": ["sleep", "600"], "timeoutMinutes": 1 }
  }
}
```

手元の vite と Docker で流す。Claude の鍵は要らない（`claude` が `true` の task を流さない限り、Anthropic に課金されない）。GitHub のトークンと API トークンは `features/runs-api.md` の「前に要るもの」と同じに用意する。

```sh
export RUNS_URL=http://localhost:5291 RUNS_TOKEN_FILE=… RUNS_SOURCE=verify
R=<owner/repo>
id=$(scripts/runs.sh task "$R" ok | jq -r .run.id)
scripts/runs.sh wait "$id" 300 | jq '.run|{state,exitCode,commit,error,output}'
```

| 確かめること | 命令 | 終わったと言える状態 |
| --- | --- | --- |
| 終了コード0 | `task "$R" ok` の後 `wait` | `state` が done、`exitCode` が0、`error` が null、`output.tail` に `ok from a task`。`commit` が受けたときの `gh api repos/$R/branches/main --jq .commit.sha` |
| 0以外 | `task "$R" fail` | `state` が failed、`exitCode` が3、`error.kind` が exit、`error.code` が `task_exit` |
| 値を伏せる | `printf %s "$V" \| scripts/cloud.sh env-set "$R" TASK_SECRET` の後 `task "$R" secret` | `output.tail` が `value=[redacted]`。`scripts/runs.sh get` と `list` の出力のどこにも `$V` が無い |
| 足りない環境変数 | `TASK_SECRET` を消してから `task "$R" secret` | `failed`、`error.kind` が needs-env、`envNeeded` に `TASK_SECRET`。`scripts/cloud.sh env` の `need` に名前が出る。保存しても `list` に新しい run が増えない |
| uv が Python を取りに行かない | `task "$R" uv` | `done` で、`output.tail` がイメージの python3 の版（3.13） |
| 時間切れ | `task "$R" slow` | 約1分で `failed`、`error.kind` が timeout。コンテナの中に `sleep 600` が残らない |
| 断り方 | `raw POST /api/runs '{"repo":"'$R'","task":"nightly"}'` など | 無い名前は 400 `task_not_found`、`task` と `issue` を一緒に送ると 400 `unknown_field`、動いている同じ task は 409 `run_exists` |

コンテナの中の台本だけを見るときは、`scripts/task-run-check.sh <イメージ>`（Docker だけ。GitHub に出ない）。

## Gotchas
- 読むのは受けたときの既定のブランチの先頭である。tasks.json を直した PR をマージする前に送ると、前の版の命令が走る
- `timeoutMinutes` は1件の上限（既定30分、`limits.runMs`）以下でないと、ファイルの全部の task が 400 `task_invalid` になる
- 4文字より短い値は伏せない。値を符号化して出した文字（base64 など）も伏せられない
- 命令の中の `claude -p` が利用上限に当たっても、Yonabe の利用上限の待ちにはならない。命令の終了コードで終わる
