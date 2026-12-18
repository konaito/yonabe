# コンテナのClaude Codeに外部のMCPを渡す

`/yonabe`の画面で登録した外部のMCPのサーバを、コンテナのClaude Codeが使えるようにする。上流のトークンはコンテナに入れず、Workerが中継する。扱うのはStreamable HTTPのサーバで、固定のトークンで入るものと、OAuthでログインするものがある。OAuthは、クライアントが自分で登録できるサービスと、サービスの側で作ったクライアントのIDとsecretを貼るサービスを扱う。Yonabeのrunを外へ出すMCP（`/api/mcp`、docs/06）とは別のものである。確かめ方は「実際に試した」「文書かソースで読んだ」「未確認」に分けて書く。

## 流れ

```
コンテナのclaude → https://mcp-gateway.internal/<名前> → Worker（lib/mcp-gateway.ts） → 上流のMCP
                                                      ↕
                                       Durable Object（lib/mcp-registry.ts）
```

1. 画面で名前、URL、トークンを入れる。トークンを空にすると、サービスのログインに進む。どちらの場合も、上流から道具の一覧を読めたときだけ保存する
2. DOが、名前と架空のホストのURLだけをコンテナの`/etc/claude-code/managed-settings.d/50-yonabe-mcp.json`に書く。登録が1つも無ければ、ファイルを置かない
3. 次に始まるclaudeが、そのURLにつなぐ。`mcp-gateway.internal`は外のDNSに無く、コンテナの外向きの通信を受ける仕組み（docs/03の「コンテナの外に置く」）がWorkerに回す
4. Workerが、道具と時期を見て通すかを決め、上流のURLとトークンを付けて送る

## 登録

| 項目 | 決まり |
| --- | --- |
| 名前 | 小文字の英数字と`-`で32字まで。t3が渡すMCPの`t3-code`と、Claude Codeが予約している名前は使えない |
| URL | 公開された`https`だけ。IPアドレス、`.internal`、`.local`、利用者名とパスワードの付いたURLは受けない。URLは画面に出る |
| トークン | `Authorization: Bearer`で送る値。ほかのヘッダで渡すサーバは扱わない。OAuthでログインするサーバでは入れない |
| 許す道具 | はじめは、上流が`readOnlyHint: true`を付けた道具だけ |
| APIのrunにも許す | はじめは許さない |

- トークンは、AES-GCMで暗号化してDOに置く。鍵は、固定のトークンでは`mcp-server`、OAuthでは`mcp-oauth`の用途で導く。画面とAPIは値を返さない
- 同じ名前で入れ直すと、トークンと道具の一覧が新しくなる。URLが同じなら許可を引き継ぎ、増えた道具は許さない。URLを変えると、許可をはじめの状態から決め直す
- `readOnlyHint`は上流の申告である。信用できるサーバだけを登録する
- 登録は20個まで、道具は1つのサーバにつき500個までである

## OAuthでログインするサーバ

### 流れ

1. 画面の「Notion をつなぐ」を押すか、名前とURLを入れ、トークンを空にして「つなぐ」を押す。「Gmail をつなぐ」は、先に名前、ID、secretの欄を出す（下の「IDとsecretを貼るサービス」）
2. DOが、サーバの文書からログインの先を探し、Yonabeを登録するか貼ったクライアントを使い、同意の画面のURLを作る（`lib/mcp-oauth.ts`）
3. ブラウザがサービスの画面に移り、本人が許可する
4. サービスが`https://<自分のホスト>/yonabe/oauth/callback`に戻す。この道はAccessのログインの内側にある
5. DOがトークンを受け取り、道具の一覧を読み、保存する（`lib/mcp-sign-in.ts`）。ブラウザは`/yonabe`に移る

つなげなかったときは、理由と`/yonabe`に戻るボタンだけの画面を出す。つながるまでは、コンテナの設定にも画面の一覧にも出ない。

### 仕様とNotionについて調べたこと

