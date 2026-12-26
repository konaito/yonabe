# スレッドとターン

## Sub-features
- 新しいスレッド、続きのターン、worktree を分けた並列

## How to get to it (user POV)
t3 の画面で「New thread」を押し、文を入れて Enter。

## Driving it with scripts/cloud.sh
- 初めてのコンテナでは先に `scripts/cloud.sh project`
- `scripts/cloud.sh new && scripts/cloud.sh turn 'Replace the entire content of hello.txt with exactly one line: check-1. Reply with only: done'`
- 「Changes」のボタンを押して差分を撮る。`agent-browser --session action-verify find role button click --name "Changes"`
- 並列は `scripts/measure-prod.sh parallel 4`。`completed` が 4、`failed` が 0、`maxActive` が 2 以上

## Gotchas
- 送信の後に「Stop generation」が一度も出ないときは、モデルか鍵が使えていない。`scripts/cloud.sh shot` で画面を見る
- 既定のモデルは Opus。`send` は Haiku 5.5 に変えてから送る
- `send` と `turn` が「送られたか分からない」で止まったときは、送り直さない。二重に送ったかどうかを画面で見てから続ける
- `send` と `turn` が「入力欄に文が入らない」で止まったときは、送られていない。混んだ手元では、文を入れてから送信のボタンが押せるまで10秒を超えることがある（#9 で3回）。同じ画面でもう一度流す
