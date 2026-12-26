# MCP から run を使う

`/api/runs` と同じ run を、リモートの MCP サーバ（Streamable HTTP）の道具として `https://<host>/api/mcp` に出す。claude.ai のコネクタ、スマホのアプリ、Claude Code からつなぐ。curl の API（docs/04）は変わらない。確かめ方は「実際に試した」「文書かソースで読んだ」「未確認」に分けて書く。

## 道具

| 名前 | 働き | 引数 |
| --- | --- | --- |
| `create_run` | issue を直して PR を出す run を並べ、すぐ返る | `url`（issue の URL）か、`repo` と `issue`。`source`、`model` は任意 |
| `list_runs` | 新しい順の一覧 | `repo`、`state`、`source`、`limit`（1〜100、既定20） |
| `get_run` | 1件。状態、PR の URL、スレッドの URL、失敗の理由 | `id` |
| `cancel_run` | 途中で止める | `id` |
| `list_sessions` | 過去のセッション（t3 のスレッド、docs/05）の一覧。最後に動いた順 | `repo`、`state`（docs/05 の状態）、`q`（題、ブランチ、repo、`#12` の形の番号）、`limit`（1〜100、既定20） |
| `get_session` | セッション1件と、それを起こした run のモデルとターン数 | `threadId` |
| `get_status` | コンテナの状態と次に止まる時刻、今月の時間、動いている run と順番待ちの数、Claude の利用上限が解ける時刻、既定のモデル。run の専用のコンテナが動いていれば、その数（`runContainers`） | なし |

後の3つは読むだけで、コンテナを起こさない。返す項目は `lib/meta.ts` が許可した項目だけである。

- 会話の本文は返さない。`error` には、run が PR を出さずに終わったときの最後の返事の抜粋（伏せ字済み、800字まで）が入ることがある。`get_run` が前から返している値と同じである。needs-input で終わった run が聞いていたこと（`questions`、docs/04 の「聞かれたこと」）は、`get_run` と `list_runs` の `error` にだけ入り、この3つは返さない。`error` の文の言語は docs/04 と同じく `Accept-Language` で決まる
- 鍵、GitHub のトークンとアカウント名、API トークンの id、run に送った文（`text`）、コンテナの中のパス、DO のログは返さない
- モデルとターン数は run の記録にしか無い。画面から始めたセッションでは返さない。ターン数は、その run が送った数で、スレッド全体の数ではない
- 時刻は Unix のミリ秒である。`get_status` の止まる時刻は、手が止まってから、1回の上限、月の上限のうち早いものの目安である。ターンか run が動いている間は延び、run だけが起こしたコンテナは run が終わってから3分（画面の「コンテナの設定」で変えられる）で止まる

受け付ける条件と止める条件は docs/04 と同じである。断った理由は、HTTP の番号でなく道具の結果（`isError`）で返す。中身は docs/04 と同じ `error` と `code` である。

PR への続き（`pr`、`text`）は受けない。任意の文を full-access のスレッドへ送る口を増やすためである。

## 認証

`/api/mcp` だけを守る Access アプリを作り、その AUD を `access.mcpAud` に書く。書くまでは、`/api/mcp` は誰にでも 403 を返す。

| つなぐもの | 送るもの | 確かめる所 |
| --- | --- | --- |
| claude.ai、スマホ、OAuth で入る Claude Code | Access の Managed OAuth が出したトークン | Access が方針（本人のメール）と照らし、email の入った JWT を Worker に渡す。Worker は JWT の署名、発行元、aud、期限を見る |
| ヘッダを書く Claude Code | サービストークンの2つのヘッダと `Authorization: Bearer yon_…` | Access がサービストークンを見る。Worker は JWT と API トークンの両方を見る |

