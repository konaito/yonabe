# action

T3 Code（t3）とClaude Codeのコンテナを、VoidのアプリとしてCloudflareで動かす。使う人が自分のCloudflareに入れて1人で使う、セルフホストのOSS。

構成は`README.ja.md`の「構成」、設計と計測値は`docs/`、手元で動かす方法とPRを出す前の確認は`CONTRIBUTING.ja.md`にある。

## 個人の情報を書かない

- 特定の人の値を、コード、台本、試験、スキル、文書、コミットの文、issue、PRのどこにも書かない。メールアドレス、アカウントのID、ドメイン、Accessの値、手元のパス、非公開のrepoの名前、トークンが当たる。例には`example.com`や`me@example.com`を使う。ログと画面の写真も、貼る前に同じものを見る
- 導入ごとの値は`action.config.json`（gitignore済み）に置き、`lib/settings.ts`が`void.config.ts`に渡す
- `test/no-private-values.test.ts`が、gitの追跡するファイルを調べる。自分のドメインのように形で分からない値は、`.private-values`（gitignore済み）に1行に1つ書くと一緒に調べる。書かなければ、形で分かる値しか見つからない。issueとPRの本文は、どの試験も見ない。持ち主の名前を残すのは、`scripts/private-values.ts`の`KEPT`に書いた行だけである
- CIでは、同じ一覧をsecretの`PRIVATE_VALUES`から読む。variableには置かない。variableの値は、Actionsのログにそのまま出る。forkからのPRではsecretが空になり、CIは警告を出して、形で分かる値だけを調べる

## 弱点の書き方

弱点、設計の限界、外から攻撃できないものは、普通のissueに書く。外の人が今すぐ悪用でき、まだ直っていないものだけ、`SECURITY.ja.md`の非公開の報告で扱う。直した後に、経緯と手口を公開する。

## 変えない名前

- `AGENT_CLOUD_SECRET`、鍵を作る文字列、退避の中のファイル名は変えない。変えると、保存した鍵と退避を戻せない（`test/config.test.ts`）。`agent-cloud`は、このプロジェクトの最初の名前である
- `lib/legacy-names.ts`は、製品の名前がYonabeだったときの名前を受ける口である（#113）。外すと決めるまで消さない。古い名前を受ける処理を足すときは、このファイルに置く
- `void.lock.json`は導入ごとの記録である。PRに入れない

## 導入の台本

導入は`bun run setup`、消し方は`bun run teardown`、外からの確認は`bun run check`で行う。setupとteardownは、実際のCloudflareのアカウントを書き換える。試すときは、使っている導入と別の名前を`--name`で付ける。

## 認証の情報

- 決まりは`docs/03-credentials.md`にある。預かるのは、ClaudeのAPIキーかsetup-tokenを1つと、GitHubのトークンをownerごとに1つ。使う人が自分の環境に自分のものを置く前提で、他人のものは預からない
- 値を画面、API、ログ、退避、gitの設定、リモートURLに出さない。コンテナの中で本人がログインしたClaude.aiの情報（`.credentials.json`）は退避しない。Claude Codeに元からあるログインの方法は塞がない
- t3の画面の会話で選べるCodexとAntigravity CLI（agy）は、扱いが別である（`docs/09-codex-agy.md`）。ログインは本人がコンテナの中で行い、止めて起こした後も使えるよう退避に入れる。Workerは値を読まず、要求に付けない。agyのトークンを公式の実行環境の外で使う形（Workerが値を付ける形を含む）にしない。APIのrun、ラベル、MCPのrunはClaude Codeのままにする。Codexとagyの会話に付く歯止めは、gitのhook、`gh`と`git`のラッパー、Codexだけに付く`/etc/codex/requirements.toml`のhookで、見分けは`container/agent-context.sh`が祖先のcodexとagyで行う。Claude Code専用の道具（`action-env`、`action-project`）はCodexとagyからは断る（`scripts/guard-check.sh`）
- GitHubのトークンとClaudeの鍵の値はコンテナに入れない。コンテナには目印だけを置き、GitHubとAnthropicへのHTTPSはWorkerが受けて値を付ける（`lib/egress.ts`、`lib/egress-intercept.ts`、docs/03の「コンテナの外に置く」）。値が入っていないことは`scripts/secret-reach-check.sh`で見る
- Claudeの値を付ける道は`lib/egress.ts`の`CLAUDE_ROUTES`の完全一致だけで、足すときは理由をdocs/03の「Claudeの値を付ける道」に書く
- 目印をコンテナに渡すのは`lib/container.ts`の`applyGitHub`、`startT3`、`startTask`だけにする
- `main`以外の台からGitHubへの要求は、`lib/egress-scope.ts`がその台のrepoに絞る（docs/03の「台のrepoに絞る」）。台とrepoの対応は、台帳が台のidを決めたときに`bindUnitRepo`で書く。新しい種類の台を足すときも、ここで書く。台が送る履歴の行からは決めない

