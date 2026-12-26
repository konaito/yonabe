# ClaudeとGitHubの認証の情報

起動の画面から入れるClaudeとGitHubの認証の情報を、どこに置き、誰に渡し、何が残らないかをまとめる。確かめ方は「実際に試した」「文書かソースで読んだ」「未確認」に分けて書く。

actionは、使う人が自分のCloudflareに入れて1人で使う。ここでいう「預かる」は、使う人が自分のCloudflareに置くという意味である。

## 受けるもの

| 入れるもの | 頭の文字列 | コンテナへの渡し方 |
| --- | --- | --- |
| Claude ConsoleのAPIキー | `sk-ant-api…`、`sk-ant-usr…` | t3の環境変数`ANTHROPIC_API_KEY` |
| `claude setup-token`のトークン | `sk-ant-oat…` | t3の環境変数`CLAUDE_CODE_OAUTH_TOKEN` |
| GitHubのclassic token | `ghp_…` | ファイル |
| GitHubのfine-grained token | `github_pat_…` | ファイル |
| `gh auth token`の値 | `gho_…` | ファイル。classicと同じ扱い |
| repoごとの環境変数 | 決まりなし | ファイル。値そのものを置く（「repoごとの環境変数」） |
| 外部のMCPの固定のトークン | 決まりなし | 渡さない。Workerが中継するときに付ける |
| 外部のMCPのOAuthのaccess token | 決まりなし | 渡さない。Workerが中継するときに付ける |
| 外部のMCPのOAuthのrefresh token | 決まりなし | 渡さない。Workerがログインの更新と取り消しに使う |
| 外部のMCPのOAuthのclient secret | 決まりなし | 渡さない。Workerがトークンの交換、更新、取り消しに使う |

access tokenとrefresh tokenは、人が入れるのではなく、画面の「つなぐ」でログインしたときにサービスから受け取る。client secretは、サービスが登録のときに出したものか、Gmailのように持ち主がサービスの側でクライアントを作り、画面に貼ったものである。貼ったsecretも、画面、API、ログ、コンテナに出さない。つなぎ直すときは前の値を使うので、貼り直さない。同じサービスの別のアカウントをつなぐときは、前に貼ったIDとsecretをDurable Objectの中で写せる。画面で「削除」を押すと、そのサーバの3つの値がDurable Objectから消え、サービスにもログインの取り消しを送る。取り消せなかったときは画面に出るので、サービスの画面で外す。外部のMCPの扱いは[docs/07](07-mcp-gateway.md)にある。

どれもAES-GCMで暗号化してDurable Objectに置く。鍵の元はVoidのsecret（`AGENT_CLOUD_SECRET`）で、用途ごとに別の鍵を導く。画面とAPIが返すのは、種類、保存した時刻、GitHubのownerと持ち主の名前だけである。外部のMCPでは、登録の名前、URL、道具の一覧、ログインの状態なども返すが、トークンとclient secretは返さない。

## Claude

