# 機能の地図

| 機能 | ファイル | 終わったと言える状態 |
| --- | --- | --- |
| ログインと拒否 | [access.md](access.md) | 未ログインは全部 302、本人は画面が開く |
| Claude の認証 | [claude-auth.md](claude-auth.md) | `status.key` に種類と時刻だけが入り、値はどこにも出ない |
| 認証の値をコンテナに入れない | [secret-isolation.md](secret-isolation.md) | `scripts/secret-reach-check.sh` が PASS。目印のまま `gh api user` が通る |
| GitHub と PR | [github.md](github.md) | 試験用 repo に PR ができ、コミットの名義が noreply。消した後は push が通らない |
| 起動と停止と復元 | [lifecycle.md](lifecycle.md) | 起こし直した後も、スレッドとファイルが戻る |
| status の記録と Workers Logs | [logs.md](logs.md) | `scripts/logs-check.sh` の `missing` が空で、終了コードが0 |
| スレッドとターン | [turn.md](turn.md) | 差分にファイルの変更が出る |
| 無人での完走と自動停止 | [idle-stop.md](idle-stop.md) | 閉じている間にターンが終わり、15分後に `running` が 0 |
| issue の番号から PR を出す API | [runs-api.md](runs-api.md) | 止まった状態から POST して、Closes #N の PR が run のブランチにできる |
| 決まった命令の run | [task-runs.md](task-runs.md) | `scripts/task-run-local.sh` が `PASS`。終了コード0の task が done、0以外が failed（exit）。`output` の値が `[redacted]` |
| MCP から run を使う | [mcp.md](mcp.md) | `discover` と `call list_runs` が終了コード0。値なしは 401 |
| 外部の MCP の中継 | [mcp-gateway.md](mcp-gateway.md) | `scripts/mcp-gateway-check.sh` が PASS。claude が許した道具を呼べ、許していない道具は断られ、上流のトークンがコンテナに無い。本番は同じファイルの「本番」の表 |
| OAuth でログインする外部の MCP | [mcp-oauth.md](mcp-oauth.md) | `scripts/mcp-oauth-check.sh` が PASS。画面の「つなぐ」からコンテナの中の道具の呼び出しまで通り、トークンがコンテナに無い |
| 履歴と PR への続き | [history.md](history.md) | 止めた後に一覧から開いて頼むと、同じ PR にコミットが増える |
| 1本の会話に見せる画面 | [joined-chat.md](joined-chat.md) | `scripts/chat-check.sh` が「全部通った」。本物のターンで、地の文が出て、「戻す」で元の会話に戻る |
| repo ごとの環境変数 | [repo-env.md](repo-env.md) | `scripts/repo-env-check.sh` が全部 ok。needs-env で終えた run が、画面で値を保存した後に同じスレッドで続いて PR を出す |
| No project から repo を選んで始める、戻す | [project-link.md](project-link.md) | `scripts/project-link-check.sh` が PASS。1文で別の repo の会話が始まり、戻すと対象が止まって元の会話だけが残る |
| 設定のチャット | [settings-chat.md](settings-chat.md) | `scripts/settings-chat-check.sh` が PASS。設定の台からは設定を読め、`main` のコンテナと外からは断られる |
| 導入と消し方 | [install.md](install.md) | 導入前と消した後の一覧に、試験の名前も自分のイメージも残らない |

機能を足したり、ボタンの名前を変えたりしたら、ここと各ファイルを直す（`/pstack:maintain-verification-skill`）。
