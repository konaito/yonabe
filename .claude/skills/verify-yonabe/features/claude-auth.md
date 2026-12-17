# Claude の認証

## Sub-features
- API キーか setup-token を1つだけ保存、差し替え、削除。画面には種類と時刻だけが出る
- API キーは、保存の前に Anthropic の `GET /v1/models` が通ることを確かめる。setup-token は形だけを見る
- 変えたら動いているコンテナを止める（種類によって、目印を渡す環境変数の名前が変わるため）。値はコンテナに入らない（secret-isolation.md）

## How to get to it (user POV)
`/yonabe` の「Claude」の欄に入れて「保存」を押す。

## Driving it with scripts/cloud.sh
- `scripts/cloud.sh key`（API キー）か `scripts/cloud.sh claude < <値のファイル>` の出力が `{"kind":…,"savedAt":…}` だけになる
- `scripts/cloud.sh status | grep -cE 'sk-ant|gh[a-z]_|github_pat_'` が 0
- `scripts/cloud.sh key-delete` の後、`status` の `key` が null
- 偽の setup-token（`sk-ant-oat01-` と20文字以上の英数字）でも保存と起動ができ、ターンが認証のエラーで落ちる。Worker が値を付けて Anthropic に届いていることの確認に使える

## Gotchas
- コンテナが動いている間に変えると止まる。`status` の `reason` が `key-changed` になる
- 起動している途中に変えたときも止まる。`phase` はすぐ `stopping` になり、T3 Code を起こす前なら残りの起動をやめる
- T3 Code の「Authenticated」は、偽の setup-token でも出る。動くことはターンで確かめる