- OAuth の認可サーバは Cloudflare Access である。action はトークンを発行も保存もしない
- 本人の email が無い JWT（サービストークン）は、API トークンが無いか、消されていれば 401 にする
- `/api/mcp` は、このアプリの aud の JWT だけを受ける。このアプリの JWT は、ほかの道では 403 にする（`test/mcp.test.ts`）
- 本人のブラウザの Cookie でも Access は通る。別のサイトのページが送った要求は、Origin を見て 403 にする。Origin の無い要求は、MCP のクライアントなので通す
- `/api/mcp` の下の決めていない道は、t3 へ中継しない
- OAuth で作った run の `tokenId` は `oauth` になる
- ヘッダ方式の要求は、その API トークンの許す repo の中の run だけを作り、読み、止められる（docs/04）。一覧も範囲の中だけを返す。`list_sessions` と `get_session` も同じで、件数と repo の一覧も範囲の中だけで数える。GitHub の repo に結び付かないセッションは、`*` を許すトークンにだけ返す。`get_status` は repo の情報を持たないので、範囲で絞らない
- OAuth の要求は本人のログインなので、許す repo を持たず、全部の repo を扱える。MCP の道具は `text` を受けない

### Managed OAuth を選んだ理由

もう1つの候補は `@cloudflare/workers-oauth-provider` だった。claude.ai のサーバは Access のログインを通れないので、こちらを使うには、MCP、トークン、登録の道を Access の Bypass で誰にでも開け、ログインと同意の画面と KV を自分で持つことになる。Managed OAuth なら、今の Access の方針（本人だけ）のまま OAuth 2.0 の認可サーバになる（[Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)、文書で読んだ）。

Managed OAuth は、`/api/mcp` のアプリだけで有効にする。有効にすると未認証の応答が 401 に変わるので、画面と `/api/runs` のアプリには付けない。

### 認可サーバの探し方

認証の無い要求には、Access が 401 と `WWW-Authenticate: Bearer … resource_metadata="https://<host>/.well-known/cloudflare-access-protected-resource/api/mcp"` を返す。クライアントはこの URL から認可サーバ（`https://<team>.cloudflareaccess.com`）と登録（Dynamic Client Registration）の口をたどる。

RFC 9728 の既定の置き場 `/.well-known/oauth-protected-resource/api/mcp` は、ホスト全体のアプリの裏にあり、ログインへの 302 になる。`WWW-Authenticate` を読まずに既定の置き場だけを見るクライアントは、つながらない。

## 作りの選び方

公式の SDK の v2（`@modelcontextprotocol/server`）の `createMcpHandler` を使う。要求ごとにサーバを作って答え、セッションを持たない。2026-07-28 と 2025年の版のどちらのクライアントにも答える。変更の通知を待つ購読は、開いたままの接続になるので受けない。`agents` の同じ名前の道具もこの SDK を包んだもので、依存が多い。

## 本番で確かめたこと

2026-12-16 に、持ち主の本番で1回ずつ試した。試験の API トークンと OAuth のトークンは、終わった後に消した。

| 確かめたこと | 結果 |
| --- | --- |
| 認証なし、yon_ だけ | Access が 401 と `resource_metadata` を返す |
| サービストークンだけ、知らない yon_ | Worker が 401 と `resource_metadata` を返す。Access は Worker の 401 を書き換えない |
| ヘッダ方式 | Claude Code 2.1.348 の `claude mcp get` が `✔ Connected`。`claude -p` が `list_runs` を呼び、run を2件返した |
| OAuth | 登録（201）、Access のログインと同意、PKCE 付きの交換（200、期限900秒、refresh_token あり）まで通った。そのトークンだけで4つの道具に届いた |
| 断る道具 | 無い issue の `create_run`、終わった run の `cancel_run`、PR の URL は、理由を `isError` で返した |
| OAuth のトークンで、ほかの道 | `/action/api/status` と `/` は 302、`/api/runs` は 403 |
| 登録できる戻り先 | claude.ai と claude.com の `/api/mcp/auth_callback` は 201。許していない戻り先は 400（`invalid_redirect_uri`） |
| 消した yon_、取り消した OAuth のトークン | どちらも 401 |

まだ確かめていないこと

- claude.ai とスマホのアプリから実際につなぐこと。本人のログインが要る
- MCP の `create_run` から PR ができるまで。受け付けた後の流れは `/api/runs` と同じ関数を通る