## コンテナと上限

- `getSandbox`を呼ぶのは`lib/container.ts`だけにする。省いた設定が既定値で上書きされるため
- 本番では、`node`のexecもrootと同じcapabilityを持って始まる。t3とその子からは`container/start-t3.sh`が、Workerのコマンドからは`lib/container.ts`の`run()`が外す（docs/03）。手元のDockerはどのexecにも持たせないので、権限が関わる変更は、`scripts/prod-shape.sh`で本番の形を作って試す
- コンテナのコマンドは`run()`だけから流す。`user: "root"`か`hide: "values"`を足すときは、会話が書き換えられるコードを動かさないことを確かめ、docs/03の表と`test/container.test.ts`を直す。repoの中でgitを流すときは`container/repo-git.mjs`を使う。この3つと`container/sandbox-shim.sh`を変えたときは`bun scripts/exec-caps-check.ts <イメージ>`を流す。3で終わった回（`UNVERIFIED`）は、確かめを終えられなかった回なので、通過に数えず流し直す
- repoを開くのはDurable Objectだけで、APIのrunはalarmの中の`lib/run-driver.ts`、画面の「リポジトリを開く」（`openRepo`、`lib/repo-job.ts`）とNo projectの会話は、専用の台のalarmの中の`lib/box.ts`の`linkTick`が開く。`main`でcloneするのは、`main`に置いてあるrunだけである。1台の中ではalarmの中で順に動き、同時にcloneしない
- APIのrunは会話ごとに専用のコンテナで動く（docs/10の「runの台」）。1台は`main`のために空けておくので、`limits.containers`の最小は2である。runの台を起こすのは`durable-objects/workspace.ts`の`dispatchRuns`だけにする。人が台を起こすのは、同じファイルの`openUnit`だけにする（止まった台の画面の「起こす」と、履歴の「開く」。#58。画面の「リポジトリを開く」。#97。No projectの会話から始めるrepoの会話。#63。画面の「設定のチャットを開く」。#8）。コンテナの操作は台が自分のalarmで行い、記録、GitHub、次の手の判断は台帳が行う。`main`で動くrunは、`main`にある会話への続きと、前の版が`main`に並べたものだけである（#96）
- 止める条件（15分、6時間、月40時間、2台）を変えるときは`lib/limits.ts`と`test/limits.test.ts`を一緒に直す
- alarm、タイマー、再試行、ループ、SQLを足すか変えたら、`CONTRIBUTING.ja.md`の「課金が止まらなくなる書き方」を確かめる
- コンテナの歯止め（既定のブランチへのpush、force push、マージ、トークンの表示などを止める）はコマンドを見るだけで、回り道がある。値は読めなくても、中継を通してトークンの権限で操作できる。文書とREADMEでそう書き、GitHubのブランチの保護と、repoを絞ったfine-grainedのトークンを勧める

