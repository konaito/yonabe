# OAuth でログインする外部の MCP

## Sub-features
- 画面の「Notion をつなぐ」か、トークンを空にした「つなぐ」で、サービスの同意の画面に移り、許可すると `/action` に戻る
- 登録を受けないサービスでは、「つなぐ」を押すと、ID と secret の欄（`#mcp-client`）と戻り先の URL が出る。「Gmail をつなぐ」は、Google での作り方の手順と一緒に、初めから欄を出す
- Gmail をつないだ後も、ボタンは「別の Gmail のアカウントをつなぐ」として残る。名前の欄は `gmail-` で始まり、続きを打つまで送れない。いまある名前でも送れない
- 2つ目からは、前に貼ったクライアントを使うのが初めの選択（`#mcp-client-from`）で、ID と secret の欄は隠れる。「別のクライアントを貼る」を選ぶと出る
- 貼った client は、つなぎ直すときにそのまま使う
- access token は、呼び出しのときに Worker が更新する。同時に呼ばれても更新は1回
- ログインが切れると、行が赤い文と「つなぎ直す」に変わる。つなぎ直すと道具の許可を引き継ぐ
- 「削除」で、サービスの側のログインも取り消す
- トークン、client secret（貼ったものを含む）、code は、コンテナ、API、ページ、ログに出ない

## How to get to it (user POV)
`/action` の「MCP のサーバ」。Notion はボタン1つ。Gmail はボタンを押し、Google で作った client の ID と secret を貼って「つなぐ」。2つ目からは、名前を打って「つなぐ」を押すだけでよい。ほかは名前と URL を入れ、トークンを空のまま「つなぐ」。登録を受けないサービスなら、そのあと ID と secret の欄が出る。

## Driving it

### 手元
```sh
scripts/mcp-oauth-check.sh <画像の置き場>
```

`.env` と Docker があればよい。Claude の鍵と、動いている vite は要らない。vite、偽のサービス（`scripts/fake-oauth.ts`）を2つ、ブラウザ、コンテナを自分で起こし、終わると止める。偽のサービスの1つは Notion の形、もう1つは ID と secret を貼る Google の形である。途中で更新を空ける1分を2回待つ。

画面は `#mcp-list li` の `data-server`、`data-auth`（`oauth` か `token`）、`data-sign-in`（`ok` か `reconnect`）、`data-allowed`、`data-total` で見る。つなげなかったときの画面は `main[data-code]`。ID と secret の欄は `#mcp-client` で、`hidden`、`data-server`、`data-guide`（Google の手順を出すときは `google`）、戻り先の URL は `#mcp-redirect` の文で見る。名前の欄は `#mcp-client-name` で、送れる名前かは `checkValidity()` で見る。クライアントを写すか貼るかは、`#mcp-client` の `data-client`（`same` か `new`）で見る。つなぎ直しと下の欄から開いたときは、`#mcp-client-name-field` が `hidden` になる。

偽のサービスだけを起こして手で触るときは `bun scripts/fake-oauth.ts <port> <証明書> <鍵> [google]`。`POST /control` に `{"expireAccess":true}`、`{"endGrants":true}`、`{"life":60}`、`{"failRevoke":true}` を送ると、期限切れ、ログイン切れ、短い期限、取り消しの失敗を作れる。`google` で起こしたものには、`{"makeClient":{"redirect":"<戻り先の URL>"}}` で貼る client を作る。応答の `id` と `secret` を画面に貼る。

### 本番
本物のサービスへのログインは、持ち主が自分で行う。エージェントは代わりにログインしない。Google のクライアントも、持ち主が自分の Google のアカウントで作る。つないだ後は、`features/mcp-gateway.md` の「本番」の `tools` と `scan` と同じ見方をする。Gmail では、`search_threads` などの読むだけの7個が許され、`create_draft` などの書く道具が断られることを見る。

## Gotchas
- 本番のコードは公開された https の URL だけを受ける。手元の偽物は `https://mcp.127.0.0.1.nip.io:<port>`（名前は 127.0.0.1 を指す）に置き、vite に `NODE_EXTRA_CA_CERTS` で証明書を信じさせる。名前を引けないネットワークでは動かない
- workerd は、認証局とサーバを1枚で兼ねた証明書を `EkuError` で断る。認証局とサーバの証明書を分ける
- 更新したばかりのトークンが断られたときは、1分は更新しない。ログイン切れを見るときは、その1分を待つ
- 偽のサービスを起こし直すと、前に登録したクライアントを忘れている。前の登録が残ったまま「つなぎ直す」を押すと `unknown client` になる。消してからつなぐ
- 台本は `gmail` と `gmail-work` の名前を偽物に使い、終わると消す。手元にその名前の登録があると、始めずに終了コード 2 で止まる
- 「Gmail をつなぐ」で欄を出すのはよいが、ID と secret を入れて「つなぐ」を押すと本物の Google に移る。手元の確かめでは、ページの中で `fetch` を差し替えてから押す（台本の最後の節）
- action が同意の URL に `access_type=offline` と `prompt=consent select_account` を付けるのは、発行者が `https://accounts.google.com` のときだけである。手元の Google の形の偽物では付かないので、偽物もこの2つを求めない。付くことは `test/mcp-sign-in.test.ts` で見る
