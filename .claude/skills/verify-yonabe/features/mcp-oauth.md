# OAuth でログインする外部の MCP

## Sub-features
- 画面の「Notion をつなぐ」か、トークンを空にした「つなぐ」で、サービスの同意の画面に移り、許可すると `/yonabe` に戻る
- access token は、呼び出しのときに Worker が更新する。同時に呼ばれても更新は1回
- ログインが切れると、行が赤い文と「つなぎ直す」に変わる。つなぎ直すと道具の許可を引き継ぐ
- 「削除」で、サービスの側のログインも取り消す
- トークン、client secret、code は、コンテナ、API、ページ、ログに出ない

## How to get to it (user POV)
`/yonabe` の「MCP のサーバ」。Notion はボタン1つ。ほかは名前と URL を入れ、トークンを空のまま「つなぐ」。

## Driving it

### 手元
```sh
scripts/mcp-oauth-check.sh <画像の置き場>
```

`.env` と Docker があればよい。Claude の鍵と、動いている vite は要らない。vite、偽のサービス（`scripts/fake-oauth.ts`）、ブラウザ、コンテナを自分で起こし、終わると止める。途中で更新を空ける1分を待つ。

画面は `#mcp-list li` の `data-server`、`data-auth`（`oauth` か `token`）、`data-sign-in`（`ok` か `reconnect`）、`data-allowed`、`data-total` で見る。つなげなかったときの画面は `main[data-code]`。

偽のサービスだけを起こして手で触るときは `bun scripts/fake-oauth.ts <port> <証明書> <鍵>`。`POST /control` に `{"expireAccess":true}`、`{"endGrants":true}`、`{"life":60}`、`{"failRevoke":true}` を送ると、期限切れ、ログイン切れ、短い期限、取り消しの失敗を作れる。

### 本番
本物のサービスへのログインは、持ち主が自分で行う。エージェントは代わりにログインしない。つないだ後は、`features/mcp-gateway.md` の「本番」の `tools` と `scan` と同じ見方をする。

## Gotchas
- 本番のコードは公開された https の URL だけを受ける。手元の偽物は `https://mcp.127.0.0.1.nip.io:<port>`（名前は 127.0.0.1 を指す）に置き、vite に `NODE_EXTRA_CA_CERTS` で証明書を信じさせる。名前を引けないネットワークでは動かない
- workerd は、認証局とサーバを1枚で兼ねた証明書を `EkuError` で断る。認証局とサーバの証明書を分ける
- 更新したばかりのトークンが断られたときは、1分は更新しない。ログイン切れを見るときは、その1分を待つ
- 偽のサービスを起こし直すと、前に登録したクライアントを忘れている。前の登録が残ったまま「つなぎ直す」を押すと `unknown client` になる。消してからつなぐ
