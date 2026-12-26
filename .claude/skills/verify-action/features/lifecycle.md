# 起動と停止と復元

## Sub-features
- 「起動して開く」で退避を戻し、t3 の画面へ移る
- 「保存して止める」で退避を R2 に置き、コンテナを消す
- 今月の時間が上限なら起動を断る
- 起動の途中に止めると、起動をやめるか、起動を終えてすぐ止まる（#48、docs/10 の「止める指示」）

## How to get to it (user POV)
`/action` の一番上のボタン。止まっているときに t3 の URL を開いても、この画面に移る。

## Driving it with scripts/cloud.sh
1. `scripts/cloud.sh turn` でファイルを変え、スレッドの URL を控える（`agent-browser --session action-verify get url`）
2. `scripts/cf-instance.sh` で `started_at` を控えて `scripts/cloud.sh stop`。40秒ほど後に、同じ行が `failed` か `stopped` になる
3. `scripts/cloud.sh start`。控えた URL を開くと、前のターンが見える
4. 前のターンの内容を聞くターンを送り、答えと差分が続きになっている

起動の途中に止める動きは、画面のボタンが `running` の間しか出ないので、API で見る。手元では次のとおり

```sh
A=$AC_URL/action/api; curl -s -X POST "$A/start" -H "origin: $AC_URL"; sleep 3
curl -s -w ' %{http_code}\n' -X POST "$A/stop" -H "origin: $AC_URL"      # {"ok":true} 202。409 なら止める指示が忘れられている
while sleep 3; do curl -s "$A/status" | jq -c '{phase,reason,lastError}'; done   # stopping から stopped。reason は user、lastError は null。running にはならない
```

## Gotchas
- `start` は、t3 の画面が出るまで300秒を上限に待つ（`start <秒>` で変える）。FAIL は、起動の途中で止まったとき、30秒たっても起動が始まらないとき、上限を過ぎたときだけ出る。上限を過ぎた FAIL で「いまは starting」と出たら、まだ起動の途中なので、`wait running` で続きを待ってから判断する
- イメージを置き直した後の最初の起動は、9〜111秒かかった。2回目からは数秒
- 止めた直後は Cloudflare 側の `state` が `failed` と出る。`running` でないことだけを見る
