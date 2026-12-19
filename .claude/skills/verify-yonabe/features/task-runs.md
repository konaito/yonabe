# 決まった命令の run

台本は `scripts/task-run-local.sh`（手元の通し）と `scripts/task-run-check.sh`（コンテナの台本だけ）。ブラウザは使わない。仕組みは `docs/04-runs-api.md` の「決まった命令の run」にある。

## Sub-features
- `POST /api/runs` に `{repo, task}` を送ると、repo の既定のブランチの先頭の commit の `.yonabe/tasks.json` を読み、その task の命令をコンテナで1回走らせる。202 の run は `kind` が `task` で、`commit` に読んだ commit が入る
- 終了コード0で `done`、0以外で `failed`（`error.kind` が `exit`、`exitCode` に値）。t3 のスレッドを作らず、PR を探さず、issue に書かない
- `GET /api/runs/:id` だけが `output`（出力の末尾16KiB）を返す。`env` で渡した repo の環境変数の値は `[redacted]` に替わる
- `timeoutMinutes` を過ぎると、命令の組を止めて `failed`（`timeout`）にする
- `env` の名前が repo の環境変数に無いと、命令を走らせずに `failed`（`needs-env`）にする。値を保存しても続きの run は並ばない
- ファイルが無い、決まりに合わない、名前が無いときは 400（`task_invalid`、`task_not_found`）。同じ repo の同じ task が動いている間は 409
- `claude` が `true` の task には Claude の目印と `NODE_EXTRA_CA_CERTS` を渡し、命令の中の `claude -p` が Worker の中継を通る

## How to get to it (user POV)
画面は無い。API だけで使う。repo の環境変数は `/yonabe` の「repo の環境変数」（`#env-section`）で保存する。

## Driving it
試験用の private repo の既定のブランチに、次の `.yonabe/tasks.json` を置く（PR を出してマージする）。どれも repo を変えない。外へ出るのは、deps が PyPI から依存を取る分と、claude が Anthropic に送る分だけである。

```json
{
  "tasks": {
    "ok": { "command": ["python3", "-c", "print('ok from a task')"], "timeoutMinutes": 5 },
    "fail": { "command": ["sh", "-c", "echo 'failing on purpose'; exit 3"], "timeoutMinutes": 5 },
    "secret": { "command": ["sh", "-c", "echo \"value=$TASK_SECRET\"; echo done"], "timeoutMinutes": 5, "env": ["TASK_SECRET"] },
    "uv": { "command": ["uv", "run", "--no-project", "python", "-c", "import sys; print(sys.version)"], "timeoutMinutes": 5 },
    "slow": { "command": ["sleep", "600"], "timeoutMinutes": 1 },
    "claude": { "command": ["claude", "-p", "Reply with the single word: ok", "--model", "claude-haiku-5-5", "--tools", "", "--max-turns", "1"], "timeoutMinutes": 5, "claude": true },
    "deps": { "command": ["sh", "run.sh"], "cwd": "pydeps", "timeoutMinutes": 10 }
  }
}
```

`pydeps/` には、`dependencies = ["httpx"]` だけの `pyproject.toml`、`uv lock` で作った `uv.lock`、`import httpx; print("httpx", httpx.__version__)` の `main.py` を置く。`run.sh` は `~/.cache/uv` の有無と、`uv run --frozen main.py` にかかったミリ秒を出す。

```sh
#!/bin/sh
set -e
if [ -d "$HOME/.cache/uv" ]; then echo "uv cache: present, $(du -sk "$HOME/.cache/uv" | cut -f1) KiB"; else echo "uv cache: absent"; fi
start=$(date +%s%N)
uv run --frozen main.py
end=$(date +%s%N)
echo "uv run took $(( (end - start) / 1000000 )) ms"
```

SKILL.md の「手元」で vite を起こしてから流す。GitHub のトークンは `gh auth token` の値を、API トークンと repo の環境変数は台本が作った値を入れ、終わりに（失敗しても）全部消してコンテナを止める。

```sh
AC_URL=http://localhost:5291 ART=<本体の checkout>/artifacts/verify/<日時> scripts/task-run-local.sh <owner/repo>
# claude の task も流すときだけ（Anthropic に課金される。Haiku の1ターン）
AC_ENV_FILE=<ANTHROPIC_API_KEY を書いたファイル> AC_URL=… scripts/task-run-local.sh <owner/repo>
```

