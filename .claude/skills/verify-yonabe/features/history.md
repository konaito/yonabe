# 履歴と PR への続き

台本は `scripts/cloud.sh history`、`scripts/cloud.sh open-session`、`scripts/runs.sh`。仕組みは `docs/05-history.md` にある。

## 前に要るもの

- `runs-api.md` の前に要るもの（試験の鍵、GitHub のトークン、API トークンのファイル）
- 試験用の private repo に、API の run で出した開いた PR が1つある（`runs-api.md` の手順）。その run の id と PR の番号を控える

## 手順

```sh
scripts/cloud.sh stop                                         # 止めた状態から始める
scripts/cloud.sh history | jq '.sessions[]|{threadId,title,pr,status}'   # 止まっていても開く。run のスレッドが PR つきで出る
scripts/cloud.sh open-session <threadId>                      # 起こして t3 のそのスレッドに移る。main 以外の台の行は、止まった台の画面（data-unit-phase）が消えるまで待つ
scripts/cloud.sh turn 'ファイルの2行目に world を足して push して。最初の issue の番号も答えて'
gh pr view <番号> -R <owner/repo> --json commits               # コミットが1つ増える
```

| 確かめること | 命令 | 終わったと言える状態 |
| --- | --- | --- |
| 止まっていても一覧が開く | `cloud.sh stop` の後に `cloud.sh history` | `phase` が stopped のまま、run のスレッドが出る |
| 止まっている会話を起こさずに読む | 会話を1つ作って `cloud.sh stop`。`/yonabe` の履歴の行の「起こさずに読む」（`#history-list li a.read`）を押す | `/guest` に移り、`#yonabe-read` の `data-phase` が stopped。会話と、開いた行の diff と出力が読める。`cloud.sh phase` は stopped のまま |
| 読んでから続ける | 上の画面の「起こして続ける」（`#yonabe-read button`） | 同じ会話の普通の画面へ移り、送った文に返事が来る |
| 画面から開いて続ける | 上の手順 | 同じ PR にコミットが増え、返事に最初の issue の番号が出る |
| run に続きを頼む | `runs.sh raw POST /api/runs/<id>/messages '{"text":"…"}'`、`runs.sh wait` | 新しい run が `kind: follow-up` で done、同じ PR にコミットが増える |
| PR の番号だけで指摘を直す | PR の行にレビューのコメントを付け、`raw POST /api/runs '{"repo":"…","pr":<番号>}'` | done、指摘のとおりの差分 |
| 落ちた CI を直す | PR のブランチに落ちる workflow を足し、`pr` だけで頼む | done、CI が pass |
| 閉じた PR の続き | PR を閉じて `messages` | 新しいブランチと新しい PR。次の `messages` はその PR に足される |
| 順番 | `messages` を続けて2回 | 1件目が done になってから2件目が starting |
| `new` | セッションの無い PR に `{"pr":<番号>,"new":true,"model":"claude-haiku-5-5","text":"…"}` | `kind: pr`、同じ PR にコミット |
| 断り方 | セッションの無い PR、無い PR、直すことの無い PR に `text` なし、`issue` に PR の番号、無い run、空の text | 404、404、409、422、404、400 |
| 画面から始めたセッション | `cloud.sh new` などで t3 から PR を出させ、1分待って `cloud.sh history` | `source: "ui"` で出る。止めた後に `open-session` で続けられる |
| 14日の片付けの数え方 | `scripts/settled-check.sh <イメージ>`（手元の Docker、偽のモデル。画面は使わない） | 5行とも `ok` で、終了コードが 0 |
| worktree の片付け | PR を閉じ、5分待つ | 控えの `worktreeRemoved` が true、コンテナの `~/.t3/worktrees/` から消え、ローカルのブランチは残る |
| 幅390px | `agent-browser set viewport 390 844` で `/yonabe` を撮る | `document.documentElement.scrollWidth` が 390。撮った画面を目で見る |

## 片付け

- `runs-api.md` の片付け
- 試験用 repo の PR を閉じ、足した workflow のブランチを消す
