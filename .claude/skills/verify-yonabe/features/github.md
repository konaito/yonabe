# GitHub のトークンと PR

## Sub-features
- owner ごとのトークンの保存、削除、既定の選び直し
- private の repo を選んで専用の台で clone し、新しい会話の下書きを開く。`main` は起こさない（#97、docs/08 の「画面から開く」）
- push と PR。T3 Code の PR ボタンと、Claude Code の gh の2つの道がある
- コミットの名前とメールは、トークンの持ち主の noreply

## How to get to it (user POV)
`/yonabe` の「GitHub」でトークンを入れ、「repo を開く」で選んで「開く」を押す。

## Driving it with scripts/cloud.sh
試験用の private の repo を1つ用意し、`AC_TEST_REPO`（owner/repo）に入れる。ほかの repo に push しない。

1. `gh auth token | scripts/cloud.sh github`。owner が null の行が1つ出る
2. `scripts/cloud.sh repo $AC_TEST_REPO`。`status.repo.state` が `ready` で、`.repo.environment` が t3 の画面の Cookie `yonabe-env` と同じになる。`main` は動かしていなければ `stopped` のまま。会話を始める前にもう一度呼ぶと同じ台に戻り、`runContainers` は増えない
3. PR ボタン: `turn` でファイルを変え、「Commit & push」「Check out feature branch & continue」「Create PR」の順に押す
4. gh: `AC_PROJECT=$AC_TEST_REPO scripts/cloud.sh new`、`turn 'Create a branch …, commit, push, and open a pull request with gh pr create. Reply with only the PR URL.'`
5. `gh api repos/$AC_TEST_REPO/pulls/<番号>/commits --jq '.[].commit.author'` が noreply
6. `stop` の後、`scripts/cloud.sh open-session <threadId>` で同じ台を開き直し、もう一度 push を頼む。`start` で起きるのは `main` で、この会話は無い
7. `scripts/cloud.sh github-delete '*'` の後、push を頼むと「no GitHub token for …」で失敗する

振り分けの決まりだけなら `scripts/github-routing.sh <イメージ>` で、GitHub に触らずに確かめられる。CI でも走る。

## Gotchas
- 「Create PR」は、画面を読み込んでから数秒遅れて出る
- PR ボタンの失敗は、右下の通知に数秒だけ出る。`/tmp/agent-cloud/t3.log` の `PR lookup failed` にも残る
- t3 は既定のトークンを最長5分使い回す。既定を替えた直後の PR ボタンの結果で判断しない
- 一覧の候補は、保存してから数秒遅れて入る
