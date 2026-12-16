# No project の会話から repo を選んで始める側と、戻す側

画面の見え方は joined-chat.md にある。ここは、候補を選ぶ、対象の会話を起こす、戻す、の中の動き。仕組みは docs/08-project-link.md。

## Sub-features
- No project の会話に書くと、Claude が repo を選び、その repo の worktree で会話が始まる。clone していない repo でも始まる
- 変更の前に書いたことを、対象の会話の Claude が答えられる
- 戻すと、対象の会話が止まってアーカイブされ、元の会話がそのまま残る。ターンの途中でも、2回続けて呼んでも同じ
- repo に関係ない質問、プロジェクトのある会話、API の run では始めない

## How to get to it (user POV)
t3 の画面の新しい会話で No project を選び、「<repo の名前> の README を1行で教えて」と送る。

## Driving it
- 部品と t3 の文書に無い口。鍵は要らず、課金されない。約2分。t3 の版を上げるときは必ず流す

  ```sh
  scripts/project-link-check.sh
  ```

- 本物のターン。Claude の鍵と GitHub のトークンを入れた手元で、ブラウザから1文送り、URL の最後の id を `S` に入れて、画面の代わりに2秒ごとに読む。頼みは、読まれたときに拾われる

  ```sh
  B=http://localhost:5291
  while sleep 2; do curl -s "$B/yonabe/api/links?thread=$S" | jq -c '.link | {id, state, repo, target}'; done   # starting の後に ready
  curl -s -X POST -H "origin: $B" -H 'content-type: application/json' -d '{"id":"<つなぎの id>"}' "$B/yonabe/api/links/revert"
  ```

- 所要は、`/yonabe` の記録の `link-ready` に出る。`openMs` は repo を開く、`startMs` は `t3 thread start` の時間
- 戻した後に見るもの。つなぎの `state` が `reverted`、`GET /yonabe/api/links` の `hidden` から元の会話が消える、`GET /yonabe/api/history` に元の会話だけが出る。止めたことは、コンテナの中に `T3CODE_THREAD_ID` がその id の claude が無いことで見る
- 保存の前に落ちたとき。元の会話を一度止めて起こし直し、退避に入れてから頼む。`ready` になったら、対象のターンが終わる前に自分のコンテナを `docker kill` し、`phase` が `stopped` になってから起こす。起動の直後に、`hidden` に元の会話が無く、`.link.error.code` が `link_target_lost` で、元の会話の道を開いても下書きへ飛ばされない。`/yonabe` の記録に `link-target-lost` が出る

## Gotchas
- 一度 repo を開くと、t3 の新しい会話の既定がその repo になる。「or start without a project」を押してから送る
- origin のヘッダが無い POST は 403
- 対象の会話の id は `mcp:…` で、画面の道では `mcp%3A…` になる
- `container/` の hook と `managed-settings.json` を変えたら、イメージから組み直す。`docker cp` で入れ替えるときは、root の持ち物にする