## APIのrunとMCP

- APIのrun（`POST /api/runs`）の決まりは`lib/runs.ts`、流れと止める条件は`docs/04-runs-api.md`にある。t3のスレッドを起こすのと続きを送るのはCLI、読むのは読むだけのトークンのMCP、止めるのはclaudeのプロセスにTERM。t3のMCPのトークンはfull-accessのスレッドを操作できない
- 決まった命令のrun（`{repo, task}`）は、repoの既定のブランチの`.action/tasks.json`に書いた命令だけを走らせる（docs/04の「決まった命令のrun」）。決まりは`lib/runs.ts`の`parseTasksFile`、コンテナの台本は`container/task.mjs`にある。t3のスレッドを作らず、issueに書かない。Claudeの利用上限で止めるのは`claude`が`true`のtaskだけにする（`usesClaude`）
- 外へ出すMCPは`/api/mcp`（`lib/mcp.ts`、`docs/06-mcp.md`）。ホストの`/mcp`はt3のもの。OAuthはAccessのManaged OAuthに任せ、`/api/mcp`のアプリだけで有効にする。画面と`/api/runs`のアプリで有効にすると、未認証の応答が変わる
- コンテナのclaudeが使う外部のMCPは`lib/mcp-gateway.ts`が中継する（`docs/07-mcp-gateway.md`）。上流のURLとトークンを持つのはWorkerだけで、コンテナには名前と架空のホストだけを置く。届いた本文とヘッダは転送せず、検査した値から組み直す。通すmethodを足すときは、道具の許可リストを通らない口にならないかを見る。runが動いている間は、runに許したサーバだけを通す
- OAuthでログインする外部のMCPは`lib/mcp-sign-in.ts`と`lib/mcp-oauth.ts`が扱う。更新は呼び出しのときだけ、サーバごとに1つずつ行う。同じrefresh tokenを2回送ると、ログインごと取り消すサービスがある

## 設定のチャット

- 決まりは`docs/11-settings-chat.md`にある。設定を読む道具のMCPは、専用の台`settings`のClaude Codeにだけ渡す。台の見分けは`lib/settings-chat.ts`の`isSettingsUnit`の1か所にする
- 設定のMCPの入口は、コンテナの外向きの通信を受ける`middleware/00.egress.ts`だけにする。`routes/`に置かない。要求を出したコンテナが`settings`でなければ、`lib/settings-mcp.ts`と台帳の両方で断る
- 設定の台には、外部のMCP、GitHubのトークンの目印、repoの環境変数、`main`の`~/.claude`の写しを渡さない。台に配るものを足すときは、`settingsPayload`と`unitRead`を直す。run、つなぎ、repoを設定の台に置かない
- 道具は、鍵とトークンの値を返さず、受けない。値を入れるのは`/action`の欄だけにする
- 道具は設定を変えない。変更は案（`lib/settings-change.ts`）にし、変えるのは承認の画面（`routes/action/changes/[id].ts`）のPOSTだけにする。設定のMCPに、案を決める道具を足さない。案には、モデルの書いた文を入れない。フォームの値（`nonce`）は、承認の画面のほかに出さない
- 止める条件を上げる案は、設定ファイルの値の2倍まで（`raiseCaps`）にする。変えるときは`test/settings-change.test.ts`を一緒に直す。案の道具を足すときは、承認のときに検査し直すことと、鍵やトークンを引数に取らないことを確かめる
- `lib/settings-chat.ts`、`lib/settings-mcp.ts`、`lib/settings-change.ts`、`lib/change-page.ts`、`container/project-hook.sh`の設定のチャットの文を変えたときは、`scripts/settings-chat-check.sh`を流す

## No projectの会話からrepoを選ぶ

