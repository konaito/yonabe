# 1本の会話に見せる画面

No project の会話から対象の repo の会話が始まったときに、t3 の画面で1本につなげて見せる。画面は `client/chat.js`、差し込みは `lib/chat-script.ts`。会話を始める側と戻す側は [project-link.md](project-link.md)、仕組みは docs/08-project-link.md にある。

`client/chat.js` を変えたときと、t3 の版を上げたときに流す。t3 の DOM の形に頼っているので、版を上げると見え方が変わりうる。

## 前に要るもの

- 手元で立てて、t3 の画面が開くこと（SKILL.md の Launch）。`AC_URL`、`AC_SESSION`、`AC_PROFILE` を渡す
- 本物のターンで通すときは、Claude の鍵と GitHub のトークン（`github.md`）

## 差し替えた口で通す

口の応答をブラウザの中で差し替えるので、GitHub も本物のつながりも要らない。会話は本物を2つ使う。

```sh
C=$(docker ps --format '{{.Names}}' | grep "$(jq -r .name action.config.json)" | grep -v proxy)
scripts/cloud.sh project && scripts/cloud.sh new && scripts/cloud.sh turn 'Say hi.'      # demo を用意する
printf '[Project changed to octo/app](/action/links/l_check)\n\nWrite 20 short numbered paragraphs about unit tests. Do not use tools.' |
  docker exec -i -u node "$C" sh -c 'cd ~/work/demo && t3 thread start ~/work/demo - --title check --provider claudeAgent --model claude-haiku-5-5 --json' | tail -1 | jq -r .threadId
# 元の会話は、/action の「開く」で着く No project の下書きで1往復したもの。道は開いたときの /<環境>/<会話>
scripts/chat-check.sh /<環境>/<元の会話> /<環境>/<対象の会話> <画像の置き場>
```

終わったと言える状態は、終了コード0と「全部通った」。画像は1280と390、明るい配色と暗い配色で出るので、つなぎ目の上と下で文字と余白が変わらないことを目で見る。

## 本物のターンで通す

1. `/action` の「開く」を押す。`nav ol .lucide-message-square-dashed` があり、入力欄にフォーカスがある
2. `scripts/cloud.sh send '<試験用の repo の名前> の README に何が書いてあるか教えて'`
3. `[data-action-part=starting]` が出て、その後ページを読み込み直して対象の会話の道に移り、`[data-action-part=changed]` が出る。送る前に `window` に置いた印が消えていれば、読み込み直している。送る前に入力欄に書いた文は、移った先の入力欄に付いてくる（#63）
4. `[data-action-part=back]` を押すと `.action-dialog` が開く。`[data-action-part=cancel]` で閉じて、何も変わらない
5. 入力欄に文を書いてから、もう一度 `[data-action-part=back]`、`[data-action-part=confirm]`。元の会話が開き、書いた文とフォーカスが入力欄にある。`GET /action/api/links` の `hidden` からその会話が消える
6. 同じ会話で別の repo を頼む。そちらの地の文が出る
7. スクリプトが無いときの戻り方。対象の会話を開き、`agent-browser network requests --type document --json` で最後の要求の `requestId` を見て、`agent-browser network request <requestId> --json` の `responseBody` を取る。`/action/chat.js` の `<script>` だけを抜き、`/action` の画面で `history.replaceState` を対象の会話の道にしてから、`document.write` で書き込む（`scripts/chat-check.sh` の「壊れたとき」と同じ）。最初の発言の `button[aria-expanded=false]` を押して開き、`a[href*="/action/links/"]` を押す。新しいタブの確認画面で `form button[type=submit]` を押すと、元の会話が出る
8. `scripts/cloud.sh repo <既にある repo>`。No project を使った後でも、その repo の下書きに着く

対象の会話は `chat-…` の台で起きる。手順は project-link.md の「専用の台」にある。

## 移るまでの時間を測る

`/#no-project` を開いてから `scripts/cloud.sh switch '<文>'` を流す。1行の JSON に、送ってから対象の画面に `[data-action-part=changed]` が出るまでの秒数（`sendToVisible`）と、つなぎが `ready` になってから出るまでの秒数（`readyToVisible`）が出る。見るのは0.25秒ごとで、`readyToVisible` には画面が2秒ごとに問い合わせる分の待ちも入る。前と後を比べるときは、同じコンテナで `client/chat.js` だけを入れ替え、交互に5回ずつ流す。

## Gotchas

- 手元の vite では、中継が「Container port connection closed unexpectedly.」で失敗し、画面が「コンテナに届きませんでした」になることがある（#2）。差し込みを外しても出る。`/action` の「開く」で着く `/#no-project` でも出る。エラーの画面は、`document.contentType` が `text/plain` で、`performance.getEntriesByType('navigation')[0].responseStatus` が 502 になる
- エラーの画面が出たら、`agent-browser reload` で読み込み直す。hash だけが違う URL を `open` しても、ページは取り直されず、エラーの画面が残る（#73、#9）。取り直したかは、前に `window` に置いた印が消えたことで見る。回数を数えるときに `open` で開き直すと、同じ失敗を何度も数える
- `agent-browser` の `fill` の直後の Enter が効かず、文が入力欄に残ることがある。送れたかを見てから待つ
- `client/chat.js` は長くキャッシュされる。`agent-browser network route "**/action/chat.js*" --abort` で塞いでも動き、「スクリプトが無い状態」にはならない（agent-browser 0.45.0 で1回）
- 画面の中の `fetch` で会話の道を取ると、404（`no_route`）が返る。Worker は、画面の移動にだけ t3 の HTML を返し、そこには必ずスクリプトを差し込む（`lib/relay.ts`）。差し込みの無い HTML は、上の手順7のように、開いたときの答えから作る
- 対象の会話を開いたまま元の会話の道を開くと、つながりが ready の間は対象へ移る。正しい動き
- 鍵を入れていない手元では、`scripts/cloud.sh send` が「Haiku 5.5 が無い」で止まった（1回。原因は見ていない）。差し替えた口で通すだけなら、入力欄に文を入れて Enter を押すと、元の会話ができる。demo の用意は `scripts/cloud.sh project` だけで足りた
- 左の一覧から隠した会話は、検索（`Search threads`）とコマンドパレットには出る。行に会話の id が無いので隠していない（docs/08 の「限界と未確認」、#83）
