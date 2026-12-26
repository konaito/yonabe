# action

[T3 Code](https://github.com/pingdotgg/t3code)とClaude Codeを自分のCloudflareアカウントで動かし、ブラウザから使うための道具です。issueの番号を送ってPRを受け取ることもできます。

- **要るもの**は、Workers Paidに入ったCloudflareアカウント、Claudeの支払い手段（APIキーかサブスクリプション）、導入の間だけ動かすDockerです。[全部の一覧](#要るもの)
- **費用**は、Workers Paidの月5ドルです。既定の上限の月40時間を使い切ると、見積もりで2.24ドルが足されます。Claudeの料金は別です。[内訳](#費用)

actionは非公式の道具です。T3 Tools, Inc.ともAnthropicとも関係がなく、承認や支援も受けていません。

English: [README.md](README.md)

## できること

- ブラウザでT3 Codeを開きます。Claude Codeも同じコンテナで動き、ブラウザを閉じても作業が続きます
- T3 Codeの会話で、CodexとAntigravity CLI（agy）も選べます。既定では止めてあり、T3 Codeの設定のProvidersで有効にして、自分のアカウントでログインします。ログインは止めた後も残ります。CodexのAutoの会話では、コミットや通信の前に、Codexが自分のモデルに可否を審査させます。Autoは手元のDockerで確かめましたが、Cloudflareの上ではまだ確かめていません（[docs/09](docs/09-codex-agy.md)）
- 書いた文から[対象のrepoを探し](#チャットから始める)、同じ会話をそのrepoで続けます
- APIに[issueの番号を送ると、そのissueを直してPRを出します](#apiでissueを直す)。[ラベルから頼む](#ラベルからrunを頼む)GitHub Actionsの例もあります
- [PRへの直し](#prへの直しを頼む)を、そのPRを出したセッションの続きとして頼めます。自分の文、レビューの指摘、落ちたCIを渡せます
- [過去のセッション](#過去のセッション)を一覧し、開き直せます。一覧はコンテナが止まっていても見られます
- 手元のClaude Codeなどから、[MCPで頼めます](#claudeからmcpで使う)
- [repoごとの環境変数](#repoごとの環境変数)を保存できます。足りない変数で止まったrunは、その値を保存すると続きが動きます
- 画面で足した[外部のMCPのサーバ](#外部のmcpのサーバ)を、コンテナのClaude Codeが使えます。サーバのトークンはコンテナに入れません
- いまの設定を[会話でたずね、変更を頼めます](#設定のチャット)。変わるのは、画面で承認したときだけです
- 作業場所を暗号化して自分のR2に保存し、次の起動で戻します
- 自動で止まります。既定では、何も動いていない時間が15分続いたとき、続けて6時間動いたとき、月40時間に届いたときに止まります。[上限は画面から変えられます](#画面から上限を変える)
- Cloudflare Accessで、決めたメールアドレスの人だけを通します

1つの導入を1人で使います。複数人で使うサービスではありません。

## 要るもの

| もの | 説明 |
| --- | --- |
| Workers Paidに入ったCloudflareアカウント | 無料プランではコンテナを使えません。月5ドルからです |
| Cloudflare Zero Trust | 無料プランで足ります。<https://one.dash.cloudflare.com/>を一度開き、チーム名を決めてください |
| [Bun](https://bun.sh) 1.4以上とGit | |
| Docker | 導入と更新の間だけ動かします。Docker DesktopやOrbStackなどが使えます |
| Claudeの支払い手段 | [ClaudeとGitHubの認証情報](#claudeとgithubの認証情報)を見てください |

独自ドメインは要りません。

## 構成

```mermaid
flowchart LR
  B[ブラウザ] --> A[Cloudflare Access<br>メールのコードでログイン]
  A --> W[Worker<br>ログインをもう一度確かめる]
  W --> D[Durable Object<br>起動、停止、上限、暗号化した鍵]
  W --> C[コンテナ<br>T3 CodeとClaude Code]
  D --> C
  D --> R[(R2<br>暗号化した退避)]
  C --> E[Worker<br>保存した認証の値を付ける]
  E --> G[GitHub、Anthropic]
```

[Void](https://void.cloud)のアプリです。`lib/settings.ts`が設定をWorkerの構成に直し、`lib/lifecycle.ts`がコンテナの起動と停止を決めます。

このリポジトリには、T3 Codeのソース、ロゴ、ビルド済みのイメージを入れていません。コンテナを組むときに、あなたのコンピューターが公式の`t3`と`@anthropic-ai/claude-code`をnpmから入れます。どちらも改変しません。

T3 Codeの画面のファイルは、コンテナからでなくWorkerが返します。Workerを組むときに、あなたのコンピューターが公式のT3 CodeのreleaseをGitHubから落とし、`container/t3-client.json`の一覧と照らしてから、画面のファイルをWorkerに入れます。コンテナの答えは、画面と同じ権限で動かないようにしています。理由は[docs/10](docs/10-containers.md)の「画面をWorkerが返す」にあります。Workerは、T3 Codeの画面にactionのスクリプトを1つ足します。repoへ移った会話を、1本につなげて見せるためのスクリプトです。

## 導入

```sh
git clone https://github.com/konaito/yonabe.git
cd yonabe
bun install
bun run setup
```

`bun run setup`は、ブラウザを開いてCloudflareにログインし、誰のメールアドレスを通すかを尋ね、プラン、Docker、Zero Trustを確かめます。次に、作るもの、公開されるもの、費用がかかるものを表示し、`y`の入力を待ちます。それまでは何も作りません。計画だけを見るときは`bun run setup --plan`を使います。

そのあと、次の順に作ります。

1. Workerと、新しい暗号化の鍵
2. 公開する住所のAccessのログインと、デプロイがアプリの状態を確かめるためだけに使うサービストークン。何かを配信する前に用意します
3. 非公開のR2バケット
4. コンテナのイメージ。手元で組み、デプロイします
5. ログインしていない要求が断られることの確認

Appleシリコンのmacで試したときは、コンテナの層が手元に残っている状態で、デプロイの段階に約3分かかりました。コンテナを一から組む時間は、それだけで1分41秒でした。どちらも1回だけの計測です。導入の全部では、イメージが送信済みのときの72秒から、214秒までの幅がありました。

途中で止まったら、もう一度`bun run setup`を流してください。できている所の続きから進みます。

終わったら、**`~/.config/action/<名前>/master-key`の控えを取ってください**。この鍵を失うと、保存した認証情報と作業場所を開けなくなります。

### 引数

| 引数 | 意味 |
| --- | --- |
| `--name <名前>` | Workerの名前。バケットとコンテナの名前の元にもなります。既定は`action`です |
| `--email <a,b>` | ログインできる人。Accessのログインを初めて作るときだけ使います |
| `--domain <ホスト名>` | workers.devの代わりに独自ドメインを使います。次の節を見てください |
| `--account <ID>` | 使えるCloudflareアカウントが複数あるときに要ります |
| `--plan` | 計画を表示して終わります |
| `--yes` | 確認の質問を飛ばします |

### 独自ドメインを使う

既定の住所は`https://<名前>.<自分のサブドメイン>.workers.dev`です。同じCloudflareアカウントのゾーンにあるホスト名を使うときは、次のようにします。

```sh
bun run setup --domain action.example.com
```

導入のときにも、後からでもできます。すでにDNSレコードがあるホスト名は断ります。手元で試したときは、切り替えに89秒のときと20分を超えたときがありました。新しい住所に手元から届くまで、最長で35分ほどかかることがあります。「見つからない」というDNSの答えが、その間覚えられることがあるためです。setupは届くまで待ちます。導入済みのものを切り替えるときは、先にworkers.devの住所を閉じるので、待つ間はどちらの住所も使えないことがあります。Cloudflareは、本番の用途ではworkers.devよりドメインを勧めています。元に戻すときは、`action.config.json`の`domain`と、CloudflareのダッシュボードのWorkerのDomains & Routesにあるドメインを消してから、`bun run setup`を流します。

## 使い方

1. `https://<自分の住所>/action`を開き、メールで届いたコードでログインします
2. 認証情報を入れます（次の節）
3. 「起動して開く」を押します。準備ができると、T3 Codeがプロジェクトの無い新しい会話で開きます
4. 終わったら「保存して止める」を押します。放っておいても自動で止まります

手元の計測では、起動に5〜7秒かかりました。導入や更新の後の最初の起動は、9秒から111秒まで幅がありました。

`/action`の画面の文は、ブラウザの一番の言語が日本語なら日本語、ほかは英語で出ます。コンテナの中の文とissueへのコメントは、いつも英語です。

### チャットから始める

プロジェクトの無い会話に、「ショップのアプリの値段の直しの続き」のように、やりたいことを書きます。Claude Codeが、預けたGitHubのトークンで読めるrepoの中から探します。1つに決まると、actionがそのrepoを開いてセッションを始め、画面は自動でそちらへ移ります。それまでのやり取りは、「プロジェクトを owner/repo に変更しました」という細い線の上に残ります。候補がいくつもあるときは、Claude Codeがどれかを聞きます。

違うrepoだったときは、その線の「戻る」を押します。そのrepoのセッションは止まって一覧から消え、元の会話に戻って続けられます。GitHubにあるブランチとPRは残ります。

セッションへ移るときと「戻る」のときは、ページを読み込み直します。書きかけの文は付いてきます。セッションは専用のコンテナで動きます。コンテナは、Claude Codeがrepoを決めたときに起こし始めます。空きが無ければ始めず、元の会話に、動いている台数と、空ける方法を出します。「戻る」は、そのコンテナを保存して止め、元の会話のコンテナが止まっていれば起こします。コミットしていない変更は、止めたコンテナの中にだけ残り、画面から開き直す道はありません。専用のコンテナの中でプロジェクトの無い会話を作っても、repoは選べません。Claude Codeが`/action`の「開く」から始めるよう案内し、頼んだ文を写せる形で返します。

線と「戻る」は、[構成](#構成)に書いたスクリプトが出しています。T3 Codeの更新などでスクリプトが動かないときは、セッションの最初の発言にリンクが出ます。その発言を開いてリンクを押すと、元の会話に戻す画面が開きます。

### ClaudeとGitHubの認証情報

**Claude。** `/action`の画面で、次のどちらか1つを保存します。入れ直すと置き換わり、動いているコンテナは止まります。

| 認証情報 | 説明 |
| --- | --- |
| APIキー | [Claude Console](https://platform.claude.com/)で作ります。使った分だけ課金されます。保存する前に、Anthropicに問い合わせて使えるかを確かめます |
| setup-token | 自分の端末で`claude setup-token`を実行して作ります。Claudeのサブスクリプションを使い、期限は1年です。形だけを見て保存するので、間違っていると最初のターンで失敗します |

どちらも入れずに起動し、コンテナの中のClaude Codeに自分でログインすることもできます。そのログインは保存しないので、止めると消えます。

入れるのは自分の認証情報だけにしてください。Anthropicの[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)には、"developers may not collect, store, or intermediate Claude.ai credentials or session tokens"とあります。自分のトークンを自分のCloudflareに置く使い方は、作者がトークンに触れないので当たらないと解釈しています。この解釈はAnthropicに確かめていません。他人のトークンを預かるサービスとして動かさないでください。

**GitHub。** privateのリポジトリ、push、PRに要ります。

| トークン | 説明 |
| --- | --- |
| classic token（スコープ`repo`） | 1本で、自分が入れる全部のリポジトリに使えます。ownerの欄は空けます |
| fine-grained token | owner（個人かorganization）ごとに1本です。選んだリポジトリだけに絞れます。ContentsとPull requestsの読み書きが要ります。本物では、まだ試していません |

`.github/workflows`の変更をpushするには、workflowの権限も要ります。どちらのトークンでも、`main`へのpushとマージができます。actionは、Claude Code、Codex、Antigravity CLI（agy）が走らせるコマンドを見てそれを止めますが、回り道があるので、GitHubのブランチの保護かrulesetを使ってください。

トークンとClaudeの鍵の値は、コンテナに入れません。GitHubとAnthropicへの通信はWorkerが受けて、Workerが値を付けます。Claudeの鍵を付けるのは、推論と、organizationの設定の取得に使う道だけです。AnthropicのほかのAPIには付けません。コンテナの中のClaude Codeは値を読めませんが、トークンの権限で操作することはできます。runを流すなら、トークンはclassicではなく、runを流すリポジトリだけに絞ったfine-grained tokenにしてください。runは専用のコンテナで動き、そのコンテナからGitHubへの書き込みは、runのリポジトリだけに絞ります。gitとRESTの読みは同じownerまでです。GraphQLの読みは絞れないので、fine-grained tokenを勧めることは変わりません（[docs/03](docs/03-credentials.md)の「台のrepoに絞る」）。

トークンを保存したら、「repo を開く」に`owner/repo`を入れます。actionが専用のコンテナを起こし、その中にcloneして、新しい会話を開きます。T3 Codeの画面のPRボタンは、いつも既定のトークンを使います。ほかのownerのリポジトリでは、Claude CodeにPRを出すよう頼んでください。

画面で消しても、トークンは無効になりません。GitHubやAnthropicの側でも消してください。詳しくは[docs/03-credentials.md](docs/03-credentials.md)にあります。

### 過去のセッション

「履歴」の節に、過去のセッションが最後に動いた順で並びます。repo、ブランチ、PR、状態も出ます。題、ブランチ、`#12`のような番号で探し、repoと状態で絞れます。コンテナが止まっていても開きます。押すと、止まっていれば起動して、T3 Codeでそのセッションを開きます。同じ会話の続きとして頼めます。T3 Codeの画面で始めたセッションも並びます。

### repoごとの環境変数

データベースのURLのような、テストやビルドに要る値を、repoごとに1回保存します。`/action`の画面の「repo の環境変数」で、repo、名前、値を入れます。そのrepoのセッションとAPIのrunで、Claude CodeのBashが毎回読みます。開いているセッションにも、次のBashから入ります。

- Claude Codeが足りないと知らせた変数の名前は、画面の同じ場所に出ます。足りなくて進めないAPIのrunは`needs-env`で終わり、actionがissueに足りない名前だけを書きます。値は書きません
- 足りない値を全部保存すると、actionが同じセッションで続けます。APIのrunでは、続きのrunが自動で動きます。T3 Codeの画面で始めたセッションが続くのは、コンテナが動いているときだけです
- 変数が入るのは、Claude CodeのBashだけです。T3 Codeの端末とgitのボタンには入りません
- **値は、コンテナの中のClaude Codeから読めます。** Claudeが読んだissueやファイルに隠れた指示（プロンプトインジェクション）からも読めます。どのコンテナにも全部のrepoの値を渡すので、どのrepoのセッションからも読めます。漏れても困らない値を、範囲を一番絞って保存してください
- `PATH`、`GITHUB_TOKEN`、`GIT_*`、`ANTHROPIC_*`のように、action、git、Claude Codeの動きを変える名前は断ります。1つのrepoに50個まで、値は1つ32KiBまでです

詳しくは[docs/03-credentials.md](docs/03-credentials.md)と[docs/04-runs-api.md](docs/04-runs-api.md)にあります。

### 外部のMCPのサーバ

`/action`の画面の「MCP のサーバ」で、コンテナのClaude Codeが使うリモートのMCPのサーバを足せます。つなぎ方は2つあります。

- **トークンで入るサーバ**: 名前、`https`のURL、トークンを入れて「足す」を押します。GitHubのサーバ（`https://api.githubcopilot.com/mcp/`）で試しました
- **ログインするサーバ**: 「Notion をつなぐ」を押すと、Notionの画面に移ります。許可すると`/action`に戻ります。ほかのサービスは、名前とURLを入れ、トークンを空にして「つなぐ」を押します。試したのは手元の偽のサービスだけで、本物のNotionではまだ試していません
- **IDとsecretを貼るサービス**: Google Workspaceのように、actionの登録を受けないサービスです。サービスの側でOAuthのクライアントを作り、そのIDとsecretを貼ってからログインします。「Gmail をつなぐ」を押すと、Googleでクライアントを作る手順と、クライアントに入れる戻り先のURLが出ます。2つ目からは「別の Gmail のアカウントをつなぐ」を押し、`gmail-work`のように、どのアカウントか分かる名前を付けます。前に貼ったクライアントをそのまま使えるので、IDとsecretは貼り直しません。1つのクライアントで複数のアカウントをつなぐには、Googleの側でPersonal modeでない作り方をします。作り方は、画面に2つ出ます。このボタンのURLは、送る道具の無い`/mcp/v1self`で、求めるのはメールを読む権限（`gmail.readonly`）だけです。ほかのURLを手で入れると、サーバが挙げる権限を全部求めます。ほかのサービスでは、「つなぐ」を押して登録を受けないと分かったときに、同じ欄が出ます。secretは暗号化して預かり、つなぎ直すときに貼り直す必要はありません。試したのは手元の偽のサービスだけで、本物のGmailではまだ試していません

どちらも、次のとおりに動きます。


- トークンはコンテナに入れません。Claude CodeはWorkerに送り、Workerがトークンを付けてサーバを呼びます
- ログインは、使うときにWorkerが更新します。切れると画面に「つなぎ直す」が出ます。「削除」を押すと、サービスにもログインの取り消しを送ります
- はじめは、サーバが読むだけと示した道具だけを許します。「道具を選ぶ」で変えられます。Claude Codeはissueなど他人の書いた文も読むので、書く道具は要るものだけを許してください
- APIのrunが動いている間は、そのrunを動かすコンテナの会話は、「API の run にも許す」を選んだサーバだけを使えます。runは専用のコンテナで動くので、画面の会話はふだんこの制限を受けません。はじめは1つも選ばれていません
- 「最近の呼び出し」に、直近100件のサーバ、道具、時刻、結果の大きさが出ます。引数と結果の中身は残しません

サーバを足す前に始めた会話からは使えません。新しい会話を始めてください。詳しくは[docs/07-mcp-gateway.md](docs/07-mcp-gateway.md)にあります。

### 設定のチャット

`/action`の「設定のチャットを開く」を押すと、設定のための会話が開きます。「いま何分で止まる？」「GitHubのMCPで許している道具は？」のように書くと、Claude Codeがいまの値を読んで答えます。「放置で止まるまでを20分にして」のように頼むと、変更の案を作ります。

- 読めるのは、止まるまでの時間などの上限、既定のモデル、MCPのサーバと許した道具、保存してある鍵とトークンの種類です。鍵とトークンの値は読めません
- 頼める変更は、上限、既定のモデル、登録してあるMCPのサーバの道具の許可です。チャットは案を作るだけで、設定は変えません。会話に出たリンクか`/action`の「承認を待つ変更」から画面を開き、今の値と変更後の値を見て「承認して変える」を押すと変わります。案は10分で無効になります
- 上限をチャットから上げられるのは、設定ファイルの値の2倍までです。それより上げるときは、`/action`の「コンテナの設定」で入れてください
- 鍵とトークンの入力、MCPのサーバの追加と削除、repoの環境変数は、チャットからは変えられません。`/action`の欄で行います
- 鍵とトークンは、チャットに貼らないでください。チャットは値を預かれず、貼った値は会話の記録に残ります。入れるのは`/action`の欄です
- 設定のチャットは専用のコンテナで動きます。設定の道具は、このコンテナの会話だけが使えます。ほかの会話とAPIのrunからは使えません
- 専用のコンテナも、同時に動かせる台数と月の時間に数えます。使わなければ、ほかの会話と同じ時間で止まります
- このコンテナには、外部のMCPのサーバ、GitHubのトークン、repoの環境変数を渡しません。repoの作業は、ふだんの会話で頼んでください

詳しくは[docs/11-settings-chat.md](docs/11-settings-chat.md)にあります。

### APIでissueを直す

`POST /api/runs`にissueの番号を送ると、コンテナのClaude Codeがそのissueを直し、本文に`Closes #N`を書いたPRを出します。ブラウザは要りません。PRのマージは自分でします。詳しくは[docs/04-runs-api.md](docs/04-runs-api.md)にあります。

最初に1回だけ用意します。

1. actionの画面の「API トークン」でトークンを作ります。runを起こしてよいrepoを`owner/repo`、`owner/*`、`*`で並べます。issueに無い文（`text`）を送るときだけ「文を受ける」を選びます。値は`yon_`で始まり、作った直後に1回だけ表示されます
2. Zero Trustのダッシュボードで、Access > Service credentialsからサービストークンを作り、Client IDとClient Secretを控えます
3. Access > Applicationsで、自分のホスト名にself-hostedのアプリを足します。パスは`api/runs`と`api/runs/*`の2つです。方針は1つで、アクションを**Service Auth**にし、そのサービストークンだけを入れます。ホスト名全体のアプリはそのままにします
4. 新しいアプリのAUDを`action.config.json`の`access.runsAud`に書き、もう一度`bun run setup`を流します

サービストークンで通れるのは`/api/runs`だけです。画面とT3 Codeを含むほかの道は、Workerが断ります。

APIトークンとサービストークンの組を持つ人は、許したrepoで、預けたGitHubのトークンとClaudeの鍵を使ってClaude Codeを動かせます。コンテナの歯止めには回り道があります。組が漏れたときは、GitHubのトークンが漏れたときと同じに扱ってください。許すrepoで絞れるのは、runを起こすrepoだけです。runの専用のコンテナからの書き込みは、runのrepoだけに絞ります。範囲の外のrepoと、「文を受ける」を選んでいないトークンからの`text`は、403で断ります。どちらも、後から画面の「範囲」で変えられます。

```sh
curl -X POST https://<自分のホスト>/api/runs \
  -H "CF-Access-Client-Id: $CLIENT_ID" -H "CF-Access-Client-Secret: $CLIENT_SECRET" \
  -H "Authorization: Bearer $ACTION_TOKEN" \
  -H "Idempotency-Key: owner-repo-12" \
  -H "content-type: application/json" \
  -d '{"repo":"owner/repo","issue":12}'
# 202 {"run":{"id":"r_…","state":"queued","branch":"action/issue-12-…",…}}

curl https://<自分のホスト>/api/runs/r_… -H …   # state、threadUrl、prUrl、error
curl -X POST https://<自分のホスト>/api/runs/r_…/cancel -H …
curl "https://<自分のホスト>/api/runs?state=failed&source=ci" -H …
```

本文は`{"repo","issue"}`か`{"url":"https://github.com/owner/repo/issues/12"}`です。`source`（絞り込みに使う短い名前）と`model`も書けます。`model`を省くと、`/action`の「既定のモデル」で選んだモデルを使います。選んでいなければClaude Opus 5.5（`claude-opus-5-5`）です。同じ既定は、T3 Codeの画面で新しく始める会話にも使います。T3 Codeの設定で既定のモデルを自分で選んでいれば、そちらが優先です。選び直してもコンテナは止まらず、次に始める会話から使います。同じ`Idempotency-Key`を送り直すと、同じrunが返ります。動いているrunがあるissueをもう一度送ると409です。

エラーは`{"error":"…","code":"run_exists"}`の形で返ります。プログラムでは、変わらない`code`を見てください。`error`は人が読む文で、`Accept-Language`の一番の言語が日本語のときは日本語になります。失敗したrunの`error`にも、`kind`と`message`と一緒に`code`が入ります。Claudeが質問したまま止まったrun（`needs-input`）では、聞かれていたことが`error.questions`に入ります。答えは`POST /api/runs/:id/messages`で返せます。

止まっているコンテナは起動します。APIだけで起動したコンテナは、runが終わって3分で止まります。1件は30分までで、送るターンは3回までです。最初の依頼、Claudeが質問したときの答え1回、PRが出ないときの催促1回です。runが失敗したときは、actionがissueに失敗の種類を1回書きます。人が止めたものと中止したものには書きません。同時に動くのは2件で、残りは20件まで順番を待ちます。

Claudeを使わずに命令を走らせるときは、代わりに`{"repo":"owner/repo","task":"report"}`を送ります。命令は、repoの既定のブランチの`.action/tasks.json`に書きます。決めるのは、そのブランチにpushできる人だけです。actionは、受け付けたときの先頭のcommitでファイルを読み、そのcommitの命令をコンテナで1回走らせます。終了コードが0ならrunは`done`、ほかは`failed`で、`error.kind`は`exit`になります。会話もPRも作らず、issueにも書きません。`GET /api/runs/:id`は出力の末尾16KiBを返します。命令に渡したrepoの環境変数の値は`[redacted]`に替えます。詳しくは[docs/04-runs-api.md](docs/04-runs-api.md)の「決まった命令の run」にあります。

runは、会話ごとに専用のコンテナで動きます。1台は画面のために空けておくので、同時に動くrunのコンテナは`limits.containers`より1つ少ない数までです。既定の2なら1台です。前の版で画面のコンテナで始めたセッションの続きは、画面のコンテナで動きます。空きが無ければ、空くまで待ちます。専用のコンテナのセッションは、`/action`の履歴から開けます。止まっていれば、開くときにそのコンテナを起こします。台数の上限に当たると起こさず、理由を出します。人が開いたコンテナは、画面の会話と同じく、しばらく使わないと止まります。続きはAPIでも頼めます。画面の会話の中で足したClaude Codeの設定、skill、pluginは、専用のコンテナにも写ります。会話の記録、ログイン、`settings.json`の`env`は写りません（[docs/03-credentials.md](docs/03-credentials.md)）。費用は動いている台数だけかかります。月の時間の上限（`limits.monthlyHours`）は、全部のコンテナの合計に掛かります。

| 設定 | 既定 | 意味 |
| --- | --- | --- |
| `access.runsAud` | なし | `/api/runs`のAccessアプリのAUD。無ければ、ログインできる人だけが`/api/runs`に届きます |
| `access.mcpAud` | なし | `/api/mcp`のAccessアプリのAUD。無ければ`/api/mcp`は誰も通しません |
| `limits.parallelRuns` | `2` | 同時に動かすrunの数。1〜4 |
| `limits.runMinutes` | `30` | 1件の上限 |

Claudeの利用上限（429、overloaded、hit your limit）に当たったら、やり直しません。runにリセットの時刻を書き、その時刻まで新しいrunを断ります。断るのは長くて6時間で、時刻を読めなければ1時間です。Claudeの認証の情報を保存し直すか消すと、すぐに受け付けます。断るときの429には、送り直せるまでの秒数が`Retry-After`に入ります。認証と権限のエラーは1回で止めます。ほかのエラーは、1分、2分、4分の間をあけて3回までやり直します。

issueの本文とコメントは、そのissueに書ける人なら誰でも書けます。Claudeに渡すのは、持ち主、組織のメンバー、協力者（OWNER、MEMBER、COLLABORATOR）が書いた文だけで、ほかの人が立てたissueは題だけを渡します。渡す文にも、信用できない入力として印を付けます。Claude Codeは、既定のブランチへのpush、force push、ブランチの削除、PRのマージ、トークンの表示も止められます。この確かめはClaudeが走らせるコマンドを見るだけで、回り道があります。GitHubのブランチの保護かrulesetも使ってください。

#### ラベルからrunを頼む

issueにラベル`action`を付けると、そのissueの番号を送るGitHub Actionsのworkflowです。

```yaml
on:
  issues:
    types: [labeled]
jobs:
  run:
    if: github.event.label.name == 'action'
    runs-on: ubuntu-latest
    steps:
      - run: |
          curl -sf -X POST "https://${{ vars.ACTION_HOST }}/api/runs" \
            -H "CF-Access-Client-Id: ${{ secrets.ACTION_CLIENT_ID }}" \
            -H "CF-Access-Client-Secret: ${{ secrets.ACTION_CLIENT_SECRET }}" \
            -H "Authorization: Bearer ${{ secrets.ACTION_TOKEN }}" \
            -H "Idempotency-Key: ${{ github.repository }}-${{ github.event.issue.number }}-${{ github.run_id }}" \
            -H "content-type: application/json" \
            -d '{"repo":"${{ github.repository }}","issue":${{ github.event.issue.number }},"source":"label"}'
```

issueを立てる観測のボットのような自分のサービスからも、`"source":"observation"`を付けて同じように呼べます。あとで`?source=observation`でそのrunだけを一覧できます。

### PRへの直しを頼む

PRを出したセッションに、続きを頼めます。頼むたびに新しいrunになります。

```sh
curl -X POST https://<自分のホスト>/api/runs -H … -d '{"repo":"owner/repo","pr":34,"text":"テストを足して"}'
curl -X POST https://<自分のホスト>/api/runs -H … -d '{"repo":"owner/repo","pr":34}'   # レビューの指摘と落ちたCIを直す
curl -X POST https://<自分のホスト>/api/runs/r_…/messages -H … -d '{"text":"READMEも直して"}'
```

- `text`を省くと、解決していないレビューのスレッド、最後のコミットより後のレビューとコメント、落ちたチェックを読み、信用できない入力としてClaudeに渡します。レビューとコメントは持ち主、組織のメンバー、協力者のものだけで、forkのPRのチェックは渡しません
- そのPRを出したセッションが無ければ404です。PRのブランチから新しく始めるときは`"new": true`を付けます
- マージ済みか閉じたPRでは、最新の既定のブランチから新しいブランチを切り、新しいPRを出すようClaudeに伝えます
- 動いているセッションへの依頼は、順番を待ちます

詳しくは[docs/05-history.md](docs/05-history.md)にあります。

### ClaudeからMCPで使う

同じrunを、リモートのMCPサーバ`https://<自分のホスト>/api/mcp`からも使えます。道具は`create_run`、`list_runs`、`get_run`、`cancel_run`の4つです。claude.ai、Claudeのスマホのアプリ、Claude Codeからrunを頼めます。OAuthのサーバはCloudflare Accessなので、つなげるのはAccessの方針に入れた人だけです。ヘッダでつなぐ形は、Claude Codeで確かめました。claude.aiとスマホのアプリからつなぐことは、まだ試していません。読むだけの道具も3つあります。`list_sessions`と`get_session`は過去のセッションの題、repo、ブランチ、状態、PR、つながるrunを返し、会話の本文は返しません。`get_status`は、コンテナが動いているか、次に止まる時刻、今月のコンテナの時間、順番待ちのrun、Claudeの利用上限を返します。詳しくは[docs/06-mcp.md](docs/06-mcp.md)にあります。

最初に1回だけ用意します。

1. Zero TrustのダッシュボードのAccess > Applicationsで、自分のホスト名にself-hostedのアプリを足します。パスは`api/mcp`です。方針はアクションを**Allow**にし、自分のメールアドレスだけを入れます。ほかのアプリはそのままにします
2. そのアプリのAdvanced settingsで**Managed OAuth**を有効にします。Claude Codeのために**Allow localhost clients**と**Allow loopback clients**も有効にし、Allowed redirect URIsに`https://claude.ai/api/mcp/auth_callback`と`https://claude.com/api/mcp/auth_callback`を足します
3. アプリのAUDを`action.config.json`の`access.mcpAud`に書き、もう一度`bun run setup`を流します。それまで`/api/mcp`は誰も通しません

**claude.aiとスマホのアプリ**では、claude.aiのSettings > Connectorsでカスタムコネクタを足し、URLに`https://<自分のホスト>/api/mcp`を入れ、接続してログインします。OAuthのclient IDとsecretは空のままにします。

**Claude Codeでブラウザからログインする**とき

```sh
claude mcp add --transport http action https://<自分のホスト>/api/mcp
# そのあと Claude Code の中で /mcp を開き、ログインする
```

**Claude Codeでブラウザを使わず、ヘッダでつなぐ**ときは、アプリにアクションが**Service Auth**の方針をもう1つ足してサービストークンを入れ、actionの画面でAPIトークンを作ります。

```sh
claude mcp add --transport http action https://<自分のホスト>/api/mcp \
  --header "CF-Access-Client-Id: $CLIENT_ID" --header "CF-Access-Client-Secret: $CLIENT_SECRET" \
  --header "Authorization: Bearer $ACTION_TOKEN"
```

この値はClaude Codeの設定ファイルに保存されます。先にAccessが断るので、APIトークンだけではつながりません。

## 設定

`bun run setup`が`action.config.json`を作ります。書き換えたら、もう一度`bun run setup`を流すと反映されます。秘密の値は入らず、Gitは無視します。

| キー | 既定 | 意味 |
| --- | --- | --- |
| `name` | `action` | Workerの名前。導入した後は変えないでください |
| `accountId` | setupが入れる | Cloudflareのアカウント |
| `domain` | なし | 独自のホスト名 |
| `workersSubdomain` | setupが入れる | `.workers.dev`の前の部分 |
| `access.teamDomain`、`access.aud` | setupが入れる | Accessのチームとアプリ。無いときは、Workerが全部の要求を断ります |
| `limits.monthlyHours` | `40` | 1か月（UTC）のコンテナの時間。届くと止まり、その月は起動しません |
| `limits.sessionHours` | `6` | 1回に続けて動かせる時間 |
| `limits.idleMinutes` | `15` | 動いているターンが無いときに、止まるまでの分 |
| `limits.containers` | `2` | 同時に動かすコンテナの数。最小は2です。1台は画面で使い、APIのrunと、プロジェクトの無い会話から始めたセッションは、専用のコンテナで動きます。1と書いてあると`bun run setup`が断るので、行を消すか2以上にしてください。画面からは変えません |
| `instanceType` | `standard-1` | [コンテナの大きさ](https://developers.cloudflare.com/containers/pricing/) |
| `disabled` | `false` | `true`にすると起動を断り、動いているコンテナも止めます |
| `names.bucket`、`names.container`、`names.sandboxClass` | `name`から決まる | すでに別の名前で作ったものに合わせるときだけ使います。導入した後は変えないでください。`names.sandboxClass`が無いときは、`bun run setup`が書き足します。後の版で既定が変わっても、クラスの名前が変わらないようにするためです |

ログインできる人は、このファイルにはありません。Zero TrustのダッシュボードのAccessで、導入の名前が付いたアプリを開いて変えてください。

### 画面から上限を変える

`/action`の「コンテナの設定」を開くと、デプロイし直さずに上限を変えられます。変えられるのは、画面にログインした人だけです。APIトークンと、`/api/runs`のAccessアプリからは変えられません。

| 設定 | 設定ファイルの項目 | 画面で選べる範囲 |
| --- | --- | --- |
| 1か月のコンテナの時間 | `limits.monthlyHours` | 1〜744（31日×24時間） |
| 1回に続けて動かせる時間 | `limits.sessionHours` | 0.5〜24 |
| ターンが無いときに止まるまでの分 | `limits.idleMinutes` | 1〜240 |
| APIだけで起こしたときに止まるまでの分 | なし（`3`） | 1〜60 |
| APIのrunの同時の本数 | `limits.parallelRuns` | 1〜4 |
| run 1件の時間の上限（分） | `limits.runMinutes` | 5〜360 |

- 画面で保存した値を、設定ファイルの値より先に使います。「設定ファイルの値に戻す」で画面の値を消します。設定ファイルと同じ値は保存しないので、後で設定ファイルを変えればそちらが効きます
- 範囲の外の値は、直さずに理由を出して断ります
- 保存した値は1分以内に効き、動いているコンテナは起動し直しません。下げた上限をもう超えていれば、次の見回りで止まります。動いているAPIのrunは止めません。同時の本数を下げると次のrunを待たせ、runの時間を下げると、もう超えているrunは時間切れにします。今月使った時間は消えません
- 画面には、その時間を1か月で使い切ったときと、1回分の最大の費用を出します
- `disabled`と`instanceType`は設定ファイルにだけ置きます。大きさは起動のときには選べません。Voidがアプリを組むときに固定するためです。画面には、いまの大きさと1時間あたりの費用を出します

## 費用

2026年12月の[コンテナ](https://developers.cloudflare.com/containers/pricing/)と[Workers](https://developers.cloudflare.com/workers/platform/pricing/)の単価から計算した見積もりです。実際の請求額ではありません。

仮定は3つあります。大きさは`standard-1`（1/2 vCPU、4GiB、8GB）、CPUは動いている間ずっと使い切る、プランに含まれる分をほかのアプリが使わない、です。

| 1か月のコンテナの時間 | Workers Paidの5ドルに足される額 |
| --- | --- |
| 10時間 | 0.14ドル |
| 20時間 | 0.77ドル |
| 40時間（既定の上限） | 2.24ドル |

- 動いている1時間あたりの上限は0.074ドルです。内訳は、メモリ0.036ドル、CPU最大0.036ドル、ディスク0.002ドルです。CPUは使った分だけ課金されるので、実際はこれより安くなります。止まっている間はかかりません
- Workers Paidには、毎月25GiB時のメモリ、375 vCPU分、200GB時のディスクが含まれます。同じアカウントのほかのアプリが使い切っていると、1時間ごとに最大0.074ドルかかります
- 退避は新しい3つを残します。手元の例では1つ約10MBでした。R2には月10GBの無料枠があります
- Workerの要求とDurable Objectの時間は、1人で使うなら含まれる分に収まります。手元の導入では、2026年12月の11日間で、Workerの要求が約16,000件、Durable Objectの要求が約46,000件、Durable Objectの時間が少なくとも約21,500GB-sでした。1か月に含まれる分は、順に1,000万件、100万件、400,000GB-sです。Cloudflareの呼び出しの記録から数えた値で、請求の値ではありません
- Durable Objectは、コンテナが動いている間と、止めた後の約15分、メモリに残って時間を数えます。Voidの`sandbox.run()`が、コマンドの戻り値を放さないためです
- Claudeの利用料は、Anthropicから別に請求されます

上限が効くのは、このアプリの分だけです。Cloudflareには支出を止める上限が無いので、ダッシュボードで予算の通知も設定してください。

## 安全の注意

- **既定で閉じています。** Accessの値が無いときと、ログインのトークンが無い、期限切れ、偽物、別のアプリ向けのどれかのときは、Workerが要求を断り、何も渡しません。`bun run check`で、ログインしていない要求が断られることを外から確かめられます
- **AccessはWorkerではなくホスト名に付けています。** Worker単位のAccessは、T3 Codeが使うWebSocketに対応していません。手で別のルートやドメインを足してもWorkerが断りますが、そこにもAccessを付けてください
- **Claude Codeは、コンテナの中でどんなコマンドも実行できます。** インターネットのどこへでも通信できます。画面で保存したClaudeの鍵とGitHubのトークンの値は読めませんが、それを使って、Claudeを呼ぶことと、トークンの権限でGitHubを操作することはできます。キーには支出の上限を付け、トークンは要るリポジトリだけに絞ってください
- **コンテナの中にある値は、中で動くAIから読めます。** repoごとの環境変数の値と、コンテナの中で自分でログインしたときの情報が、これに当たります。CodexとAntigravity CLI（agy）のログインの情報も、コンテナの中のファイルに置かれます。actionはClaude Codeがそのファイルを読むのを止めますが、コマンドを見るだけなので、APIのrunで信用できないissueを読むClaude Codeからも読めます。Codexとagyは、どんなコマンドでも読めます
- **Codexとagyの会話に付く歯止めは、Claude Codeより少なくなります。** どちらも、Claude Codeと同じく、どんなコマンドも実行できます。付くのはgitのhookと、`gh`と`git`と`t3`のラッパーです。既定のブランチへのpush、force push、ブランチの削除、hookを飛ばすpush（`git push --no-verify`など）、`gh`でのPRのマージとトークンの表示、`t3`でのセッションやpairingのトークンの作成（`t3 auth session issue`や`t3 pair`）とサーバーの起動（このトークンは、画面と同じようにT3 Codeのサーバーを動かせます）を止めます。`t3`のラッパーは、`t3 thread`や`t3 project`のように作業に要る命令と、読むだけの命令だけ通します。Codexの会話では、T3 Codeの道具でPRをマージする操作も止めます。道具を使う前の検査、外部のMCPのサーバ、repoごとの環境変数の読み込み、チャットからのrepoの選択は、Claude Codeだけのものです。Cloudflareの上で確かめたのは、T3 Codeの権限がFull accessの会話と、CodexのSupervisedの会話で承認したコマンドです。CodexのAutoとAuto-accept editsは、手元のDockerだけで確かめました。agyのFull access以外では確かめていません
- **hookとラッパーには回り道があります。** 本物の`git`、`gh`、`t3`のバイナリを直に呼ぶと、ラッパーを通りません。gitが自分で起こすシェル（`git rebase --exec`など）の中の`git`も同じです。`t3 auth session issue`は、`~/.t3/userdata/secrets/`の下のローカルの鍵で署名します。この鍵はコンテナの中のどのプロセスも読めるので、AIはCLIを通さずにトークンを作ることもできます。agyでは、T3 Codeの道具でPRをマージする操作を、actionは止めません。使うリポジトリには、GitHubのブランチの保護かrulesetを付けてください。ただし、T3 Codeのセッションのトークンでできること（スレッドの起動やterminal）は、GitHubの外なので、これでは止まりません
- Codexとagyは、T3 Codeの画面の会話だけで使います。API、ラベル、MCPから頼むrunは、Claude Codeで動きます
- 認証情報とrepoごとの環境変数は、マスター鍵で暗号化してから保存します。退避は、それぞれ別の鍵で暗号化します。あなたのCloudflareアカウントにWorkerをデプロイできる人は、どちらも取り出せます
- `~/.config/action/`は秘密として扱ってください。マスター鍵とデプロイ用のトークンが入っています
- 許可したメールの受信箱を読める人は、誰でもログインできます

Cloudflare、Anthropic、T3 Codeの規約は、使う人が守ってください。

安全の問題の報告のしかたは、[SECURITY.ja.md](SECURITY.ja.md)にあります。

## 更新

先に「保存して止める」を押してから、次を流します。

```sh
git pull
bun install
bun run setup
```

動いているコンテナは、止まるまで前のイメージのままです。Durable Objectも、5分ほど前の版のまま動くことがあります。T3 Codeの画面は、Workerが入れ替わるとすぐ新しい版になります。止めずに更新すると、T3 Codeの版が変わったときに、画面とコンテナの版が合わなくなります。

T3 Codeの版が変わった更新では、最初のビルドでT3 Codeのrelease（約200MB）を落とします。落としたものは`~/.cache/action/t3/`に置き、次からはそれを使います。

前の版に戻すときも、先に「保存して止める」を押し、止まってから戻してください。理由は[docs/10](docs/10-containers.md)にあります。

別のコンピューターから更新するときは、`~/.config/action/<名前>/`を写してから、`bun run setup --name <名前>`を流してください。設定の写しもこのディレクトリにあります。

### Yonabeからの更新

このプロジェクトは、前はYonabeという名前でした。今の名前はactionで、小文字で書きます。

次の古い名前は、今も使えます。後の版で読むのをやめるので、更新のときに新しい名前へ移してください。やめる時期は、issueの#113に書きます。

| 古い名前 | 新しい名前 | すること |
| --- | --- | --- |
| 決まった命令を置くrepoの`.yonabe/tasks.json` | `.action/tasks.json` | 既定のブランチでファイルを移します。両方があるときは、新しい方だけを読みます |
| 画面の`/yonabe` | `/action` | しおりを直します。古い道を開くと、新しい道へ移ります |
| OAuthの戻り先`/yonabe/oauth/callback` | `/action/oauth/callback` | client idを自分で貼ったMCPのサービスでは、サービスの側の許可リストに新しい戻り先を足します。足すまで、そのサービスはつなぎ直せません。つないである接続は、そのまま動きます |
| `yonabe.config.json` | `action.config.json` | ファイルの名前を変えます。両方があるときは、新しい方だけを読みます |
| `~/.config/yonabe/<名前>/` | `~/.config/action/<名前>/` | ディレクトリごと移します。移すまでは、古い置き場を使い続けます |
| repoの環境変数に使えない、`YONABE_`で始まる名前 | `ACTION_`で始まる名前も使えません | `ACTION_`で始まる変数があれば、画面と`tasks.json`の`env`の両方で、別の名前に変えます |
| `yonabe/…`という名前のブランチ | `action/…` | 新しいrunは`action/…`へpushします。ブランチの決まりやworkflowの絞り込みで古い接頭辞を見ているものを直します |
| コンテナの中の`yonabe-env`と`yonabe-project` | `action-env`と`action-project` | repoの文書でClaude Codeに古い命令を流すよう書いていれば、直します |
| `~/.cache/yonabe/t3/` | `~/.cache/action/t3/` | 古いディレクトリを消します。次のビルドで、T3 Codeのreleaseをもう一度落とします |

導入のWorker、バケット、コンテナ、Durable Objectのクラスは、今の名前のままです。設定に`names.sandboxClass`が無いときは、`bun run setup`が`YonabeSandbox`を書き足します。導入を作ったときのクラスの名前です。ほかの方法でデプロイしている導入は、更新の前に、設定に`"names": { "sandboxClass": "YonabeSandbox" }`を自分で足してください。`--name`の既定は`action`になりました。設定ファイルの無いディレクトリで流すときは、`--name`に自分の導入の名前を渡してください。名前を決めずに入れた導入の名前は`yonabe`です。渡さないと、setupは`action`という名前の新しい導入を作る計画を出します。

## 消し方

残したい作業は、先にGitのリモートへpushしてください。消した後は戻せません。

```sh
bun run teardown
```

setupが作ったものを一覧にし、名前の入力を求めます。消すのは、IDを記録してある次のものだけです。Workerとその住所とDurable Object、コンテナのアプリとイメージ、R2バケット、Accessのアプリ、サービストークン、手元のファイルです。`bun run teardown --plan`は一覧だけを出します。

`/api/runs`と`/api/mcp`のAccessアプリと、そのために足したサービストークンは、手で作ったものなのでteardownは知らず、残します。Zero Trustのダッシュボードで、Access > ApplicationsとAccess > Service credentialsから消してください。

Workers Paidのプラン、Zero Trustのチーム、One-time PINのログイン方法は残します。同じアカウントのほかのアプリが使うことがあるためです。Workers Paidが要らなくなったら、自分で解約してください。

## 制限

- 1つの導入につき、画面で使うコンテナは1台、作業場所は1つです
- 保存するのは`~/work`、T3 Codeのデータとworktree、`~/.claude`、`~/.codex`（Codexのバイナリ、一時ファイル、ログと、起動のたびにChatGPTのアカウントから取り直すpluginを除く）、`~/.gitconfig`だけです。ほかの場所に入れた道具は、止めると消えます
- コンテナの中の会話と端末では、rootの権限が要る操作はできません。`apt-get install`と、T3 Codeの設定の「Update」でClaude Codeの版を上げる操作は使えません。`npm install -g`は使えます
- Codexのログインは、使ううちに更新されます。古い退避から戻したときなどに切れることがあります。そのときは入り直してください（[docs/09](docs/09-codex-agy.md)）
- 保存するのは、ターンの終わり、長いターンの10分ごと、止めるときです。コンテナが突然落ちると、最後の保存より後の作業は失われます
- 保存のたびに作業場所の全部をまとめるので、大きいリポジトリでは起動と停止が遅くなります。どこまで実用になるかは測っていません
- 古い会話の記録を消さないので、履歴が増えると退避が大きくなり、起動が延びます。1件1MBの合成した会話300件（退避44MB）では、画面が開くまでの中央値が6秒から17秒に延びました（[docs/05-history.md](docs/05-history.md)）
- 決まった版のT3 Codeの内部の作りに頼っています。確かめずに`container/Dockerfile`の版を変えないでください
- Claude Codeがrepoごとの環境変数などの秘密の値を会話に書き出すと、その会話と、暗号化した退避と、R2に置く暗号化した会話の写しに残ります
- 止まった後も、開いたままのT3 Codeの画面は再接続中と出続けます。読み込み直してください
- 次は試していません。Zero Trustやworkers.devを一度も使っていないアカウント、複数のCloudflareアカウントからの選択、setupの中での初めてのCloudflareへのログイン、最初の導入での`--domain`、上の手順でドメインからworkers.devへ戻すこと、WindowsとLinuxからの導入、スマートフォン。また、認証の値をWorkerが付けるいまの作りでは、長いターン、T3 CodeのPRボタン、Git LFSを試していません

## 開発

```sh
bun install
bunx void prepare
bun test
printf 'AGENT_CLOUD_SECRET=%s\nDEV_NO_AUTH=1\n' "$(openssl rand -base64 32)" > .env
bun run dev    # Dockerが要る。Cloudflareには触らない
```

`DEV_NO_AUTH`はlocalhostだけで効き、`.env`はデプロイされません。内部の名前の一部は、最初の名前`agent-cloud`のままです。保存したデータがその名前に頼っているためです。

PRを出す前に、[CONTRIBUTING.ja.md](CONTRIBUTING.ja.md)を読んでください。

## ライセンス

[MIT](LICENSE)です。T3 CodeとClaude Codeには、それぞれのライセンスと規約があります。
