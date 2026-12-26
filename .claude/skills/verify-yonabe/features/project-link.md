# No project の会話から repo を選んで始める側と、戻す側

画面の見え方は joined-chat.md にある。ここは、候補を選ぶ、対象の会話を起こす、戻す、の中の動き。仕組みは docs/08-project-link.md。

## Sub-features
- No project の会話に書くと、Claude が repo を選び、その repo の worktree で会話が始まる。clone していない repo でも始まる
- 変更の前に書いたことを、対象の会話の Claude が答えられる
- 戻すと、対象の会話が止まってアーカイブされ、元の会話がそのまま残る。ターンの途中でも、2回続けて呼んでも同じ
- repo に関係ない質問、プロジェクトのある会話、API の run では始めない
- 名指しでない依頼では、find を流してから選ぶ。名前の一部だけで当たった repo は、start が README を見せて1回断る（docs/08 の「名指しでない repo を確かめずに選ばない」、#81）。記録は `/tmp/agent-cloud/project-turn/` にある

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
  while sleep 2; do curl -s "$B/action/api/links?thread=$S" | jq -c '.link | {id, state, repo, target}'; done   # starting の後に ready
  curl -s -X POST -H "origin: $B" -H 'content-type: application/json' -d '{"id":"<つなぎの id>"}' "$B/action/api/links/revert"
  ```

- 所要は、`/action` の記録の `link-ready` に出る。`infoMs` は repo を確かめる、`waitMs` は元の会話のターンを待つ、`ms` は頼みから `ready` までの時間
- 戻した後に見るもの。つなぎの `state` が `reverted`、`GET /action/api/links` の `hidden` から元の会話が消える、`GET /action/api/history` に元の会話だけが出る。止めたことは、コンテナの中に `T3CODE_THREAD_ID` がその id の claude が無いことで見る
- 保存の前に落ちたとき。#96 より前に `main` で起こした対象の会話だけに当たる。いまの版では起こせないので、`test/links.test.ts` の `lostTargets` で見る。前の版での手順は次のとおり。元の会話を一度止めて起こし直し、退避に入れてから頼む。`ready` になったら、対象のターンが終わる前に自分のコンテナを `docker kill` し、`phase` が `stopped` になってから起こす。起動の直後に、`hidden` に元の会話が無く、`.link.error.code` が `link_target_lost` で、元の会話の道を開いても下書きへ飛ばされない。`/action` の記録に `link-target-lost` が出る

## 専用の台（#63）
対象の会話はいつも専用の台で起きる。設定の無い手元（台数は既定の2）で、上の「本物のターン」を流す。

- 頼んだ直後に、台帳の記録に `link-starting` が `container: "chat-…"` 付きで出て、`scripts/cloud.sh status | jq .runContainers` が1になる
- `ready` になった `target.path` は、その台の environmentId を含む。対象の画面の「前のやり取り」は、`main` を止めた後も出る
- 戻すと、台が保存して止まり、`runContainers` が0に戻る。`main` を止めてから戻すと、`main` の会話の道に止まった台の画面（`data-unit-phase`）が出て、`main` が起きると読み込み直す
- 台が1台動いていて枠が無いときに頼むと、`.link.error.code` が `link_container_limit` になり、元の会話に上限、内訳、空け方の文が出る。`main` で clone しないことは `test/isolated/link-units-flow.ts` で見る
- `main` の t3 で Codex を有効にしてから止め（保存で台帳に写る）、次に始めた台の t3 の `~/.t3/userdata/settings.json` で `providerInstances.codex.enabled` が `true` になり、台の Settings の Providers でも有効になっている。run の台では有効にならない
- 台帳の `unitRepo:chat-…` がつなぎの repo になり、private の試験用の repo でも台で clone できる。範囲の外の書き込みは secret-isolation.md のとおり 403 になる
- 台の t3 で No project の会話を作って頼むと、つなぎを作らずに入口へ案内する（docs/08 の「台では始めない」、#71）。台の会話の道を開いたタブで `/#no-project` を開くと、Cookie の台の t3 の下書きになる。そこで `scripts/cloud.sh turn` で頼み、次を見る
  - 返事の `[data-message-role=assistant]` に `a[href="/action"]` と `pre`（頼んだ文）がある。`links?thread=<その会話>` は `link: null` のまま
  - 台のコンテナで、t3 の `/proc/<t3.pid>/environ` に `YONABE_ENTRANCE=0` があり、`/tmp/agent-cloud/project-start` にファイルが無い。`main` の t3 には `YONABE_ENTRANCE` が無い
  - リンクは新しいタブで `/action` を開く。「開く」（Cookie を消す）で入口の No project の下書きに着く
  - 台数2で台が動いたまま入口から頼むと、`link_container_limit` になる

## Gotchas
- `main` で一度プロジェクトの会話を開くと、t3 の新しい会話の既定がそのプロジェクトになる。「repo を開く」は専用の台で開くので、`main` の既定は変わらない（#97）。「or start without a project」を押してから送る
- `/action` の「開く」で下書きに着いても、パンくずの `nav ol .lucide-message-square-dashed` が出るまで送らない。入力欄はこの印より先に出ることがある。印の前に文を入れて送ると、前に開いた repo の会話になったことがある（#9 で1回）。docs/08 のとおり、書きかけの文があると画面のスクリプトは No project に選び直さない
- 候補の選び方を本物のターンで見るときは、Claude が非公開の repo を選んで clone することがある（#9 で5回。うち2回は頼んだものと違う repo だった）。選ばれたら `starting` のうちに `POST /action/api/links/revert` で戻す。依頼は読むだけにし、試験用の repo の外で書き込みが起きる依頼は送らない
- `starting` のうちに戻しても、clone は済んでいることがある。#81 では、戻した repo が次の `find` で `already in the container` と出た。clone した repo は、手元の退避にも残る
- つなぎは、元の会話のターンが終わった後に見えることがある（#81 で1回）。ターンの終わりで見張るのをやめると、`starting` のまま残る。終わった後も十数秒は `links?thread=` を読み、見えたら戻す
- origin のヘッダが無い POST は 403
- 対象の会話の id は `mcp:…` で、画面の道では `mcp%3A…` になる
- `container/` の hook と `managed-settings.json` を変えたら、イメージから組み直す。`docker cp` で入れ替えるときは、root の持ち物にする