- 流れ、つなぎの控え、t3の画面に足すスクリプト（`client/chat.js`）は`docs/08-project-link.md`にある。つなぎは`lib/links.ts`、コンテナの道具は`container/projects.mjs`にある
- 頼みを受けるのは入口（`main`）だけにする。`main`以外の台では、t3に渡す`ACTION_ENTRANCE=0`で道具とhookが断り、台の見回りは届いた頼みを`link-refused`として記録して捨てる（docs/08の「台では始めない」、#71）。台の頼みから台を起こすと、#65の台のrepoの範囲を越える
- t3の画面のファイルはコンテナから返さず、WorkerがAssetsから返す（docs/10の「画面をWorkerが返す」）。コンテナへ中継するのは`lib/t3-client.ts`の`isServerPath`の道だけで、答えにはCSPのsandboxを足す。t3の版を上げるときは、`bun scripts/t3-client.ts update`で`container/t3-client.json`を作り直し、サーバの道を測り直す
- t3の版を上げるときは`scripts/project-link-check.sh`、`scripts/chat-check.sh`、`scripts/codex-hook-check.sh`、`scripts/routing-check.sh`、`scripts/turn-time-check.sh`、`scripts/settled-check.sh`、`bun scripts/transcript-check.ts`、`scripts/transcript-read-check.sh`を流す。Codexの版を上げるときは`scripts/codex-hook-check.sh`を流す。`client/chat.js`を変えたときは`scripts/chat-check.sh`を流す
- 画面、`/ws`、APIをどのコンテナへ送るかは`lib/routing.ts`が決め、`lib/relay.ts`が`routes/[...path].ts`から中継する（docs/10の「画面の振り分け」）。t3より先に動くスクリプト（`client/environment.js`）が、WebSocketとfetchにenvironmentIdを付ける。台帳の`environments`に`main`以外の台が無い導入では振り分けず、応答も変えない。例外は、`main`が止まっていて、名指しした会話の写しがあるときだけで、写しの画面へ移す（docs/10の「止まっている会話を読む」）。中継は止まった台を起こさない。`lib/routing.ts`、`lib/relay.ts`、`lib/t3-client.ts`、`client/environment.js`、`lib/unit-page.ts`、`client/unit.js`を変えたときは`scripts/routing-check.sh`を流す。`lib/relay.ts`、`lib/transcript-view.ts`、`client/transcript.js`を変えたときは`scripts/transcript-read-check.sh`を流す

## 文と文書

- 画面とエラーの文は`lib/messages.ts`に英語と日本語の組で足す。Durable Objectとlibは文でなく`msg(code)`を返し、文にするのはroutesと画面だけ。`code`はAPIの一部なので変えない。actionがコンテナの中に出す文、actionがissueに書くコメント、Claudeへの依頼の文は英語だけにする（`test/messages.test.ts`）
- Claude Codeなどのエージェントが読む英語の文では、製品を`the action app`、`/action`の画面を`the action page`と書く。文の頭に付ける名前は`action app: `にする。名前だけの`action`は普通の語に読める（#122）。hookの文、コンテナの台本が出す文、MCPの道具の説明と答え、issueのコメント、Claudeへの依頼の文が当たる。道具の名前（`action-env`）、道（`/action`）、モデルに書かせるリンクの表示（`[action](/action)`）は変えない。`lib/messages.ts`と`lib/access.ts`は人に見せる文なので、同じ試験は見ない
- README、SECURITY、CONTRIBUTINGは英語と日本語の組で置く。片方を直したら、もう片方も同じ中身に直す
- このrepoのissueとPRは、持ち主の側では日本語で書く。外の人のissueとPRは、英語でも日本語でもよい

## 確かめ方

- PRを出す前に`CONTRIBUTING.ja.md`のコマンドを流す
- 画面の確認は`.claude/skills/verify-action`を使う。終わったら必ずコンテナを止め、`scripts/cf-instance.sh`で、同じ`started_at`の行が`failed`か`stopped`に変わったことを見る