- 保存できるのは1つだけである。入れ直すと置き換わり、動いているコンテナは止まる。種類によって、コンテナに渡す環境変数の名前が変わるためである
- コンテナに渡すのは値ではなく、種類に合わせた目印である。値はWorkerが要求ごとに付ける（「コンテナの外に置く」の節）
- 2つの環境変数を同時に渡すことはない。Claude Codeは`ANTHROPIC_API_KEY`を`CLAUDE_CODE_OAUTH_TOKEN`より先に使う（[Authentication precedence](https://code.claude.com/docs/en/authentication)）
- APIキーは、課金されない`GET /v1/models`が200を返したときだけ保存する
- setup-tokenは、形だけを見て保存する。単独で確かめる方法が公式の文書に無いためである。動くかは最初のターンで分かる
- setup-tokenは、Claudeの有料プランの人が自分の端末で`claude setup-token`を実行して作る。期限は1年である（[Generate a long-lived token](https://code.claude.com/docs/en/authentication)）

偽のsetup-tokenを入れて、手元のコンテナで試した結果は次のとおり。

| 見たもの | 結果 |
| --- | --- |
| t3のプロセスの環境変数の名前 | `CLAUDE_CODE_OAUTH_TOKEN`だけがあり、`ANTHROPIC_API_KEY`は無い |
| t3の設定のProviders | 「Authenticated」と出る。偽のトークンでも出るので、この表示は動く証拠にならない |
| `claude auth status --text` | `Auth token: CLAUDE_CODE_OAUTH_TOKEN` |
| ターン | Anthropicまで届き、`401 OAuth access token is invalid.`で失敗した |

本物のsetup-tokenでは、2026-12-16に本番で、issueからPRを出すrunと、PRの直しのrunが終わった（「コンテナの外に置く」の「本番で確かめたこと」）。長いターンは見ていない。

### Anthropicの規約との関係

[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)には、次の2つが書いてある。

- "developers may not collect, store, or intermediate Claude.ai credentials or session tokens"
- "Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription"

actionは、使う人が自分のCloudflareに自分のトークンを置く形なので、作者も第三者もトークンに触れない。この形が1つ目の文に当たらないというのは、このプロジェクトの解釈である。Anthropicには確かめていない。他人のトークンを預かるサービスとして動かしてはいけない。

setup-tokenの値は、Claude Codeが作った要求に、Workerが`Authorization`として付けて送る（「コンテナの外に置く」の節）。要求の中身は変えず、変わるのは値の置き場と経路だけである。これが規約に当たらないというのも、このプロジェクトの判断で、Anthropicには確かめていない。

Claude Codeのバイナリには手を加えず、元からあるログインの方法も塞がない。コンテナの中で自分でClaude.aiにログインした情報（`.credentials.json`など）は、退避に入れない。CodexとAntigravity CLIのログインは扱いが違い、退避に入れる（「CodexとAntigravity CLIのログイン」の節）。

## GitHub

### 2つの入れ方

| | 1本で全部のorganization（classic） | ownerごとに絞る（fine-grained） |
| --- | --- | --- |
| 扱えるrepo | 自分が入れる全部のrepo | 1本につき1つのowner（個人かorganization）の、選んだrepo |
| 要る権限 | スコープ`repo` | ContentsとPull requestsの読み書き、Metadataの読み |
| `.github/workflows`を変えるpush | スコープ`workflow`も要る | Workflowsの書き込みも要る |
| 入れる本数 | 1本 | ownerの数だけ |
| T3 CodeのPRボタン | どのrepoでも使える | 既定のトークンのownerのrepoだけで使える |

- `repo`は"full access to public and private repositories including read and write access to code"である（[Scopes for OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)）。mainへのpushも、PRのマージもできる。PRまでで止める仕組みはactionには無い。止めたいときは、GitHubのrulesetかブランチの保護を使う
- `workflow`のスコープが無くても、同じパスと同じ中身のファイルが別のブランチにあればpushできる（同じ文書）
- 画面のリンクは、要るスコープと権限を選んだ状態でGitHubの作る画面を開く。fine-grainedの引数は[公式の文書](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)にある。classicの`?scopes=`は引数の一覧としては載っていないが、GitHubの[Container registryの文書](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)が同じ形のリンクを案内している
- fine-grainedは、招かれているだけの他人のrepoと、自分がメンバーでない公開repoへの書き込みには使えない（[公式の文書](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)）。この場合はclassicを使う

### どのrepoにどのトークンを使うか

決まりは`lib/github-tokens.ts`と、コンテナの中の2つの台本にある。

1. repoのownerに入れたトークンがあれば、それを使う
2. 無ければ、ownerを決めずに入れたトークンを使う
3. それも無ければ使わない。「GitHubの『X』に使うトークンがありません」と出る。公開repoを読むだけなら、ghは既定のトークンで試す

ownerの欄を空けて保存したときの扱いは、種類で変わる。

| 種類 | 空けたとき | 書いたとき |
| --- | --- | --- |
| classic、ghのトークン | 全部のownerに使う | そのownerだけに使う |
| fine-grained | トークンの持ち主本人のものとみなす | そのownerだけに使う |

同じownerに入れ直すと置き換わる。

### 既定のトークンとPRボタン

既定のトークンは、T3 Codeの画面のPRボタンと、repoの外で動かしたghが使う1本である。画面の一覧の「既定にする」で選べる。選んでいないときと、選んだものを消したときは、ownerを決めないもの、それも無ければ一番先に入れたものが既定になる。

PRボタンをrepoのownerごとに振り分けることはできない。t3 0.1.16がトークンをホスト（github.com）ごとに1本しか持たないためである。根拠は上流の[GitHubCredentials.ts](https://github.com/pingdotgg/t3code/blob/v0.1.16/packages/source-control-github/src/server/GitHubCredentials.ts)で、`gh auth token`をrepoではなくt3のサーバーのディレクトリで呼び、答えを5分使い回す。T3 Codeの設定で選べるのも、ホストごとのアカウントまでである。clone、push、ghの振り分けには、この制限は無い。

既定のトークンで扱えないrepoでPRボタンを押すと、PRは作られず、T3 Codeに次の文が出る。

| 既定のトークンの状態 | 出る文（先頭は`Source control provider github failed in listChangeRequests:`） |
| --- | --- |
| 有効だが、そのrepoを読めない | `GitHub could not find the repository X on github.com, or the credential cannot see it.`に、別のアカウントを選ぶ案内が続く。actionでは、T3 Codeの設定ではなく起動の画面で既定を選び直す |
| 期限切れか取り消し | `GitHub is not authenticated. Run gh auth login (or set GH_TOKEN) and retry.` |

どちらも手元のコンテナで実際に出した。1つ目は、権限の無いprivate repoと同じ404が返る、存在しないrepoにリモートを向けて見た。2つ目は偽のトークンを既定にして見た。通知は数秒で消える。

この場合は、Claude Codeに「PRを出して」と頼む。Claude Codeはrepoの中でghを使うので、そのownerのトークンで出せる。既定を選び直してもよい。

選び直した既定は、すぐには効かない。t3が前のトークンを最長5分使い回すためである。手元で替えたときは、約4分20秒後に新しい方に切り替わった（1回）。前のトークンがGitHubに断られたときは、t3がすぐに読み直す。急ぐときは「保存して止める」の後に「起動して開く」を押す。

### コミットの名前とメール

トークンの持ち主の名前（無ければlogin）と、`<ID>+<login>@users.noreply.github.com`を使う。ownerごとに持ち主が違えば、repoのリモートを見て使い分ける。repoか`~/.gitconfig`で自分で設定したものがあれば、そちらが優先される。

### organizationの側の設定で使えないとき

文書で読んだだけで、実際のorganizationでは試していない。

| 場合 | 起きること | 出典 |
| --- | --- | --- |
| fine-grainedの承認（organizationの既定） | organizationのownerが承認するまで、公開のもの以外を読めない。ownerが自分で作ったものは承認が要らない | [policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization)、[requests](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/managing-requests-for-personal-access-tokens-in-your-organization) |
| classicの禁止 | 403で断られる。既定では禁じられていない | [Managing your personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) |
| SAML SSO | classicは、作った後にGitHubの画面でorganizationごとに承認する。していないと403か404になり、一覧からはそのorganizationのrepoが抜ける。fine-grainedは作るときに承認する | [Authorizing a token](https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-single-sign-on/authorizing-a-personal-access-token-for-use-with-single-sign-on)、[REST APIの認証](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api) |
| fine-grainedの期限 | organizationの既定の上限は366日 | policy（上と同じ） |

## repoを開く

画面の「repoを開く」は、トークンで読めるrepoを新しくpushされた順に300件まで候補に出す。候補に無いrepoも、名前を入れれば開ける。fine-grainedのトークンで一覧のAPIが何を返すかは文書に無いため、手で入れる道を残している。

押した後の処理は、Durable Objectの`openRepo`にまとめてある。専用の台を起こし、cloneはその台で行う（#97、docs/08の「画面から開く」）。画面を開いていなくても進み、開いている途中に何度呼んでも台は増えない。

1. そのownerのトークンを選び、GitHubで読めることを確かめる
2. 専用の台を起こす。`main`は起こさない
3. 無ければ`~/work/<owner>/<repo>`へcloneする。あれば取り込む。手元に変更があるときや、早送りできないときは、ファイルを動かさない
4. t3のプロジェクトに無ければ足す

cloneと取り込みは280秒で打ち切る。大きいrepoで足りるかは確かめていない。

## コンテナの外に置く

GitHubのトークンとClaudeの鍵の値は、コンテナに入れない。コンテナの中のClaude Codeは、Bash、node、pythonのどれを使っても値を読めない。

コンテナからGitHubとAnthropicへ出るHTTPSは、Cloudflare Containersのoutbound intercept（[Handle outbound traffic](https://developers.cloudflare.com/containers/configuration/outbound-traffic/)の「Securely inject credentials」）でWorkerが受ける。Workerは、要求に付いた目印を本物の値に替えて送り直す。

- 受けるホストは`github.com`、`api.github.com`、`uploads.github.com`、`api.anthropic.com`の4つである（`lib/egress.ts`の`EGRESS_HOSTS`）
- 外部のMCPのために、架空のホスト`mcp-gateway.internal`も同じ仕組みで受ける。目印は使わず、別の中継（`lib/mcp-gateway.ts`）に回す（[docs/07](07-mcp-gateway.md)）
- コンテナに置く目印は次のとおりである。秘密ではない
  - GitHub: `action-github-placeholder-<owner>`。ownerを決めないものは`_any`
  - Claude: 種類に合わせて`sk-ant-api03-action-placeholder-…`か`sk-ant-oat01-action-placeholder-…`
- Workerは、`Authorization`（Basic、token、Bearer）か`x-api-key`が目印のときだけ値を替える。目印でない値は触らないので、コンテナの中で自分でログインしたClaude.aiや、自分で渡したトークンはそのまま通る
- Claudeの値を付けるのは、決めたmethodと道の組だけである。ほかの道で目印を使った要求は403で断る（「Claudeの値を付ける道」の節）
- 要求のURLは、コンテナが決める`Host`から作られる。Workerはホストを許可リストと照合し、送り先のURLを自分で組み立て、`redirect: "manual"`で送る。`Host`を偽った要求は403で断る
- repoとorganizationの設定を変える要求は、Workerが403で断る。対象は、repoの設定、ブランチの保護、ruleset、協力者、鍵、webhook、Actionsのsecretと変数、organizationへの書き込み、GraphQLの同じ操作である。知っている道を断る拒否のリストなので、漏れがありうる。ブランチの保護を外す知っている道は断るので、GitHubの側の保護は効き続ける見込みである
- マージとrefの書き換えは、Workerでは断らない。本人がT3 Codeの画面から使うためである。これらはコンテナの中の歯止め（`container/hooks/guard.mjs`）だけが見る
- 中継するのは4つのホストだけである。ghcr.io、npm.pkg.github.com、raw.githubusercontent.com、gistへの要求には値が付かず、目印のまま出る。これらにトークンで入る使い方はできなくなった

作りは次のとおりである。

- SandboxのDurable Objectが、コンテナをstartする前に`ctx.container.interceptOutboundHttps()`で4つのホストを登録する。受け手はWorkerの入口（`ctx.exports.default`）で、propsに印と、Sandboxの名前（コンテナのid）を付ける。`middleware/00.egress.ts`は、Accessの検査より前で、印のある要求だけを中継に回し、コンテナのidを中継の判定に渡す。外から来た要求にはpropsが無い
- Void 1.16が作るSandboxのクラスには、差し込む口が無い。そこで`void/sandbox`の`VoidPlatformSandbox`の`beforeStart`を包む（`lib/egress-intercept.ts`）。`test/egress.test.ts`は、Voidの生成コードがこの形のままかを見る
- interceptが作るCA（`/etc/cloudflare/certs/cloudflare-containers-ca.crt`）は、起動のたびに作り直される。Workerがrootのexecで、OSの置き場に入れる（`lib/container.ts`の`trustEgressCa`）。git、gh、curl、Claude Codeはこれを読む。t3とnodeには`NODE_EXTRA_CA_CERTS`も渡す。CAが無いときは、interceptが登録されていないので起動を止める
- 値はWorkspaceのDurable Objectから要求ごとに読む。中継の要求1つごとに、Workerの呼び出しとDurable Objectの呼び出しが1回ずつ増える。interceptに別の料金があるという記述は、文書に見つからなかった

### 台のrepoに絞る

`main`以外の台（runの台、人が開いた台、会話の台）からGitHubへ出る要求は、Workerが値を付ける範囲をその台のrepoに絞る（#65）。作りは`lib/egress-scope.ts`にある。`main`と、idの読めない要求は今までどおりである。`main`にある会話への続きのrunは`main`で動くので、絞られない。

- 付けるトークンは、その台のrepoに使う1本だけである。選び方は`tokenFor`と同じで、ownerのトークンが無ければownerを決めないものを使う。目印がどのownerを名指ししていても、この1本を使う
- 照合するのは、目印の付いた要求だけである。目印の無い要求は今のまま通す
- 道は、decodeして小文字にそろえてから見る。`.`、`..`、空の区切りを含む道と、ownerとrepoの名前に`%`を含む道は、どの行にも当てはめない

| 要求 | 値を付ける範囲 |
| --- | --- |
| gitのcloneとfetch（`info/refs?service=git-upload-pack`、`git-upload-pack`） | 同じownerのrepo |
| gitのpush（`info/refs?service=git-receive-pack`、`git-receive-pack`）とLFS（`info/lfs/…`） | その台のrepoだけ |
| RESTの`GET`と`HEAD`の`/repos/<o>/<r>/…` | 同じownerのrepo |
| RESTのそれ以外のmethodの`/repos/<o>/<r>/…`と、`uploads.github.com`の書き込み | その台のrepoだけ |
| `GET /`、`GET /user`、`GET /rate_limit` | 付ける（`gh auth status`、`gh api user`） |
| GraphQLのquery | 付ける。行き先は照合しない |
| GraphQLのmutation | 許した名前で、入力のrepoに属するidが全部その台のrepoのものなら付ける |
| ほかの道（`/repositories/<id>`、`/search/…`、`/user/repos`、`/orgs/…`、`/gists`など） | 付けない |

範囲の外の読みは、目印を消して送る。公開のrepoは値なしで読める。非公開のrepoには、GitHubが404を返す。値なしの要求は、GitHubのIPごとの上限（1時間60回）に当たりうる。範囲の外の書き込みには、Workerが403と`action app: this container only changes <owner/repo> on GitHub`を返す。どちらの場合も、Workers Logsに`egress narrowed: <台のid> <method> <ホスト><道>`の1行を出す。mutationを断ったときは、道の後ろにmutationの名前を出す。idの読めない要求に値を付けたときは、`egress unscoped: <method> <ホスト><道>`を出す。本番で`null`になるのは、古いコンテナと、Sandboxの名前を読めなかったときだけの見込みである。

**GraphQL。** ghは、ほとんどの操作をGraphQLで行う。PRを作る`createPullRequest`は、repoを名前でなくnode id（`repositoryId`）で指す（gh 2.107.0の`api/queries_pr.go`）。本文の文字列からは、どのrepoへの操作かが決まらない。

そこでmutationは、本文をgraphql-jsの`parse`で読み、許可リストの名前だけを通す。aliasとfragmentで名前を隠せないよう、文字列でなく構文木で見る。変数の既定値も読む。入力のうち、`id`、`ids`と、名前が`…Id`か`…Ids`で終わるものは、許可リストに書いたものと、人、チーム、botのidだけを受ける。受けたidは、同じトークンでGitHubの`nodes(ids:)`を1回引き、全部がその台のrepoのものかを確かめる。1つでも違えば、引けなければ、403で断る。`createCommitOnBranch`は`repositoryNameWithOwner`でも照合する。

許可リストは、gh 2.107.0が使うmutationのうち、PR、issue、コメント、ラベル、担当、レビュー、マージに当たるものである。repoの作成、移動、設定、削除、project、discussion、ほかのissueとのつなぎは入れていない。`gh pr create --project`は、`projectIds`を送るので断られる。

queryは照合しない。どのrepoから始めても、ownerの`repositories`、PRの`headRepository`、相互参照のイベントなどを通って、ほかのrepoの中身に届くためである。道の木を許可リストにすれば閉じられるが、ghの版を上げるたびに表を直すことになり、漏れるとrunが止まる。GraphQLの読みは、付けたトークンが届く範囲のままである。classicのトークンを1本だけ入れた導入では、その範囲は全部のrepoになる。

mutationを確かめるたびに、WorkerからGitHubへの要求が1回増える。この問い合わせは、GitHubの数え方で1点である。上限は利用者ごとに1時間5,000点である。どちらも、GitHubが問い合わせに返した`rateLimit`の値で、手元で1回見た。`gh pr create`は、PRを作るときに1回、ラベル、担当、レビューの依頼を付けるときにそれぞれ1回のmutationを出す（gh 2.107.0の`api/queries_pr.go`）。手元のMacからGitHubへの往復は382〜561ミリ秒だった（5回）。Cloudflareの上では測っていない。

**台とrepoの対応。** 台帳が台のidを決めたときに、`unitRepo:<台のid>`のキーに書く。runは`enqueue`で、新しい会話の台（idが`run-<最初のrunのid>`）を決めたときに書く。続きのrunは元の台を引き継ぐので、同じrepoになる。`"new": true`のPRのrunは新しい台で始まり、そのrunのrepoを書く。forkから出たPRは`pr_from_fork`で断るので、1つの台が2つのrepoに書く場面は無い。#58で人が開いたrunの台も、同じキーで絞る。台の画面で別のrepoをcloneしても、そのrepoへの書き込みには値が付かない。

台が送る履歴の行からは決めない。台が書ける値なので、操られた台が範囲を広げられるためである。中継1回ごとにキーを1回読むだけで決まり、runの一覧はなめない。

- この版より前にできたrunの台には、キーが無い。最初のrun（`run:r_<x>`）の`repo`から1回だけ決めて書く。runの記録は500件を超えると古いものから消えるので、消えた後は次の扱いになる
- 対応の決まらない台には、GitHubの値を付けない。読みは目印を消して送り、書き込みは403で断る
- 会話の台（#63）は、つなぎを作るとき、台を起こす前に`bindUnitRepo`でつなぎのrepoを書く。台のcloneから範囲が付く。書かないと、その台からはGitHubに書き込めない（`test/isolated/egress-units-flow.ts`）
- runの後にrepoの名前を変えると、GitHubは古い名前の要求を新しい名前へ転送する。転送先は範囲の外になるので、その台からのpushは通らなくなる
- 台帳がGitHubを直に呼ぶ処理（`fetchRepoInfo`、`fetchPull`など）は中継を通らないので、この絞り込みの外である

**前の版に戻したとき。** `unitRepo:<id>`のキーが台帳に残る。前の版は読まないので、台にも全部のトークンが付く前の動きに戻る。消えるものは無い。もう一度この版にすると、残ったキーをそのまま使う。

**持ち主の操作で閉じられるもの。** GraphQLの読みまで閉じるには、GitHubの側でトークンを絞る。ownerごとにfine-grainedのトークンを作ってrepoを選ぶと、台にはそのownerのトークンだけが付き、GitHubがそのrepoまでに絞る。repoごとに絞った値を発行するには、GitHub Appのインストールトークンが要る。Appを作って入れる操作が持ち主に要るので、actionでは扱っていない。

### Claudeの値を付ける道

はじめの作りでは、`api.anthropic.com`のどの道でも目印を値に替えていた。そのため、コンテナのコマンドが`/v1/mcp_servers`（claude.aiのコネクタの一覧）などを呼ぶと、預かった値の付いた要求がAnthropicに届いた。いまは次の4つの組だけに値を付ける（`lib/egress.ts`の`CLAUDE_ROUTES`）。

| methodと道 | 使う場面 | 許す理由 |
| --- | --- | --- |
| `POST /v1/messages` | ターン、サブエージェント、WebSearch、会話の圧縮 | 推論 |
| `POST /v1/messages/count_tokens` | `/context` | 推論の前にトークンを数える |
| `GET /api/claude_code/settings` | claudeの起動 | organizationの管理者がClaude Codeにかける設定を配る道である。[Server-managed settings](https://code.claude.com/docs/en/server-managed-settings)によると、APIキーと`CLAUDE_CODE_OAUTH_TOKEN`でも配られ、取れないと設定なしで動くことがある |
| `GET /api/claude_code/policy_limits` | claudeの起動 | 上と同じく、organizationの制限を配る道である。応答の項目の名前から判断した |

この表の場面は、Claude Code 2.1.347とt3 0.1.16を手元で動かし、Workerに届いた要求のmethodと道を記録して決めた。流したのは、起動、ターン、サブエージェント、WebFetch、WebSearch、再開、`/context`、`/usage`、`/compact`、T3 Codeの画面のUsageである。

- 照合は、送り先の道との完全一致で行う。デコードや大文字小文字の読み替えはしないので、`//`、`%2f`、大文字、末尾の`/`の付いた道は断られる。`..`と`%2e%2e`はURLの解釈で畳まれ、畳んだ後の道で決まる。queryは照合に使わない
- 断るときは、目印を外して送らずに403を返す。認証の無い要求をAnthropicに出さずに済み、断った道がWorkerのログで分かるためである。起動のたびに出る`GET /api/claude_cli/bootstrap`は、setup-tokenで403が返ると、Claude Codeが`Skipped: 403 for OAuth token without profile scope`とdebugのログに書いて飛ばした。目印を外して送る形は流していない。直す前に偽のsetup-tokenで401が返ったときも、ターンは終わった
- Claude Codeは`GET /api/claude_cli/bootstrap`と、APIキーのときの`GET /api/claude_code_penguin_mode`（fast modeの可否）にも目印を付ける。どちらも推論に要らないので断る。断っても、上の場面はすべて終わった。bootstrapの応答には、モデルの追加の単価、organizationの既定のモデルなどの項目がある。これらはClaude Codeに届かなくなる
- 目印の無い要求は、どの道でもそのまま送る。Claude Codeは、WebFetchの前の`/api/web/domain_info`や`/api/hello`に認証を付けない。コンテナの中で自分でログインしたClaude.aiも、どの道でも使える
- Messages APIには、外のMCPにつなぐ[MCP connector](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector)がある。使うには`anthropic-beta`に`mcp-client-`で始まる値が要る。Claude Codeの配布物には`mcp-servers-2025-12-04`という値もある。受け付けられる値は認証の種類で変わるので、`mcp-`で始まる値と目印が一緒に付いた要求は、すべて断る。記録した推論の要求には、`mcp-`で始まる値は1件も無かった。headerを付けずに本文へ`mcp_servers`を書くと、APIキーではAnthropicが400で断った。setup-tokenでは確かめていない
- コンテナの中の自分のプログラムが目印で呼べるのも、この4つだけである。Batches、Files、Modelsなどを使うときは、自分のAPIキーをそのプログラムに渡す
- 断った要求のmethodと道は、Workerのログに`egress refused: …`と出る。設定で止まらない2つの道は出さない（「ログに出さない道」の節）。Claude Codeかt3の版を上げるときは、手元で上の場面と`scripts/egress-quiet-check.sh`を流し、この行に新しい道が増えていないかを見る
- 本番で本物のsetup-tokenを使ったrunでは、`GET /api/claude_cli/bootstrap`のほかに、`POST /api/event_logging/v2/batch`、`POST /api/artifacts/mcp`、`POST /api/eval/sdk-…`も断られた。断られても、runは終わった（2026-12-16）。いまは「断られる要求を減らす」の節の設定を渡すので、手元ではbootstrapのほかは出なくなった

許していない道を呼ぶ手口と、その回り道を、手元のコンテナの中から流した結果は次のとおりである。預けたのは偽のsetup-tokenである。

| 流したもの | 結果 |
| --- | --- |
| `curl`で`/v1/mcp_servers`、`/v1/models`、`/v1/messages/batches`、`/v1/files`、`/v1/sessions`、`/api/oauth/profile`、`/api/oauth/usage` | Workerが403で断った |
| `..`、`%2e%2e`、`%2f`、`\`、`%5c`、`;`、`//`、大文字、末尾の`/`、`%6d`、queryに許した道を書く形 | Workerが403で断った |
| `CLAUDE_CODE_OAUTH_SCOPES`に`user:mcp_servers`を足した`claude mcp list` | コネクタの一覧を取りに行き、403で終わった |
| 預けていない別のトークンで`/v1/mcp_servers` | Workerは断らず、Anthropicが401を返した |

コンテナの中で、利用者を分けて値を守る作りは採らなかった。Voidのコンテナは`scheduling_policy: "durable_object"`で動き、この方式では、execで動かすどのプロセスもrootと同じcapabilityを持つ。[Durable Object Container](https://developers.cloudflare.com/containers/api/durable-object-container/)のexecの`user`の注意に、"File permissions do not stop the process"とある。手元のDockerはcapabilityを落とすので、手元の試験だけが通ってしまう。その後、t3とその子からはcapabilityを外した（「T3 Codeからcapabilityを外す」の節）。Workerのexecからも外した（「Workerのコマンドからcapabilityを外す」の節）。

確かめたことは次のとおりである（手元のviteとDocker、2026-12-16）。

| 見たもの | 結果 |
| --- | --- |
| `scripts/secret-reach-check.sh`（rootでファイル全体と全プロセスの環境変数を探す） | 直す前は、GitHubのトークンが`/tmp/agent-cloud/github`に、setup-tokenがt3の4つのプロセスの環境変数にあった。直した後は0件 |
| テスト用のAPIキーを入れて起動した後、その値をrootで探す | 0件 |
| 目印のまま`curl`で`/user`、`gh api user`、privateのrepoの`git clone`、画面の「repoを開く」 | 通った |
| 目印のAPIキーでの`claude -p`（stream-json） | 途中の出来事が順に届き、答えが返った（APIキーの経路のSSE） |
| 画面のT3 Codeでのターン | 答えが返った |
| `PATCH /repos/<owner>/<repo>`、`Host`を偽った要求 | Workerが403で断った |

### 断られる要求を減らす

Claudeの値を預けたとき、Workerは`startT3`のexecの環境変数で、目印と一緒に次の2つをClaude Codeに渡す（`lib/egress.ts`の`claudeLaunchEnv`）。t3が起こすclaudeは、この値を継ぐ。決まった命令のrunで`claude`が`true`のtaskにも、`startTask`のexecで同じ値を渡す（docs/04の「決まった命令のrun」）。名前と止まる機能は、Claude Codeの[env-vars](https://code.claude.com/docs/en/env-vars)と[Artifacts](https://code.claude.com/docs/en/artifacts#disable-artifacts)の文書で確かめた。

| 環境変数 | 送らなくなる要求 | 一緒に止まる機能 |
| --- | --- | --- |
| `DISABLE_TELEMETRY=1` | `POST /api/event_logging/v2/batch`（利用統計）、`POST /api/eval/sdk-…`（feature flagの取得）、APIキーのときの`GET /api/claude_code/organizations/metrics_enabled` | Anthropicへの利用統計と、満足度の調査。feature flagで有効になる機能（advisorの道具、Remote Control、`/ship`、MCPのtasksなど。env-varsの「Features that need feature-flag fetching」の一覧） |
| `CLAUDE_CODE_DISABLE_ARTIFACT=1` | `POST /api/artifacts/mcp` | Artifactの道具 |

- 値を預けたときは、上の道に目印を付けるとWorkerが403で断っていた。feature flagは取れず、Artifactの道具は公開できなかった見込みである。どちらも、渡す前に流して確かめてはいない
- 手元で、渡す前と後のclaudeの最初の知らせ（init）の一覧を比べた（setup-tokenとAPIキー、1回ずつ）。違いは、次のものが消えたことだけだった。ほかの道具、エージェント、モデル、権限のモードは同じだった
  - Artifactの道具と、組み込みのplugin`cc-plugin-telemetry`（どちらの値でも）
  - 組み込みのスキルのartifact-capabilities、artifact-diagramming、design、slides、whiteboard（setup-token）。APIキーではartifact-diagrammingだけで、ほかの4つは渡す前から無かった
- advisor、ship、steward、claude-approvals、eval-builder、access、restartは、どちらの値でも前後とも一覧に無かった
- Artifactの道具とスキルを一覧から外すのは、公開まで届かないためである。Artifactの[文書](https://code.claude.com/docs/en/artifacts#start-an-artifact-from-a-template)では、Claude Design、Whiteboardsなどのテンプレートは、artifactsを使えるセッションが前提である。値を預けたときは、artifactsの道`POST /api/artifacts/mcp`をWorkerが断る。一覧に残っていると、Claudeが使い始めて途中で失敗する。一覧に無ければ、Claudeは初めから手元のファイルに書く
- 消えた5つのスキルを、渡す前に流して最後まで動かないことは確かめていない
- managed settingsの`env`には入れない。managed settingsは、コンテナの中で`/login`した人のclaudeにも効き、その人が使えている機能まで止めるためである。値を預けていないときは、何も渡さない
- `GET /api/claude_cli/bootstrap`と、APIキーのときの`GET /api/claude_code_penguin_mode`は止めない。手元でこの2つを止めたのは`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`だけだった。この変数は、上の2つに加えて、release notes、`/feedback`、PRのバッジ、fast modeの可否の確認も止めるので、使わない

### ログに出さない道

Workerは、断った要求のうち、次の2つの道の`egress refused: …`の行を出さない（`lib/egress.ts`の`QUIET_REFUSALS`）。Claude Code 2.1.347が目印を付けて起動のたびに呼び、上の設定では止まらない道である。照合は、`api.anthropic.com`の443番で、methodと道が完全に一致したときだけ行う。

| methodと道 | 呼ぶ場面 | 断ったときに起きること |
| --- | --- | --- |
| `GET /api/claude_cli/bootstrap` | claudeの起動のたび | 断っても動く（「Claudeの値を付ける道」の節） |
| `GET /api/claude_code_penguin_mode` | APIキーのとき、claudeの起動のたび | fast modeを使えない |

- 設定で止める道（`POST /api/event_logging/v2/batch`、`POST /api/eval/sdk-…`、`POST /api/artifacts/mcp`、APIキーのときの`GET /api/claude_code/organizations/metrics_enabled`）は、断ったら今までどおりログに出す。設定が届いていれば、この行は出ない。出たら、設定がclaudeに届いていない
- ほかの道を断ったときも今までどおり出すので、Claude Codeの新しい版が呼び始めた道は、この行で分かる

### 数え方

`scripts/egress-quiet-check.sh`は、手元のDockerで、Workerが断る要求を数える。コンテナはネットワークを切って起こし、Anthropic、GitHub、Datadog、T3 Codeの利用統計の名前を、コンテナの中の偽の上流に向ける。偽の上流は、`lib/egress.ts`の`relay()`で断るかを決め、推論には毎回「ok」と答える。t3は、Workerのexecと同じく、イメージの`ENV`を継がせずに`PATH`と`claudeLaunchEnv`の値だけで起こす。1回は、t3を起こしてから`t3 thread start`で1ターンを流し、終わって60秒待つまでである。

手元で数えた結果は次のとおりである（2026-12-17、Claude Code 2.1.347、t3 0.1.16）。直す前のログの行は、直す前の`relay()`が断りを全部出すので、断りと同じ数になる。setup-tokenでは、`DO_NOT_TRACK`だけを外して起こしたときに、直す前のコードの行を3回とも12行と記録した。

| 預けた値 | | 直す前 | 直した後 |
| --- | --- | --- | --- |
| setup-token（3回ずつ） | Workerの断り | 3回とも12（artifacts/mcp 8、eval 2、bootstrap 2） | 3回とも2（bootstrap 2） |
| | `egress refused`の行 | 12 | 0 |
| | 目印の無いevent_logging | 3回とも9 | 0 |
| | T3 Codeの利用統計 | 3、3、2 | 0 |
| APIキー（2回ずつ） | Workerの断り | 18と19（event_logging 11、eval 2、bootstrap 2、penguin_mode 2、metrics_enabled 1か2） | 2回とも4（bootstrap 2、penguin_mode 2） |
| | `egress refused`の行 | 18と19 | 0 |
| | T3 Codeの利用統計 | 2回とも3 | 0 |

- 直す前の手元の`docker exec`は、イメージの`ENV DO_NOT_TRACK=1`を継いだ。そのため、Claude Codeが利用統計とfeature flagの取得を送らず、断りは10だった。本番のClaude Codeには届いていなかった（下の節）
- setup-tokenのevent_loggingは、手元では目印が付かず、Workerは断らずに送った。本番では目印が付いて断られた。何で変わるかは確かめていない

### execに渡る環境変数

Cloudflareの[Durable Object Container](https://developers.cloudflare.com/containers/api/durable-object-container/)の`exec()`で起こすプロセスは、イメージの`ENV`を継がない。継ぐのは`PATH`だけである。Workerがコンテナの中で動かすコマンドは、どれもこの`exec()`で起こす（`lib/container.ts`の`run`）。t3と、t3が起こすClaude Codeも同じである。

- イメージの`ENV`は、`PATH`、`NODE_VERSION`、`YARN_VERSION`、`HOME`の4つである。`HOME`は`start-t3.sh`がexportする。`state.mjs`、`github.mjs`、`projects.mjs`は、値が無いとき`/home/node`を使う。`NODE_VERSION`と`YARN_VERSION`は、どの台本も読まない
- 前は、T3 Codeの利用統計を止めるために`ENV DO_NOT_TRACK=1`を置いていた。本番では、コンテナの最初のプロセスにだけあり、t3には届いていなかった（2026-12-17、持ち主の環境）。いまは`container/entrypoint.sh`が`T3CODE_TELEMETRY_ENABLED=false`をexportしてから、t3 serveを起こす。T3 Codeだけが読む名前なので、子のClaude Codeのfeature flagの取得は変わらない。`DO_NOT_TRACK`はClaude Codeも読み、`/login`した人のfeature flagの取得まで止めるので、使わない
- T3 Code 0.1.16は、この値が無いと、利用の記録を`https://ingest.t3.codes`に送る。サーバーの起動、スレッドとターンの始まり、プロバイダへの要求の結果などである。T3 Codeの[文書](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/telemetry.md)によると、プロバイダ、モデル名、推論の強さ、権限のモード、結果、時間、トークン数を含む。プロンプト、応答、ファイルの中身、認証の情報は含まない
- `scripts/state-roundtrip.sh`（CIで流れる）は、t3を`env -i PATH="$PATH"`で起こし、t3 serveのプロセスに`T3CODE_TELEMETRY_ENABLED=false`があることを見る

### 本番で確かめたこと

2026-12-16に、持ち主の本番で確かめた。

| 版 | 見たもの | 結果 |
| --- | --- | --- |
| 中継を入れる前 | 本物のsetup-tokenとclassic token（スコープ`repo`）を入れ、ラベルから頼んだrun。モデルは既定のOpus 5.5 | 95秒でPRが出た |
| 中継を入れた後 | 本物のsetup-tokenでの、PRの直しのrun | 前のセッションの続きで動き、約93秒で終わった。pushも通った |
| 中継を入れた後 | コンテナの中で、nodeの利用者が読める全プロセスの環境変数と、`/home/node`、`/tmp`、`/root`、`/opt`のファイル | 本物の値は0件 |
| 値を付ける道を4つに絞った後 | run 2回 | どちらも動いた。断られた道は「Claudeの値を付ける道」に書いた |

2026-12-17に、67d5cddの版で、渡した環境変数が届くことを持ち主の環境で確かめた（1回）。

- 預けた値でClaude Codeの会話を1ターン流した。claudeのプロセスに`DISABLE_TELEMETRY=1`と`CLAUDE_CODE_DISABLE_ARTIFACT=1`があり、返事も来た
- 起こしてから止めるまで（2回分）のWorkers Logsに、`egress refused`の行は0件だった。`event_logging`、`eval`、`artifacts/mcp`への要求も、断ったものと通したものの両方で0件だった。同じ時間帯の`claude_cli/bootstrap`の要求は7件あったので、ログは届いている
- 直す前は、同じ環境の約18時間のログに、`egress refused`の行が406行あった
- `t3 serve`と、その子のプロセスの全部に`T3CODE_TELEMETRY_ENABLED=false`があった

## コンテナの中での置き場

```
/tmp/agent-cloud/github/
  tokens/<owner>   そのownerの目印
  tokens/_any      全部のownerに使う目印
  default          既定の目印
  gitconfig        コミットの名前とメール
```

- 置くのは値ではなく目印である。値はWorkerが付ける（前の節）
- gitは`/etc/gitconfig`のcredential helper（`git-credential-agent-cloud.sh`）が、ghは`/usr/local/bin/gh`のラッパー（`gh-shim.sh`）が、呼ばれるたびにファイルを読む。ownerごとの目印を渡すので、Workerはそのownerのトークンを選べる
- `/tmp`は退避に入らない。起こすたびにWorkerが置き直すので、止めて起こした後も続きのpushができる
- 画面で消すと、動いているコンテナからもすぐに消える。消せなかったときは、コンテナを止める
- 画面で消しても、GitHubの側では有効なままである。使わなくなったものはGitHubの画面でも消す

## repoごとの環境変数

テストやビルドに要る値（データベースのURL、外のAPIの鍵など）を、repo（owner/repo）ごとに1回保存し、そのrepoのセッションとAPIのrunで毎回使う。ClaudeとGitHubの認証の情報と違い、値はコンテナの中で読める形で置く。テストやビルドがその値を読む必要があるためである。

### 置き場と渡し方

- 画面の「repoの環境変数」で、repo、名前、値を入れて保存する。値はAES-GCMで暗号化してDurable Objectに置く（用途は`repo-env`）。画面とAPIが返すのは、名前と保存した時刻だけである
- Workerは、起動のたびと保存のたびに、`/tmp/agent-cloud/env/<owner>/<repo>.sh`に`export NAME='値'`の形で書く。値はexecの環境変数で渡し、引数とログには出さない。`/tmp`は退避に入らない
- managed settingsのSessionStartのhook（`/opt/agent-cloud/repo-env-hook.sh`）が、そのセッションのrepoを決める。runのスレッドならrunのファイルのrepo、ほかはcwdのgitの`origin`で決める
- hookは、Claude Codeの`CLAUDE_ENV_FILE`に、そのrepoのファイルを読む1行だけを書く。`CLAUDE_ENV_FILE`は`~/.claude/session-env/`の下にあり退避に入るので、値は書かない
- Claude Codeは`CLAUDE_ENV_FILE`の中身をBashのたびに実行する。なので、値を保存した後は、開いているセッションでも次のBashから入る
- 決まった命令のrunは、ファイルとhookを使わない。Workerが`.action/tasks.json`の`env`に書いた名前だけを開けて、`startTask`のexecの環境変数で渡す（docs/04の「決まった命令のrun」）
- 名前は英数字と`_`だけを受ける。`GIT_*`、`GH_*`、`GITHUB_TOKEN`、`ANTHROPIC_*`、`CLAUDE*`、`PATH`、`HOME`、`LD_*`、`NODE_OPTIONS`、`BASH*`、CAとproxyの変数などは断る。Bashのたびに読むので、managed settingsで固定したgitのhooksPathや、ClaudeとGitHubの目印を上書きできてしまうためである。bashの読み取り専用の名前（`UID`、`EUID`、`PPID`、`SHELLOPTS`など）も断る。bashで読むと「readonly variable」で1行ごと失敗し、そのrepoのBashが動かなくなる見込みのためである（手元のDockerで`bash -c`で1回見た）。断る名前の一覧は`lib/repo-env.ts`にあり、コンテナの`action-env need`も同じ名前をその場で断る。GitHubのトークンはGitHubの欄で預かる
- 1つのrepoに50個、値は1つ32KiBまで

### 足りない変数

- コンテナの中のClaude Codeは、SessionStartのhookの案内で、保存されている名前と`action-env need NAME…`の使い方を知る
- `action-env need`は名前だけを`/tmp/agent-cloud/env-need/`に置く。値は受けない。Durable Objectが1分ごとの見回り（`state.mjs turns --env`）で拾って消し、画面のそのrepoに「足りない」として出す
- 名前に`OAUTH_TOKEN`を含む変数は、その名前を書いたBashのコマンドを歯止めが全部止める。`action-env need`で知らせることも、`$NAME`の形でコマンドに渡すこともできない（`action-env need`が止まるのを手元のDockerで1回見た）。画面から保存すると、プログラムの中から読む形でだけ使える。名前に`KEY`、`TOKEN`、`SECRET`、`PASS`を含む変数は、歯止めが`printenv`で読むのを止める。プログラムの中から読むのは止めない
- 名前を全部保存すると、actionは待っていたものを続ける。APIのrunは同じスレッドに続きのrunを並べる（docs/04の「足りない環境変数」）。画面から始めたスレッドは、コンテナが動いていれば続きの文を送る
- 届くのはClaude CodeのBashだけである。t3の画面のボタン（gitの操作）と、t3のターミナルには入らない

### 確かめたこと

| 見たもの | 結果 |
| --- | --- |
| Claude Code 2.1.347の`claude -p`で、`CLAUDE_ENV_FILE`に`. /tmp/e.sh`を書き、1回目のBashの後に`/tmp/e.sh`を書き換える | 2回目のBashに新しい値が出た（手元のDocker、1回） |
| t3のclaudeAgentのスレッドで同じことをする | 1ターン目、値を変えた後の2ターン目、2ターン目のサブエージェントのBashに、それぞれその時点の値が入った（手元のDocker、1回） |
| 変数が足りないrunを頼み、足りないと出た変数を画面で保存する | 93秒後に`needs-env`で止まった。保存すると続きのrunが自動で動き、64秒でPRが出た（本番、2026-12-16） |
| そのPR、issue、Workers Logsの中で、保存した値を探す | 0件（本番、2026-12-16） |

## CodexとAntigravity CLIのログイン

t3の画面の会話では、CodexとAntigravity CLI（agy）も選べる。詳しい作りと確かめたことは[docs/09](09-codex-agy.md)にある。

- actionは、Codexとagyのログインの情報を預からない。使う人がコンテナの中のt3の画面から、自分のアカウントでログインする。画面とAPIには、ログインの情報を受ける欄が無い
- ログインの情報は、Codexは`~/.codex/auth.json`、agyは`~/.t3/userdata/providers/antigravity/`の下のファイルに、それぞれのCLIが置く。どちらも平文のファイルで、コンテナの中の利用者（`node`）が読める
- Claude.aiのログインと違い、止めて起こした後も使えるよう、退避に入れる。退避は退避ごとの鍵で暗号化してR2に置く
- Workerは、どちらの値も読まず、要求にも付けない。agyのOAuthのトークンを公式の実行環境の外で使うことは、Antigravityの規約が禁じている
- Codexは、ログインを更新するたびにrefresh tokenを替える。古い世代の退避から戻したときなどに、ログインが切れることがある。そのときは入り直す。切れる条件と入り直す手順は、docs/09の「Codexのrefresh token」にある
- 手元の機械の`~/.codex/auth.json`やagyのログインを、コンテナに写さない。写しを2台で使うと、どちらかのログインが切れるおそれがある

## `main`の設定を写す

`main`の会話で足したClaude Codeの設定、skill、plugin（`~/.claude`）は、`main`以外の台に写す（#51）。仕組み、写す時期、大きさは[docs/10](10-containers.md)の「`main`の設定を写す」にある。この節には、写すものと、値と認証の情報を写さないことを書く。

### 写すものと写さないもの

写すものは許可リストで決める（`container/state.mjs`の`CLAUDE_CONFIG`）。Claude Codeの版が上がって`~/.claude`に記録の置き場が増えても、写しには入らない。

| 写す | 中身 |
| --- | --- |
| `settings.json` | 設定。下の「落とす欄」を除いて写す |
| `CLAUDE.md`、`rules/` | 全部のプロジェクトに効く指示 |
| `skills/`、`commands/`、`agents/`、`output-styles/`、`workflows/` | 自分で足したskill、コマンド、サブエージェントなど |
| `plugins/`（`data/`と`.trash/`を除く） | 入れたplugin、marketplaceのclone、`installed_plugins.json` |
| `hooks/` | 公式の置き場ではない。`settings.json`のhookが指すスクリプトを、ここに置くことが多い |

| 写さない | 理由 |
| --- | --- |
| `projects/`、`history.jsonl`、`todos/`、`tasks/`、`file-history/`、`session-env/`、`shell-snapshots/`など | 会話の記録 |
| `.credentials.json` | Claude.aiのログイン。pluginの設定のうち秘密のものも、Linuxではここに入る |
| `~/.claude.json` | ログインの欄、プロジェクトごとの信頼、`claude mcp add --scope user`で足したMCP |
| `agent-memory/` | サブエージェントが会話の中で書いた記録 |
| `plugins/data/` | pluginごとの状態。トークンを置くpluginがありうる |
| `plugins/store/`、`plugins/cache/`の下の`.in_use` | Claude Codeが会話を始めるたびに書き直す。写すと、`main`の設定を変えていなくても、保存のたびに写しを作り直す |
| `keybindings.json`、`themes/` | 対話の画面だけで使う |

- symlinkはたどらず、symlinkのまま写す。たどると、`skills/x -> ../projects`のようなリンクから、写さないものが入る。`settings.json`がsymlinkのときも、リンクのまま写す。リンクの先が写す分の外（`~/work`の下など）にあると、`main`以外の台ではリンクの先が無い
- `~/.claude.json`で足したMCPは、`main`以外の台に入らない。actionの画面で登録した外部のMCPは、今までどおり起動のたびに全部の台に入る（[docs/07](07-mcp-gateway.md)）

### `settings.json`で落とす欄

| 落とす欄 | 理由 |
| --- | --- |
| `env` | 値がそのまま入る |
| `apiKeyHelper`、`awsAuthRefresh`、`awsCredentialExport`、`gcpAuthRefresh`、`otelHeadersHelper`、`customHeadersHelper` | 認証の値を作る命令である |
| `extraKnownMarketplaces`の各`source`の`headers`と`headersHelper` | marketplaceを取るときのheaderの値と、それを作る命令 |
| `hooks`のうち、HTTPのhookの`headers` | headerの値 |

ほかの欄（hook、permissions、model、enabledPluginsなど）は、そのまま写す。hookが写す分の外のスクリプトを指していると、`main`以外の台ではそのhookが失敗する。Claude Code 2.1.347で、無いスクリプトを指すPreToolUseのhookを試すと、hookは終了コード127で終わり、道具もターンもそのまま進んだ（手元のDocker、1回）。

`env`を落とす理由は次のとおりである。

- runは信用できないissueの文を読み、コンテナは外のどこへでも送れる（「残っている危険」）。`env`の値は、Claude Codeが起こす全部のプロセスに入るので、issueに隠れた指示で外へ送られうる
- repoの環境変数は、保存する前に画面がこの危険を示し、範囲をrepoごとに絞る。`settings.json`の`env`は、runに渡ると知らないまま`main`の会話で書かれうる
- テストやビルドに要る値は、repoの環境変数に1回保存すれば、そのrepoのrunに入る。`main`の`settings.json`に書いた値をrunで使っていた人だけ、この1回が増える
- `env`の値は、シェルの同じ名前の値を上書きする。そのまま写すと、runの中で`DISABLE_TELEMETRY`やClaudeの目印を上書きできる

代わりに、`CLAUDE_CODE_*`のような、Claude Codeの動きを変える値も`main`以外の台に入らない。repoの環境変数は`CLAUDE*`の名前を断るので、代わりの道は無い。`main`にある会話への続きのrunは`main`の中で動くので、`env`も含めて`~/.claude`を全部読める。

### Workerは値を読まない

写しは、`main`のコンテナの中の`state.mjs claude-save`が作る。欄を落とした後に、写しごとの鍵で暗号化する。Workerは暗号化したファイルをR2へ運ぶだけで、`settings.json`を読まない。台の中で復号するのも`state.mjs claude-apply`である。鍵は退避と別の用途（`claude-config`）で暗号化して台帳に置く。鍵を渡すexecは、退避と同じく`net_bind_service`を1つ残して流す（「Workerのコマンドからcapabilityを外す」）。

「認証の情報を写さない」の範囲は、ログインのファイル（`.credentials.json`、`~/.claude.json`）、上の表の値を持つ欄、認証の値を作る命令である。skill、plugin、hookのスクリプトの中に人が書いた値は調べない。

### 確かめたこと

`scripts/state-roundtrip.sh`（CIで流れる）が、本番と同じcapabilityを付けた手元のコンテナで、次を見る。

- 写すものが台に入り、写さないもの（`.credentials.json`、`projects/`、`history.jsonl`、`todos/`、`agent-memory/`、`plugins/data/`、`plugins/.trash/`、`plugins/store/`、`.in_use`）は入らない
- `settings.json`から上の欄が落ち、`model`、`enabledPlugins`、commandのhookは残る。落とした値は、台の`~/.claude`のどのファイルにも無い
- 違う鍵では広げられず、台のファイルも変わらない。広げても、台の`projects/`は残る
- `skills/`の下のsymlinkと、symlinkの`settings.json`をたどらない。`settings.json`をCodexのログインへのsymlinkにしても、ログインの中身は写らない
- 写した台の`claude`の最初の知らせ（init）に、写したskill、エージェント、コマンド、pluginが出る
- 台の退避には、写す分が入らない

台本の外で、GitHubのmarketplace（`claude-plugins-official`）から入れたplugin 3つを写した。`.in_use`の無い写しを空の台に広げると、initに3つが出た。2回起こしても、pluginの版は消えなかった（手元のDocker、1回）。

`scripts/exec-caps-check.ts`は、写しを作る命令と広げる命令の書き先を、rootの持ち物へのsymlinkに替えても、rootの持ち物が変わらないことを見る。会話の側から`/proc`を読んでも、写しの鍵が見えないことも見る。

## 残らないことの確認

手元のコンテナで、本物のGitHubのトークンとAPIキーを入れ、PRボタンとghの両方でPRを出した後に検索した。探したのは、GitHubのトークン、APIキーの全体、APIキーの末尾20文字、先に入れた偽のsetup-tokenの4つである。

| 探した場所 | 結果 |
| --- | --- |
| 退避を別のコンテナに戻したファイル全部（t3のDB、ログ、`~/.claude`、作業場所） | 0件。同じ検索で、会話の中の語は6件当たった |
| 動いているコンテナのホーム | 0件 |
| repoの`.git/config`とリモートURL | トークン無しの`https://github.com/<owner>/<repo>.git` |
| 起動の画面のHTML、`status`、`repos`、`metrics`の応答 | 0件 |
| Workerのログ（手元の開発サーバー） | 0件 |
| プロセスの引数 | 0件 |

画面で消した後の`git push`は「GitHubの『X』に使うトークンがありません」で失敗し、終了コードは128だった。名前とメールの設定も一緒に消えるので、自分で設定していなければコミットもできなくなる。

### 本番での確認（2026-12-16）

認証の情報を画面から入れられるようにした最初の版で、APIキーと`gh auth token`の値を入れて1回ずつ試した。この版は、値をコンテナの中に置いていた。終わった後、どちらも画面から消した。

| 確かめたこと | 結果 |
| --- | --- |
| 止まった状態からprivateのrepoを開く | 28.1秒。うちコンテナの起動が17.3秒 |
| ghでのPR、PRボタンでのPR | どちらも作れた。確かめたコミットの名前とメールはnoreply |
| 止めて起こした後の続きのpush | 通った |
| 画面で消した後の`git push` | 終了コード128。GitHub側のブランチは変わらなかった |
| Workers Logsの直近1時間を`sk-ant`、`gho_`、`ghp_`、`github_pat_`で検索 | 0件。同じ検索で`workspace`は30件当たった |

本番の退避は復号して調べていない。退避の検索は、上の手元のものだけである。

2026-12-24から、T3 Codeのtraceと、Claude Codeなどとのやり取りの写しは退避に入れない（[docs/05](05-history.md)の「退避に入れない記録」、#3）。

## T3 Codeからcapabilityを外す

Refs #24。Cloudflareは、`node`で動かすexecにも、`CAP_SYS_ADMIN`や`CAP_DAC_OVERRIDE`など20個のcapabilityを持たせる。`container/start-t3.sh`は、`setpriv --inh-caps=-all --ambient-caps=-all --no-new-privs`を通してt3を起こす。t3の子の会話と端末も、capabilityを持たない。

boundingは空にしない。boundingだけを空にした形では、setuidのファイルからuid 0になり、rootの持ち物に書けた。`--no-new-privs`を付けると書けなかった。capabilityの無いプロセスはboundingを変えられないので、空にする形では手元のDockerでt3が起きない。

本番と同じcapabilityを付けた手元のコンテナで、前と後を比べた（`scripts/prod-shape.sh`）。

| 会話と端末からの操作 | 直す前 | 直した後 |
| --- | --- | --- |
| rootの持ち物のhookと設定（`/opt/agent-cloud`、`/etc/claude-code`、`/etc/codex`）を直に書き換える | できた | できない |
| uid 0になる | できた | できない |
| Workerが流すexecの環境変数を読む | できた | できない |
| CodexのAutoのサンドボックス | 起動しない | 起動する（docs/09） |
| `npm install -g` | `/usr/local`に入った | `~/.npm-global`に入る |
| t3の設定の「Update」でClaude Codeの版を上げる | 上がった | できない |
| `apt-get install` | uid 0になれば通った | できない |
| 1024より小さいポートで待つ | できた | できない |

- `npm install -g`の入れ先は、`/usr/local/etc/npmrc`で決める。`~/.npm-global/bin`は、PATHの`/usr/local/bin`と`/usr/bin`より後ろに入るので、同じ名前の道具を入れても、`gh`と`git`のラッパー、`claude`、`codex`、`agy`が先に見つかる。前と同じく、止めると消える
- t3の「Update」は`npm install --global --prefix /usr/local`を流すので、`npmrc`の入れ先を使わない。rootの持ち物を書き換えられず、`Provider update failed`と出る。`/usr/local`は退避に入らないので、直す前に上げた版も、止めると元に戻る。Claude Codeの版は`container/Dockerfile`で上げる。Codexもnpmで入れてあるので、同じく通らない見込みである。t3の中身を読んだだけで、Codexでは流していない
- Workerのexecが作るファイルは、どちらの形でも`node`の持ち物になる。保存、復元、停止、起こし直しは通った（`scripts/state-roundtrip.sh`）

Workerのexecも同じ20個を持って動くので、execを通してrootの持ち物を書き換える道が残っていた。次の節で外した。

## Workerのコマンドからcapabilityを外す

Refs #29。Workerは、退避、復元、repoを開く処理などのコマンドを、コンテナの中でexecで流す（`lib/container.ts`の`run()`）。`run()`は、何も書かなければ、capabilityを全部外し、`no-new-privs`を付けて流す。外し方は`lib/exec-caps.ts`の1か所にある。

| 残すもの | 流すコマンド | 理由 |
| --- | --- | --- |
| 無し | 下の3行のほかの全部。決まった命令のrunの命令（`startTask`）も含む | rootの権限は要らない。`startTask`はrepoのコードを動かすので、値を渡しても隠すcapabilityを残さない |
| `net_bind_service`の1つ | 保存、復元、`main`の設定の写しを作る・広げる、GitHubの目印の入れ替え、repoの環境変数の書き込み | 環境変数で渡す値を、会話の側から読ませない |
| `audit_write`の1つ | `t3 auth session issue`（画面の中継と、読むだけのMCPのトークン） | 標準出力に出るトークンを、会話の側から読ませない |
| 20個（root） | OSの証明書の更新、外部のMCPの設定 | rootの持ち物に書く。会話が書き換えられるファイルは読み書きしない |

- `user: "root"`と`hide`を書かない呼び出しを足すと、全部外した形で動く。環境変数を渡す呼び出しは、隠すかどうかを書かないと型の検査で落ちる。`test/container.test.ts`は、残す関数の一覧が増えたときと、`run()`を通さずに流したときに落ちる
- Voidの`files.readFile`と`files.writeFile`は`run()`を通らず、`/usr/local/bin/sandbox-shim`を直にexecで起こす。そこには、capabilityを外してから本物（`/usr/local/libexec/sandbox-shim`）を起こすラッパーを置いた（`container/sandbox-shim.sh`）
- 外す処理は、イメージの台本でなくWorkerの側に置いた。Workerを新しくした後も、動いているコンテナは古いイメージのままである。台本が無いと、止める前の保存まで落ちる

### 値を隠すために1つ残す理由

全部外すと、execと会話は同じ利用者で、同じ権限になる。カーネルは、相手が自分に無いcapabilityを持つときだけ、`/proc/<pid>`の環境変数、メモリ、fdの読み出しを断る。本番と同じcapabilityを付けた手元のコンテナで、会話の側から読んで比べた（1回ずつ）。

| execの形 | 環境変数 | メモリ |
| --- | --- | --- |
| 20個（直す前） | 断られる | 断られる |
| 全部外す | 読める | 読める |
| 全部外し、値を標準入力で渡す | 値は無い | 読める |
| 全部外し、読み取りの権限が無い`node`で動かす | 断られる | 断られる |
| 1つだけ残す | 断られる | 断られる |
| 同じ1つを残した別のexecから読む | 読める | 読める |
| 違う1つを残した別のexecから読む | 断られる | 断られる |

- 残す2つは、1024より小さいポートで待つ権限と、監査の記録を書く権限である。どちらも、rootの持ち物の書き換えには使えない
- 2つに分けたのは、`t3`の本体が`~/.t3/runtime`にあり、会話が書き換えられるためである。退避の鍵を持つexecと同じものを残すと、書き換えた`t3`の中から鍵を読める。直す前は読めた
- 読み取りの権限が無い`node`を使う形は、約127MBの写しが要り、子の`tar`と`git`には及ばないので採らなかった。別の利用者で流す形は、ファイルの持ち主が変わるので採らなかった

### repoの中で流すgit

repoの`.git/config`と`~/.gitconfig`は、会話が書き換えられる。gitには、repoの設定を読まない方法が無い。`container/repo-git.mjs`が、外の命令を起こす設定を、repoの設定より強い環境変数（`GIT_CONFIG_*`）で打ち消す。repoを開く処理、worktreeの片付け、worktreeに残るものの確認が、この形で流す。

| 設定 | 打ち消し方 |
| --- | --- |
| `core.fsmonitor`、`core.hooksPath`、`.git/hooks`、`core.alternateRefsCommand`、`merge.verifySignatures` | 決まった値で上書きする |
| `credential.helper` | 一覧を空にしてから、actionのhelperだけを足す |
| `core.askPass` | 空の`GIT_ASKPASS`を渡す |
| `core.sshCommand`、`ext::`、`file://`、`vcs` | `GIT_ALLOW_PROTOCOL=https`で、httpsのほかを断る |
| `filter.*`のclean、smudge、process | 名前を読み出してから、1つずつ空にする |
| `gc.recentObjectsHook` | `fetch`と`merge`の後の自動のgcを止める |
| submodule | 中の設定には上の値が届かないので、中を1つずつ同じ形で見る |

前と変わることがある。

- 開くときのcloneと早送りで、repoの`post-checkout`と`post-merge`のhookが動かない。会話と、t3の画面のボタンのgitでは、今までどおり動く
- `~/.gitconfig`の`init.templateDir`を、開くときのcloneで使わない
- `filter`（git-lfsなど）の設定があると、開き直したときに早送りしない。filterを通さずに書き出すと、ファイルの中身が変わるためである
- 本人がoriginをhttpsのほかに変えたrepoは、開き直すと失敗する。sshは、イメージに`ssh`が無いので、前も失敗した

### 確かめたこと

`scripts/exec-caps-check.ts`は、`lib/container.ts`の本物の関数を、本番と同じcapabilityを付けた手元のコンテナに向けて流す。会話と同じ権限で仕込みを置き、rootの持ち物が変わらないことと、Workerが渡す値が`/proc`から見えないことを見る。

| 会話の側の仕込み | 直す前 | 直した後 |
| --- | --- | --- |
| repoの設定、`~/.gitconfig`、hook、filterに書いた命令（repoを開く、worktreeを見る、片付ける） | 20個のcapabilityで動き、rootの持ち物に書けた | 動かない |
| `~/.t3/runtime`の`t3`の書き換え | 20個のcapabilityで動き、rootの持ち物に書けた | 会話と同じ権限で動き、書けない |
| `/tmp/agent-cloud`の下を、rootの持ち物へのsymlinkに替える | `managed-settings.json`、`guard.mjs`、`requirements.toml`が書き換わるか消えた | 変わらない |
| `/proc`から、退避の鍵、GitHubの目印、repoの環境変数、T3 Codeのトークンを読む | 読めない | 読めない |
| 書き換えた`t3`の中から、退避の鍵を読む | 読めた | 読めない |
| gitの`trace2.envVars`で、GitHubの目印をファイルに書き出させる | 書き出せた | 書き出せない |

値を読めないことの試験は、1つ残すのをやめると6件とも落ちることを見た。

本番のコンテナにはdocker execが無いので、`scripts/exec-caps-inside.sh`をt3の画面の端末で流して見る。会話の側から`/proc`を見張り、Workerのコマンドが動く間の、capability、`no-new-privs`、環境変数を開けるかを記録する。値は読まない。本番と同じcapabilityを付けた手元のコンテナで、値を渡す`repo-env.mjs put`は`net_bind_service`だけ、`t3 auth session issue`は`audit_write`だけ、ほかは0と出た。

capabilityを外すと、会話が`chmod 000`にしたファイルが1つあるだけで、保存の`tar`が落ちた。保存は、読めないものがあったときだけ、持ち主の読む権限を足してもう1度まとめ、動いているコンテナの権限を元に戻す。戻した後のファイルには、持ち主の読む権限が付いたままになる。worktreeの片付けも、読めないか書けないディレクトリに権限を足してから見る。

### 残ること

- 会話が書き換えた`~/.t3/runtime`の`t3`は、Workerのexecの中で動く。rootの持ち物は書けないが、その`t3`自身が出すT3 Codeのトークンは読める。署名鍵は前から会話の側で読める（docs/09の「歯止め」）
- Workerのexecの中で動いた仕込みには、祖先にAIがいない。`gh`、`git`、`t3`のラッパーは、本人の操作と見なして通す
- gitの打ち消しは、知っている設定だけが相手である。漏れがあれば、仕込みは会話と同じ権限で動く。filterの名前を読んでから流すまでの間に足されたものも同じである
- execの引数は`/proc/<pid>/cmdline`で誰でも読める。値は引数に入れない
- 手元のDockerのexecは初めからcapabilityを持たないので、残す1つも無い。手元の開発サーバーでは、会話の側からexecの環境変数を読める
- Workerを新しくした後も古いイメージで動いているコンテナには、`state.mjs left`が無い。No projectの会話のつなぎは、worktreeに残るものを確かめられず、ブランチの名前をいつも出す。古い`state.mjs`は読めないファイルに権限を足さないので、会話が読む権限を外したファイルがあると、保存が落ちる見込みである。どちらも、イメージを替えて起こし直すまでの間だけである。後者は確かめていない
- 本番（Cloudflare）では、まだ確かめていない

## 残っている危険

- 値は読めないが、コンテナの中から使うことはできる。目印を付けてGitHubのAPIやgitを呼べば、預けたトークンの権限で動く。Workerは、どのスレッドからの要求かを見分けられない。どの会話も同じ利用者で動き、目印も秘密ではないためである。なので、`main`では、runのスレッドでも、預けた全部のトークンが届く範囲を使える。`main`以外の台では、書き込みをその台のrepoに、gitとRESTの読みを同じownerに絞るが、GraphQLの読みは絞れない（「台のrepoに絞る」）。Workerが断るのはrepoの設定の変更と、台の範囲の外への書き込みだけで、ほかは歯止め（コマンドを見るだけで、回り道がある）に頼る。トークンは、runを流すrepoだけに絞ったfine-grainedのものを使い、GitHubのブランチの保護かrulesetを有効にする
- propsにはコンテナのidが入り、Workerはどのコンテナからの要求かを見分けられる。`main`以外の台には、その台のrepoに使うトークンだけを付け、行き先を照合する（#65）。`main`にある会話への続きのrunは`main`で動くので、そのrunからの要求は絞られない
- Claudeの値も、許した4つの道ではコンテナのどのコマンドからも使える。推論を呼んで利用枠や料金を使うことと、organizationがClaude Codeに配る設定を読むことはできる
- `/v1/messages`の本文には、Filesのファイル、コードを実行するコンテナ、会話のスレッドのIDを書ける。同じworkspaceのIDを知っていれば、その中身を推論に使えるおそれがある。一覧を取る道は断っているが、本文は調べていない。確かめてもいない
- MCP connectorは、呼ぶ側が書いたURLとトークンでつなぐ機能で、文書にはclaude.aiのコネクタをIDで指す方法が無い。ただし、setup-tokenのときだけ使える項目が本文にあるかは確かめていない
- コンテナは外のどこへでも通信できる。値はコンテナに無いので送れないが、repoの中身は送れる
- repoの環境変数の値は、コンテナの中のClaude Codeが読める。Claudeが読んだissueやファイルに隠れた指示（プロンプトインジェクション）で、外へ送られうる。コンテナは外のどこへでも通信できるためである。画面は保存する前にこのことを示す。漏れても困らない値を、範囲を一番絞って保存する
- 1台のコンテナの中では、全部のプロセスが同じ利用者で動く。別のrepoのセッションの環境変数には入らないが、`/tmp/agent-cloud/env/`のファイルは、どのrepoのセッションからも読める。runの専用のコンテナ（[docs/10](10-containers.md)の「runの台」）にも、いまは全部のrepoの分を書く。そのrepoの分だけに絞ることは、まだしていない
- 「足りない変数」は、コンテナの中のClaudeが書ける入口である。偽の名前を知らせて、本物の秘密を保存させる手口がありうる。名前の形と数はDurable Objectが確かめるが、保存するかは持ち主が決める。画面の警告にも、Claudeに頼まれたというだけで保存しないよう書いた
- `CLAUDE_ENV_FILE`はClaude Codeが`~/.claude`の下に作るので、Claude Codeは自分で書き換えられる。Bashのたびに実行されるので、歯止め（PreToolUseのhook）が見ないコマンドを走らせる回り道になる。これはrepoの環境変数を足す前から、Claude Codeに元からある回り道である
- 決まった宛先へのHTTPの認証の値を、ClaudeやGitHubと同じ中継で付ける形は作っていない。理由は4つある。interceptはstartの前に登録するので、宛先を足すたびにコンテナを起こし直すことになる。Workerは、どのrepoの要求かを見分けられない。OSの証明書の置き場を読まないクライアントは通らない見込みである。値を付けられるのはヘッダだけである
- t3のAPIと`/ws`の答えは、コンテナが決める。乗っ取られたコンテナは、Workerが返すt3の画面に、偽の会話や偽のボタンを描かせられる。画面のファイルはWorkerが返し、コンテナの答えは同じoriginのscriptとして動かない（[docs/10](10-containers.md)の「画面をWorkerが返す」）
- t3は既定の目印を最長5分覚える。値はWorkerが付けるので、画面で消すとPRボタンもpushもすぐに通らなくなる。この動きは確かめていない

- `main`の設定の写しに入ったhook、skill、pluginは、`main`以外の台でも動く。runの台では、信用できないissueを読むClaude Codeの下で動く。`main`の会話で入れる前に、中身を確かめる
- Codexとagyのログインの情報は、コンテナの中の全部のプロセスと同じ利用者のファイルにある。コンテナの中のClaude Code、Codex、agyのどれからも読める。APIのrunで信用できないissueを読むClaude Codeも含む。読んだものは、コンテナから外へ送れる。CodexとAntigravity CLIを使わない人は、t3の設定で有効にしないでおけば、ファイルはできない
- Codexとagyの会話に付く歯止めは、gitのhookと`gh`のラッパーだけである。`git push --no-verify`と、t3の道具でPRをマージする操作は止まらない。付くものと付かないもの、残る回り道は、docs/09の「歯止め」にある

## 未確認

- 中継を入れた後の、長いターンと、T3 CodeのPRボタン
- 本番のコンテナをrootで探すこと。本番で探したのは、nodeの利用者が読める範囲だけである
- 本番で、別のrepoのセッションのBashに、repoの環境変数が入らないこと
- 本番で、runのclaudeに`DISABLE_TELEMETRY`と`CLAUDE_CODE_DISABLE_ARTIFACT`が届くこと。確かめたのは会話のclaudeだけである
- 本番で、T3 Codeの利用統計の送信が0件になること。手元のDockerでだけ確かめた
- 本物のsetup-tokenで、許した2つの`GET`が何を返すか。手元では、偽のsetup-tokenを預け、`/v1/messages`だけを試験用のAPIキーに付け替えて動かした。2つの`GET`には401が返り、ターンは終わった
- 本物のsetup-tokenで`/v1/mcp_servers`がコネクタの一覧を返すか。[Authentication](https://code.claude.com/docs/en/authentication)には、setup-tokenは"can't establish Remote Control sessions or fetch claude.ai connectors"とある。Anthropicの側で断られる見込みだが、呼んでいない
- 対話のclaudeで`/usage`の画面を開いたときの要求。`/api/oauth/usage`への要求は出なかったが、画面が開いたことは確かめられなかった
- setup-tokenの経路（`Authorization: Bearer`）で、応答が途中から順に届くか。本番でrunは終わったが、届き方は見ていない
- Git LFSの中継。`uploads.github.com`への添付のアップロード
- 本物のfine-grained tokenでの一覧、clone、push、`gh pr create`、PRボタン。試したのは`gh auth token`の値とclassic tokenだけである
- 本物の2つのownerでの振り分け。偽のトークン2本での振り分けは`scripts/github-routing.sh`で確かめた
- 本番の台からの要求の絞り込み（#65）。runの台からのpushと`gh pr create`が通り、範囲の外への書き込みが403になること。mutationを確かめる往復のCloudflareの上での時間。試験は、台帳と台のDurable Objectを分けた偽物の上と、手元のghが送ったGraphQLの本文で行った
- organizationの承認、classicの禁止、SAMLのときの実際の表示
- 大きいrepo、Git LFS、submodule
- 手元の開発サーバーで、しばらく空けた後の最初の読み込みが502になることがあった原因。本番では、ターンの直後の8回と、65秒空けた後の4回の読み込みで出なかった