2026-12-17に、[MCPの認可の仕様](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)と[Notionの文書](https://developers.notion.com/guides/mcp/build-mcp-client)を読み、Notionのメタデータを`GET`で見た。Notionへの登録とログインはしていない。

| 項目 | 分かったこと | Yonabeの扱い |
| --- | --- | --- |
| クライアントの登録 | 仕様の2026-07-28版は、動的な登録（DCR）を非推奨にし、クライアントの情報を公開のURLに置く形（CIMD）を勧めている。NotionはCIMDとDCRのどちらも受ける | DCRを使う。CIMDの文書は認可サーバが読みに来るが、Yonabeの道は全部Accessの内側にあり、読めない |
| PKCE | `S256`を受けると書いていない認可サーバには、つないではならない | 書いていなければ断る |
| `resource` | 認可とトークンの要求に必ず付ける | 保護リソースの文書にある文字列をそのまま付ける。更新にも付ける |
| `iss` | 応答の発行者を、codeを送る前に比べる。Notionは付けると書いている | エラーの応答でも、先に比べる |
| scope | `401`の応答が示したものを使う。無ければ保護リソースの文書の一覧を使う | そのとおりにする。認可サーバの一覧は使わない。Notionの認可サーバの一覧には、ログインに要らない`ema_issuer:manage`がある |
| Notionのaccess token | 約8時間。変わることがある | 応答の`expires_in`に従う |
| Notionのrefresh token | 使うたびに替わる。前の1つも少しの間は使えるが、それより古いものを使うと、ログインごと取り消される。最長で180日 | 更新は1つずつ行う（下の「更新」） |
| Notionの取り消しの口 | `/token`と同じURL。送り方は文書に無い | [RFC 7009](https://www.rfc-editor.org/rfc/rfc7009)の形で送る |

### 使ったライブラリ

文書の探し方、登録、PKCE、トークンの交換と更新は、公式のSDK（`@modelcontextprotocol/client` 2.5.0）の関数を使う。道具の一覧を読むために、すでに入れてあるものである。

- 全部をまとめて行う`auth()`は使わない。更新に失敗すると保存した値を捨て、そのままログインのやり直しに進むためである。中継の途中には、ログインする人がいない
- 次の3つはSDKがしないので、Yonabeで行う。PKCEを受けると書いていない認可サーバを断ること、URLの検査、取り消し
- SDKのエラーの文には、応答の本文がそのまま入る。画面、API、ログには出さず、決まった文かエラーのcodeだけを出す

### 宛先の検査

- 文書、登録、トークン、取り消し、同意の画面のURLは、どれも登録のURLと同じ検査に通す。公開された`https`だけを受け、IPアドレスと内側だけの名前は送る前に断る
- 転送は追わない。応答は256KB、1回の時間は20秒までである
- 公開された名前が内側のアドレスを指すことは、見分けない

### 戻ってきたときの検査

- `state`は要求ごとに作り、DOにはSHA-256だけを置く。10分で切れ、1回使うと消える
- 「つなぐ」を押したブラウザに、`/yonabe`だけで使うCookieを置き、戻ってきたブラウザと比べる。比べないと、ほかの人に送った同意のURLから、その人のアカウントがこのYonabeにつながる
- 戻り先は、要求を受けたホストから作る。要求の中の値では変えられない
- 途中の控えは20個までである。時間の切れた控えは、次に「つなぐ」を押したときに消す

### 更新

- access tokenは、期限の5分前から後に呼び出しが来たときに更新する。タイマーとalarmは使わない
- 上流が`401`を返したら、1回だけ更新して送り直す。`401`の要求は処理されていないので、書く道具も送り直してよい
- 更新は、サーバごとに1つしか同時に走らせない。並んだ呼び出しは、同じ結果を待つ。更新の前に保存した値を読み直し、ほかの呼び出しが先に更新していれば、そのトークンを使う
- 新しいトークンは、保存してから使う
- 認可サーバに届かないときは、1分空ける。期限の前なら、いまのトークンを使う
- 更新したばかりのトークンも断られたときは、1分は更新しない

### つなぎ直しと取り消し

- 認可サーバが`invalid_grant`などで断ったときと、refresh tokenが無いのに断られたときは、「つなぎ直しが要る」と記録する。それからは、つなぎ直すまで認可サーバへ送らない。画面には、赤い文と「つなぎ直す」が出る
- つなぎ直すと、同じクライアントを使い、道具の許可を引き継ぐ。増えた道具は許さない
- つなぎ直しても、サービスが「知らないクライアント」と出すときは、消してからつなぐ。サービスの側で登録が消えている。更新のときに`invalid_client`が返れば、Yonabeが登録を捨て、次のつなぎ直しで登録し直す
- 消すと、先にYonabeから消し、そのあとサービスに取り消しを送る。取り消せなければ、サービスの設定で外すよう画面に出す
- URLを変えたときと、固定のトークンに替えたときも、前のログインを取り消す。つなぎ直しでは取り消さず、前のログインはサービスの側で期限まで残る。前のトークンを取り消すと、同じクライアントの新しいログインまで消えるサービスがありうるためである（未確認）

### 保存の形

登録（`mcpServer:<名前>`）の`auth`が`oauth`のとき、次の2つを持つ。

| 項目 | 中身 |
| --- | --- |
| `signIn` | 暗号化しない値。状態、期限、認可サーバのURL、`resource`、scope |
| `box` | 暗号化した値。クライアント（ID、secret、認証の方法、戻り先、出どころ）、access token、refresh token |

クライアントの出どころは、Yonabeが登録した`registered`と、画面に貼った`pasted`の2つである。

トークンが無くても道具の一覧を返すサーバでも、OAuthではcodeの交換が通ったことでログインを確かめられる。

### IDとsecretを貼るサービス

Google Workspaceのように登録の口（`registration_endpoint`）が無いサービスでは、持ち主がサービスの側でOAuthのクライアントを作り、IDとsecretを画面に貼る。交換、更新、取り消しは、登録したクライアントと同じ道を通る。

- 「つなぐ」を押して登録の口が無いと分かると、DOは`mcp_oauth_no_registration`を返す。画面はこのcodeを受けて、IDとsecretの欄と、クライアントに入れる戻り先のURLを出す。Gmailは初めから分かっているので、ボタンを押すと欄が出る
- 貼った値は`/yonabe/api/mcp/connect`で受け、DOがそのままクライアントに使う（`lib/mcp-oauth.ts`の`pasted`）。ほかの値と同じく`box`に暗号化して置き、画面、API、ログ、コンテナに出さない
- 認証の方法は、認可サーバが受けるなら`client_secret_basic`、受けなければ`client_secret_post`にする。secretがあるので`none`は選ばない
- つなぎ直すときは、前に貼ったクライアントを使う。戻り先のURLが変わっても使い続ける。Yonabeは登録し直せないので、新しいURLはサービスの側で足してもらう
- 交換で`invalid_client`が返ると、IDかsecretが違うと画面に出す。更新で`invalid_client`が返ると、保存したクライアントを捨てる。次に「つなぎ直す」を押すと欄が出るので、作り直したクライアントを貼る
- 登録のURLが`lib/mcp-servers.ts`の`PRESETS`にあれば、そこに書いたscopeを求める。無ければ、今までどおり`401`の応答か保護リソースの文書の値を使う
- 認可サーバごとに同意のURLへ足す値は、`lib/mcp-oauth.ts`の`AUTHORIZE_EXTRA`に置く。いまはGoogleの`access_type=offline`と`prompt=consent select_account`だけである

### Gmailの複数のアカウント

登録は名前ごとなので、同じURLのサーバを、別の名前でいくつも持てる。トークン、許す道具、更新、取り消しは、名前ごとに分かれる（`test/mcp-sign-in.test.ts`）。

- Gmailのボタンは、Gmailをつないだ後も「別の Gmail のアカウントをつなぐ」として残る。Notionのボタンは、つなぐと消える。押すとすぐにログインへ進み、名前を決める欄が無いためである
- 名前は、Claude Codeの道具の名前（`mcp__<名前>__search_threads`）に入る。どのアカウントの道具かは、この名前でしか分からない。道具の説明はどのアカウントでも同じで、YonabeはGmailのアドレスを読まない
- 1つ目の名前の欄には`gmail`を入れておく。2つ目からは`gmail-`を入れておき、`gmail-work`のように続きを打ってもらう。`-`で終わる名前は登録できないので、続きが無いまま送られることはない
- いまある名前は、画面が送る前に止める。同じ名前で登録すると、前のログインが置き換わるためである。止めるのはこの欄だけで、下の欄とAPIでは、同じ名前での登録は入れ直しとして通る
- 2つ目からは、前に貼ったクライアントを使うのが初めの選択である。名前の続きを打って「つなぐ」を押すと、Googleの画面に移る。別のクライアントを貼ることもできる
- 画面が送るのは、写す元のサーバの名前（`clientFrom`）だけである。DOは元の`box`を開き、IDとsecretを新しいサーバの`box`に写す。写すのは、URLと認可サーバが同じサーバに貼ったクライアントだけである。IDとsecretは画面とAPIに出さない
- 写せなければ`mcp_oauth_no_registration`を返し、画面はIDとsecretの欄に替わる。更新で`invalid_client`か`unauthorized_client`が返ったサーバは、写す元に出さない
- クライアントはサーバごとに写して持つので、写す元を消しても、写した先は使い続けられる。secretを作り直したときは、サーバごとに貼り直す
- 作ったアカウントでしか使えないPersonal modeのクライアントを、Yonabeは見分けられない。ほかのアカウントで使うと、Googleは`client_user_mismatch`を出す。文書には、画面に出るとだけ書いてある。そのため、移る前の欄にも、出たら別のクライアントを貼るよう書く。戻り先に返ったときは`mcp_oauth_client_user_mismatch`の文を出す
- Googleの同意のURLには、アカウントを選ぶ画面を出す`select_account`をいつも付ける。ブラウザに複数のアカウントがログインしていると、1つ目をつなぐときにも要るためである

### Gmailについて調べたこと

2026-12-17に、Googleの文書を読み、Gmailのメタデータと、トークン無しと偽のトークンでの応答を見た。Googleへのログインとクライアントの作成はしていない。

| 項目 | 分かったこと | Yonabeの扱い |
| --- | --- | --- |
| URL | `/mcp/v1`は道具が30個、`/mcp/v1self`は25個。`/mcp/v1self`は、確認を求める仕組み（form elicitation）を持たないクライアントのための口で、`send_message`、`reply`、`forward`と、機微な印を付ける2個が無い（[Gmailの設定の文書](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server)） | `/mcp/v1self`を使う |
| 公開の状態 | Workspaceの設定の文書は、Gmailを一般提供のサーバに挙げている。プレビューの申し込みが要るのは、ClassroomとUniversal Searchだけである | 申し込みは要らない見込み。未確認 |
| 有効にするAPI | Gmail APIとGmail MCP API（`gmailmcp.googleapis.com`）。Personal modeの設定の画面から作ると、どちらも有効になる | 持ち主の手順に書く |
| クライアント | Personal modeで、種類はWeb applicationにする。「Use this client for an AI-powered agent」の印が要り、無いとトークンが断られる。Personal modeは審査が要らず、テストの7日の期限も無い。ログインできるのは、作ったアカウントだけである。後からExternalにもInternalにも変えられない（[Personal mode](https://support.google.com/cloud/answer/15549945)） | 1つのアカウントだけをつなぐときの作り方として、画面に書く |
| 複数のアカウントで使うクライアント | Gmail APIとGmail MCP APIを有効にし、Branding、Audience、Data Access、Clientsの順に設定する。Audienceは、Internalを選び、選べなければExternalを選ぶと書いてある。ただしInternalでは、プロジェクトの組織の外のアカウントに`org_internal`のエラーが出る（[Audienceの文書](https://support.google.com/cloud/answer/15549945)）。AI-powered agentの印は、このクライアントにも要る（[Gmailの設定の文書](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server)、[Workspaceの設定の文書](https://developers.google.com/workspace/guides/configure-mcp-servers)） | 1つのクライアントで複数のアカウントをつなぐときの作り方として、画面に書く。Internalは、つなぐアカウントが全部同じ組織のときだけ選ぶと書く |
| ExternalのTesting | Test usersに足したアカウントを100個まで使える。許可は7日で切れ、refresh tokenも切れる（[Audienceの文書](https://support.google.com/cloud/answer/15549945)、[期限の文書](https://developers.google.com/identity/protocols/oauth2#expiration)） | 画面に書く |
| ExternalのIn production | 「Publish app」を押すとこの状態になる。審査を受けていなければ、警告の画面が出ることがあり、新しい利用者は合わせて100人までである（[審査の文書](https://support.google.com/cloud/answer/13464323)、[警告の画面の文書](https://support.google.com/cloud/answer/7454865)）。7日の期限が無くなるとは、どの文書にも明記が無い | 画面に書く |
| 認可サーバ | 保護リソースの文書は`https://accounts.google.com/`を指す。認可サーバの文書には、登録の口が無い。取り消しの口（`https://oauth2.googleapis.com/revoke`）とS256があり、`iss`を付けると書いてある | 貼る形でつなぐ。`iss`は今までどおり比べる |
| トークン無しの応答 | `initialize`は200で答える。偽のトークンでは、`tools/list`と`tools/call`が401になり、`error="invalid_token"`が付く | つないだ後に道具の一覧を読むことで、トークンを確かめられる |
| scope | 保護リソースの文書は、送信と削除を含む20個を挙げる。読むだけの7個の道具（`search_threads`、`get_thread`、`get_message`、`list_labels`、`list_drafts`、`get_draft`、`list_filters`）は、どれも`gmail.readonly`で足りる（道具ごとの文書） | `gmail.readonly`だけを求める |
| 読むだけの印 | 25個のうち、上の7個に`readOnlyHint: true`が付いている | はじめに許すのは7個 |
| refresh token | Web applicationのクライアントは、`access_type=offline`のときだけrefresh tokenを返す。前に許したクライアントでは、`prompt`に`consent`が無いと返さないことがある。1つのクライアントで100個を超えると、古いものから使えなくなる。6か月使わないか、パスワードを変えると切れる（[OAuthの文書](https://developers.google.com/identity/protocols/oauth2/web-server)） | 同意のURLに2つとも付ける |
| アカウントを選ぶ画面 | `prompt`は空白で区切る一覧で、`select_account`はアカウントを選ぶ画面を出す。ほかの値と組めないのは`none`だけである。`consent`と並べた例は、文書に無い（[OAuthの文書](https://developers.google.com/identity/protocols/oauth2/web-server)） | `consent select_account`を付ける |
| 更新 | 更新の応答に新しいrefresh tokenが入るかは、文書で確かめていない | 入っていればそれを使い、無ければ前のrefresh tokenを使い続ける。SDKの`refreshAuthorization`が、応答に無いときは前の値を残す |
| 取り消し | `POST`で`token`を送る | RFC 7009の形で送る。`token_type_hint`とクライアントの認証も付く |

### 確認を求める仕組み（elicitation）

Googleのサーバは、方針によって、道具の呼び出しの途中で人に確認を求める（[文書](https://developers.google.com/workspace/guides/mcp-elicitation)）。共有する書き込み、外へ送る操作、ごみ箱に移す操作は、既定で確認が要る。読む道具でも、利用者か管理者の方針で確認が要ることがある。管理者の既定では、外の人が持つデータを読むことに確認が要る。

確認を求められるのは、クライアントが要求ごとの`_meta`で確認に答えられると名乗ったときだけである。名乗らないと、確認が要る呼び出しは止まり、`-32021`（`MissingRequiredClientCapability`）のエラーが返る。`/mcp/v1self`の`search_threads`は、確認の要らない結果だけを返す。

中継は、確認に答えられると名乗らない。`initialize`の`capabilities`は空にし、`tools/call`の`_meta`は`progressToken`だけを残す。確認に答えるための`requestState`と`inputResponses`も送らない。確認が要る呼び出しは、上流のエラーのままClaude Codeに返る（`test/mcp-gateway.test.ts`）。

確認をコンテナに渡すと、コンテナの中のプロセスが人の代わりに答えられる。人に確認を求める画面を作るまでは、断る形のままにする。

## 中継

コンテナの中のプロセスは、Claude Codeを通さずにcurlでも中継へ送れる。Workerは届いた本文とヘッダを転送せず、検査した値から要求を組み直す。

- 通すのは`initialize`、`ping`、`tools/list`、`tools/call`と、その通知だけである。resources、prompts、samplingは、道具の許可リストを通らないので扱わない
- `tools/list`の結果から許していない道具を抜く。`tools/call`でも同じ許可リストを見て、許していなければ上流へ送らない
- コンテナから受け継ぐヘッダは`mcp-session-id`と`mcp-protocol-version`だけである
- 断るときも、HTTPは200にしてJSON-RPCのエラーで返す。401と403を返すと、Claude Codeがそのサーバを認証待ちにするためである
- 上流の転送（3xx）は追わない。トークンを別のホストへ送らないためである
- 上流が結果にトークンをそのまま書いて返したときは、`[hidden by Yonabe]`に置き換える。形を変えて返されたものは見つけられない
- GETのSSEは405で断る。つないだままの応答がコンテナの自動停止を妨げるかを確かめていないためである
- 要求は8MB、応答は16MB（SSEは1件ごと）、1回の時間は5分までである。道具の呼び出しは1分に120回まで通す

本文を組み直すのは、JSONの鍵の大文字と小文字を区別しない上流があるためである。GitHubのMCPに`{"name":"get_me","Name":"list_issue_types"}`を直接送ると、`get_me`ではない道具として扱われた。検査した道具と上流が読む道具がずれると、許可リストを通り抜けられる。

## httpsにした理由

架空のホストのURLは`https`にした。Claude Codeの`managedMcpServers`は`https`のURLだけを受ける（文書で読んだ）。この設定は`managed-settings.d/`に別のファイルで置けるので、歯止めの入った`managed-settings.json`を書き換えずに済む。コンテナのCAはdocs/03の仕組みで入っていて、Claude Codeは手元のコンテナで1回目からつながった。

`managed-settings.json`には`disableClaudeAiConnectors: true`も入れた。コンテナの中で本人がClaude.aiにログインしても、claude.aiに登録したコネクタは使わない。

## APIのrunとの区別

Workerは、どのコンテナからの要求かは見分けられる。SandboxのDurable Objectがinterceptを登録するときに、自分の名前（コンテナのid）をpropsに入れるためである（`lib/egress-intercept.ts`）。propsは登録のときにDurable Objectが決め、コンテナが送る要求の中には無い。同じコンテナの中のどのスレッドからの要求かは、見分けられない。どの会話も同じ利用者で動き、スレッドのidのヘッダも目印も偽れるためである。そこで、要求の中身ではなく、コンテナと時期で分ける（#46）。

- runが`starting`か`running`の間は、そのrunを動かすコンテナからの要求に、「APIのrunにも許す」を選んだサーバだけを通す。`initialize`と`tools/list`も断る。runを動かすコンテナは`Run`の`container`で決め、無ければ`main`である
- 同じコンテナの画面のスレッドも、同じ制限を受ける。runが終わると、同じスレッドからまた使える
- ほかのコンテナからの要求は、runの間も絞らない
- コンテナのidが読めない要求（`null`）は、どのコンテナから来たか分からない。なので、どれかのrunが動いている間は絞る

`limits.containers`が1（既定）なら、runは`main`で動く。runの間は、`main`の画面のスレッドも今までどおり絞られる。2以上なら、runは専用のコンテナで動く。`main`の画面と、人が開いた台の画面は、runの間も全部のサーバを使える。台数が2以上でも、`main`の会話への続きのrunは`main`で動く。そのrunの間は`main`を絞る。人が開いた台の会話へ続きのrunを頼んだときは、そのrunの間、その台を絞る。

この区別で防げないことが2つある。

- runが終わった後に、runのスレッドを人が続けたときと、runが残した背面のプロセスは、画面のスレッドと同じ道具を使える。runの間に始めたclaudeは、runが終わるとつなぎ直せた（実際に試した）
- issueなど他人の書いた文は、画面のスレッドのclaudeも読む。許した道具は、その文に従って使われることがある

コンテナのidは、コンテナの中からは偽れない。なので、runを専用のコンテナで動かせば、runの要求とほかの会話の要求を分けられる。コンテナのidは、中継の判定（台帳の`mcpOpen`）に渡している。`limits.containers`が2以上なら、runは専用のコンテナで動き、`Run`の`container`にそのidが入る（#50）。判定では、`lib/mcp-servers.ts`の`runsFor`が、要求のコンテナで動くrunだけを選ぶ。

本番のSandboxが名前を読めることは、持ち主の環境で確かめた（2026-12-17）。会話から道具を1回呼ぶと、`GET /yonabe/api/mcp`の`calls[].container`が`main`になった。runの専用のコンテナからの要求は、本番では試していない。読めないときはidが無いまま中継に届き、この欄が`null`になる。そのときは、どれかのrunが動いている間は絞る。Sandboxは、interceptを登録するたびに、そのidを`{"egress":"intercept","container":…}`の1行でログに出す。この行がWorkers Logsに届くのは、起動よりかなり後になる（`.claude/skills/verify-yonabe/features/logs.md`）。

## 呼び出しの記録

DOが直近の100件を持ち、画面の「最近の呼び出し」に出す。残すのは、サーバ、道具、時刻、その時に動いていたrun、要求を出したコンテナのid、結果（`ok`、`error`、`refused`）、結果の大きさである。引数と結果の本文は残さない。runの欄は「その時に動いていたrun」で、そのrunが呼んだという意味ではない。

上流へ送る前に`started`で記録するので、中継が途中で切れても、呼んだことは残る。

## 確かめたこと

### 手元

viteとDocker、GitHubのMCP（`https://api.githubcopilot.com/mcp/`）、`gh auth token`の値で試した（2026-12-16、どれも1回）。

| 見たもの | 結果 |
| --- | --- |
| 登録 | 道具46個のうち、読むだけの28個が許された。違うトークンは保存されなかった |
| t3の新しいスレッドのclaude（Haiku 5.5） | `get_me`を呼び、答えが返った。許していない`create_repository`は見つからなかった |
| コンテナの中からcurlで`create_repository` | 断られ、上流へは送られなかった |
| 大文字の鍵を混ぜた`tools/call` | 許した`get_me`として動いた |
| 上流のトークンをrootで探す（全部のファイルと、全プロセスの環境変数と引数） | 0件。同じ探し方で、置いた目印は見つかった |
| サーバを消した後の呼び出し | 動いているコンテナからもすぐ断られた |
| runの前、間、後の`get_me` | 通る、断られる、通る。画面のスレッドのclaudeも同じだった |
| t3の画面から始めたスレッド | `get_me`を呼び、答えが返った |
| 「APIのrunにも許す」を選んだサーバ | runのclaudeが`get_me`を呼び、答えをPRに書いた |
| 登録が1つも無い起動 | 設定のファイルは置かれず、起動した |
| `claude mcp add`で足した別のサーバ | 登録の前も後も、`claude mcp list`に並んだ |
| サーバを足す前に始めたスレッド | 足した後のターンでも、道具は見つからなかった |

`scripts/mcp-gateway-check.sh`で、登録から消すまでを通しで確かめられる。

コンテナの見分けは、2026-12-17に1回試した。`main`と台を1つずつ起こし、それぞれの中からcurlで中継へ送った。`calls[].container`は、`main`の中から送った要求が`main`、台の中から送った要求が台のidになった。台は、コミットしない確かめ用の経路から台帳の`startUnit`で起こした。

### OAuthでログインするサーバ（手元）

viteとDocker、偽の認可サーバ兼MCPのサーバ（`scripts/fake-oauth.ts`）で試した（2026-12-17、最後の形では1回）。`scripts/mcp-oauth-check.sh`で、同じことを通しで確かめられる。

| 見たもの | 結果 |
| --- | --- |
| 画面の「つなぐ」から、許可して戻る | 道具3個のうち、読むだけの2個が許された。URLにcodeは残らなかった |
| サービスの画面で断る | 理由が出て、登録は足されなかった |
| コンテナの中からcurlで道具を呼ぶ | 許した道具は答えが返り、書く道具は断られた |
| access tokenを無効にして、同時に6回呼ぶ | 6回とも答えが返り、更新は1回だった |
| access tokenとrefresh tokenをrootで探す（全部のファイルと、全プロセスの環境変数と引数） | 0件。同じ探し方で、置いた目印は見つかった |
| サービスの側でログインを無効にする | 道具は断られ、画面に「つなぎ直す」が出た。その後の呼び出しでは、認可サーバへ送らなかった |
| つなぎ直す | 動いているコンテナから、また呼べた |
| 消す | サービスの側のログインも取り消され、コンテナからの呼び出しはすぐ断られた |

道具を呼んだのはcurlで、Claude Codeからは呼んでいない。

### IDとsecretを貼るサービス（手元）

同じ台本で、Googleの形の偽物（`bun scripts/fake-oauth.ts <port> <証明書> <鍵> google`）を相手に試した（2026-12-17、1回）。登録の口が無く、先に作ったクライアントだけを受け、更新でrefresh tokenを替えず、取り消しの口が`/revoke`のものである。

| 見たもの | 結果 |
| --- | --- |
| 「Gmail をつなぐ」を押す | Googleの手順と戻り先のURLの欄が出た。どこへも送らなかった |
| 名前とURLを入れ、トークンを空にして「つなぐ」を押す | IDとsecretの欄が出て、Googleの手順は出なかった。登録は足されなかった |
| IDとsecretを貼り、許可して戻る | 道具3個のうち、読むだけの2個が許された。偽物のクライアントは1個のままで、Yonabeは登録しなかった |
| コンテナの中からcurlで道具を呼ぶ | 許した道具は答えが返った |
| access tokenを1分空けて2回無効にする | 2回とも答えが返った。更新は2回で、同じrefresh tokenを使い、ログインは生きていた |
| 貼ったsecretとトークンを探す（rootで全部のファイルと全プロセスの環境変数と引数、APIの応答とページ、viteのログ） | 0件 |
| つなぎ直す | IDとsecretを聞かずにサービスの画面に移った。戻った後も呼べ、クライアントは増えなかった |
| 消す | サービスの側のログインも取り消された |
| `gmail`の名前で偽物につないだ後に、Gmailのボタンを押す | ボタンは残り、名前の欄に`gmail-`が入った。`gmail-`と`gmail`では送れず、`gmail-work`は送れる名前だった。どこへも送らなかった |
| `gmail`をつないだ後に、前に貼ったクライアントを使う選択のまま`gmail-work`をつなぐ | IDとsecretは聞かれず、偽物のクライアントは増えなかった。1つ目のログインは残り、コンテナの中から、どちらの道具もcurlで呼べた。`gmail-work`を消しても、`gmail`は呼べた |
| 本物のGmailのURLを1つ持つ画面で、名前を打って「つなぐ」を押す（ページの中で`fetch`を差し替えた） | 画面が送ったのは、名前、URL、`clientFrom`だけだった |

Gmailだけの値（scopeが`gmail.readonly`だけであること、`access_type=offline`と`prompt=consent select_account`）は、発行者を`https://accounts.google.com`にした偽物で、`test/mcp-sign-in.test.ts`で見た。手元の名前の偽物では、Yonabeはこの2つを付けない。

### 本番

本番のCloudflareで、同じGitHubのMCPと`gh auth token`の値で試した（2026-12-16の05:42から05:49 UTC、特に書いていないものは1回）。

| 見たもの | 結果 |
| --- | --- |
| 登録が1つも無い起動 | 準備ができるまで23.7秒で起動し、`lastError`はnullだった。設定のファイルは置かれなかった |
| 登録が無いときの中継 | コンテナの中で`mcp-gateway.internal`のアドレスが引け、POSTには`no such MCP server`が返った。外のDNSに無いホストを、本番も受けた |
| 画面からの登録 | 道具46個のうち、読むだけの28個が許された。APIの応答とページにトークンは無かった |
| t3の新しいスレッドのclaude（Haiku 5.5） | `get_me`を呼び、答えが返った。許していない`create_repository`は見つからなかった |
| コンテナの中からcurlで`create_repository` | 断られた（2回） |
| 上流のトークンを探す（全部のファイルと、11個のプロセスの環境変数と引数） | 0件。読めない場所は無く、同じ探し方で、置いた目印は見つかった |
| runの間の`get_me` | curlは断られ、記録にrunのidが残った。画面のスレッドのclaudeも使えなかった |
| runの後の`get_me` | curlも、同じスレッドのclaudeも、また通った |
| サーバを消した後の呼び出し | 動いているコンテナからもすぐ断られ、設定のファイルも消えた |

トークンは、形の合う文字列のSHA-256を比べて探した。形を変えて置かれたものは、この方法では見つけられない。手順は`.claude/skills/verify-yonabe/features/mcp-gateway.md`の「本番」にある。

## 残っている危険

- トークンの値は読めないが、許した道具はトークンの権限で動く。トークンは、要る範囲だけに絞ったものを使う
- コンテナは外のどこへでも通信できる。道具で読んだ内容は、外へ送られうる
- t3にもMCPのサーバを登録する機能がある。そこに入れた値はコンテナの中に置かれ、退避に残りうる。秘密の値は`/yonabe`の画面に入れる
- 固定のトークンは、画面で消しても上流で有効なままである。OAuthのログインは消すときに取り消すが、取り消せなかったときは画面に出る
- 戻り先のURLにはcodeが付き、CloudflareのWorkerのログに残りうる。codeは1回しか使えず、DOだけが持つPKCEの値が無いとトークンに換えられない

## 未確認

- 「APIのrunにも許す」を選んだサーバを、本番のrunから使うこと。手元では通った
- runを動かすコンテナからの要求だけを絞ること。試験では、台帳と台のDurable Objectを分けた偽物の上で確かめた。手元のDockerと本番のコンテナでは試していない
- GitHubのほかのサーバ
- 5分に近い長い呼び出しと、大きい結果
- トークンの期限が切れたときの、本物のサーバの応答。試験では偽の上流で401と403を見た
- 本物のNotionでの登録、ログイン、更新、取り消し。偽の認可サーバでは通った
- 退避の中にOAuthのトークンが無いこと。退避は復号して調べていない。退避はコンテナの中のファイルだけから作り（`container/state.mjs`）、トークンはコンテナに渡さないので、入らない見込みである
- Notionの道具に`readOnlyHint`が付いているか。付いていなければ、つないだ直後に許す道具は0個で、「道具を選ぶ」で選ぶ
- NotionにつないだClaude Codeが、中継を通して道具を呼べること
- Notion以外のサービスで、同じ形のままログインできるか
- 本物のGmailでのログイン、道具の呼び出し、更新、取り消し。偽の認可サーバでは通った
- `prompt=consent select_account`で、本物のGoogleがアカウントを選ぶ画面を出し、refresh tokenも返すか
- 2つ以上の本物のGmailのアカウントを並べて使うこと。Claude Codeが、名前からアカウントを選び分けられるか
- 審査を受けていないIn productionで、`gmail.readonly`の許可に、警告の画面を押して進めるか
- その状態で、refresh tokenが7日を越えて使えるか
- Personal modeでないクライアントのトークンを、GmailのMCPが受けるか
- `client_user_mismatch`が、Googleの画面に出て終わるか、戻り先にも返るか
- 1つのクライアントで同じアカウントを2つの名前につなぎ、片方を消したとき、もう片方も切れるか。つなぐ途中で道具の一覧を読めず、Yonabeが新しいトークンを取り消したときも同じである。アカウントを間違えてつないだときは、消さずに「つなぎ直す」を押して選び直す
- Googleが、同意とトークンの要求に付けた`resource`を受けるか。文書には書いていない
- Googleの戻りに、実際に`iss`が付くか。メタデータは付けると書いている。付かなければ`mcp_oauth_issuer_mismatch`で止まる
- Googleの取り消しの口が、`token_type_hint`とクライアントの認証を付けた要求を受けるか
- Googleが`-32021`のエラーを返すときのHTTPの番号。200ならエラーの文がそのままClaude Codeに届く。200でなければ、中継は「returned <番号>」とだけ返す
- 個人のGmailで、`/mcp/v1self`の`search_threads`が、確認の要らない結果だけに絞ることで、どれだけ減るか
- 「Use this client for an AI-powered agent」の印が無いクライアントで、Gmailが何を返すか。文書には「invalid token」で断るとだけある
- Google Cloudのコンソールの画面の名前。英語の文書で読んだだけで、日本語の画面の名前は見ていない