`ok:` と `FAIL:` の行で判定し、最後に `PASS` と終了コード0が出れば通っている。手元の台1つの設定で、1回に約5〜7分かかった（2回測った）。`limits.containers` を2にすると、run の台は1台ずつ起こし、前の台が止まる（`apiIdleMinutes` の3分）まで次が始まらないので、run 1件に約5分かかる。見回りが1分ごとなので、run は短い命令でも1件に約65秒かかる。`AC_ENV_FILE` を渡す道（claude の task）は、台本ではまだ流していない。手で同じ手順を1回流し、done で `ok` が返った

| 確かめること | 終わったと言える状態 |
| --- | --- |
| 終了コード0 | ok が `done`、`exitCode` 0、`output.tail` が `ok from a task`。`commit` が受けたときの先頭 |
| 0以外 | fail が `failed`、`exitCode` 3、`error.kind` が exit、`error.code` が `task_exit` |
| 値を伏せる | secret の `output.tail` が `value=[redacted]`。`list`、`get`、結果の置き場、手元の保存（`.void`）のどこにも値が無い |
| uv が Python を取りに行かない | uv が `done` で、`output.tail` がイメージの python3 の版（3.13） |
| PyPI の依存 | deps が `done` で `httpx <版>` が出る。`uv cache` と `took` の行を見る |
| 断り方 | 無い名前は 400 `task_not_found`、`task` と `issue` を一緒に送ると 400 `unknown_field`、動いている同じ task は 409 `run_exists` |
| 時間切れ | slow が約1分で `failed`、`error.kind` が timeout |
| 中止 | 動いている slow を `cancel` すると `cancelled` で終わる |
| 足りない環境変数 | `failed`、`error.kind` が needs-env、`output` が null。`/yonabe/api/env` の `need` に名前が出る。保存し直しても `continued` が0で、run は増えない |
| Claude の目印 | claude が `done` で、`output.tail` が ok |

台本が見ないことは、手で見る。

- コンテナに本物の鍵が無い: claude を流した後、`docker ps` で自分の vite が起こしたコンテナを選び、鍵を標準入力で渡して数だけを数える。`<取り出す命令> | docker exec -i -u root <コンテナ> sh -c 'cat > /tmp/.k; grep -rlF -f /tmp/.k /home /tmp /etc /opt /root --exclude=.k | wc -l; cat /proc/[0-9]*/environ | tr "\0" "\n" | grep -cF -f /tmp/.k; rm -f /tmp/.k'` が `0` と `0`
- 時間切れの後に命令が残らない: 同じコンテナで `ps -eo args | grep -c "[s]leep 600"` が0、`ls /tmp/agent-cloud/tasks` が空
- 止めて起こした後のキャッシュ: `POST /yonabe/api/stop` で止めてから deps を流すと、`uv cache: absent` になる

コンテナの中の台本だけを見るときは、`scripts/task-run-check.sh <イメージ>`（Docker だけ。GitHub に出ない）。

## Gotchas
- 読むのは受けたときの既定のブランチの先頭である。tasks.json を直した PR をマージする前に送ると、前の版の命令が走る
- `timeoutMinutes` は1件の上限（既定30分、`limits.runMs`）以下でないと、ファイルの全部の task が 400 `task_invalid` になる
- 4文字より短い値は伏せない。値を符号化して出した文字（base64 など）も伏せられない
- 命令の中の `claude -p` が利用上限に当たっても、Yonabe の利用上限の待ちにはならない。命令の終了コードで終わる
- `~/.cache/uv` は退避に入らない（`container/state.mjs` の `PATHS`）。止めて起こすと、PyPI から取り直す。runs の台を2台以上にした導入では、run ごとに新しいコンテナで動く
- 中継が受けるのは GitHub と Anthropic と MCP の口のホストだけで、PyPI には直接出る。手元の Docker で出られることは見たが、本番の出口では確かめていない
- 台本は、手元の Yonabe に GitHub のトークンか Claude の鍵が入っていると、上書きせずに止まる。消してから流す
