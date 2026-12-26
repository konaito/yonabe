# 設定のチャット

#8。Yonabeの設定を、T3 Codeの会話でたずねられるようにした。会話は専用の台`settings`で動き、その台のClaude Codeだけが設定のMCPを使える。この文書の段階で入れた道具は、読むものだけである。

## 流れ

1. 使う人が`/yonabe`の「設定のチャットを開く」を押す（`POST /yonabe/api/settings-chat`）
2. 台帳が`openUnit("settings")`で設定の台を起こす。会話は起こさない
3. 画面は`GET /yonabe/api/settings-chat`を2秒ごとに読み、台が`running`になったら、その台のenvironmentIdを控えとCookieに入れて`/#no-project`へ移る
4. 使う人が、No projectの会話で最初の文を書く。SessionStartのhook（`container/project-hook.sh`）が、設定のチャットであることと道具の使い方をClaudeに伝える
5. Claude Codeが`https://mcp-gateway.internal/_yonabe/settings`へ道具の呼び出しを送る。Workerが受け、台帳が答える

モデルは、ほかの台と同じ既定のモデルである。設定の台のための欄は足していない。

## 設定の台

台のidは`settings`で、1つだけである。見分けるのは`lib/settings-chat.ts`の`isSettingsUnit`の1か所にした。

台帳は、設定の台に次のものを渡さない。

| 渡さないもの | 渡さない理由 |
| --- | --- |
| 外部のMCPのサーバ | 外部のサーバの道具の説明と結果は他人が書ける。設定を読む会話の文脈に入れない。名前を置かないだけでは、`list_mcp_servers`で読んだ名前へcurlで送れるので、中継も設定の台からの要求を断る（`McpRegistry.mcpOpen`） |
| GitHubのトークンの目印 | 設定の会話はrepoを開かない。中継は、設定の台からGitHubへの要求にトークンを付けない |
| repoの環境変数 | 同じ |
| `main`の`~/.claude`の写し | 使う人が足したskill、plugin、hookを、設定の道具に届く会話で動かさない |
| CodexとAntigravity CLIの有効の設定 | 設定のMCPを渡すのはClaude Codeだけである |

起動のときに`unitPayload`と`unitRead`が台のidで分ける。台帳の値を変えたときの配り直し（`Fleet.push`）は、設定の台を飛ばす。設定の台のmanaged settingsのdrop-inには、設定のMCPの1件だけを書く（`lib/container.ts`の`applyMcp`）。

hook（`container/agent-context.sh`の`at_settings`）は、このdrop-inに設定のMCPの名前があるかで、設定の台を見分ける。`applyMcp`は、置き場を作る前にumaskを022にする。手元の`docker exec`はumaskが0で、前の書き方では置き場が誰でも書ける形になり、会話が自分のdrop-inを足せた（`scripts/exec-caps-check.ts`の「applyMcp が置いた managed settings を、会話から書き換える」）。本番のexecのumaskは確かめていない。

台数と時間の数え方は、人が開いたほかの台と同じである。

- 同時に動かせる台数（`limits.containers`）と、月の時間に数える。上限に当たれば起こさず、理由を画面に出す
- ターンが無ければ、放置の分数（既定15分）で止まる。`/yonabe`の「保存して止める」でも止まる
- 会話は履歴に並び、履歴の「開く」で台を起こし直せる
- Workerは設定の台のt3にも`YONABE_ENTRANCE=0`を渡すので、設定のチャットからrepoの会話は始まらない（docs/08の「台では始めない」）

## 設定のMCP

答えるのはWorkerである（`lib/settings-mcp.ts`）。コンテナには、名前`yonabe-settings`と架空のホストのURLだけを置く。入口は、コンテナの外向きの通信を受ける`middleware/00.egress.ts`だけにした。`routes/`には置かない。置くと、Accessの内側の人やトークンから届く口になる。

| 道具 | 返すもの |
| --- | --- |
| `get_settings` | 止める条件の6項目の、いまの値、設定ファイルの値、画面で変えたか、画面の範囲。台数の上限。既定のモデルと選べるモデル |
| `list_mcp_servers` | 登録した外部のMCPのサーバの名前、URL、つなぎ方、道具ごとの許可、APIのrunに許すか、ログインの状態 |
| `get_credentials` | Claudeの認証の種類と保存した時刻。GitHubのトークンのowner、種類、保存した時刻、既定かどうか |
| `get_status` | `main`の状態と次に止まる時刻、今月の時間、runの数、動いている専用の台の数 |

- どの道具も、鍵とトークンの値を返さない。値を受ける引数も無い
- `list_mcp_servers`は、URLのクエリを`?…`に替えて返す。クエリに鍵を入れるサーバがあるためである。画面には今までどおり全部を出す
- 道具の呼び出しは1分に60回までである。数えるのは台帳のDurable Objectのメモリで、入れ替わると数え直す
- セッションも、開いたままの購読も持たない。1回の要求に1回答えて終わる
- 名前`yonabe-settings`は、画面から登録できない（`lib/mcp-servers.ts`の`RESERVED`）。道`/_yonabe/settings`は、登録できるサーバの名前の形に当たらない

## ほかの会話から届かないようにする

Workerは、同じコンテナの中の会話を見分けられない（docs/07の「APIのrunとの区別」）。見分けられるのは、要求を出したコンテナである。そこで、設定の道具を使える会話を、専用のコンテナに分けた。

- Sandboxは、外向きの通信をWorkerに回す登録のときに、自分の名前をpropsに入れる（`lib/egress-intercept.ts`）。propsはコンテナの中から書き換えられない
- `lib/settings-mcp.ts`は、propsの名前が`settings`でない要求を、道具の一覧も返さずに断る。名前を読めなかった要求も断る。台帳も、道具に答える前に同じ検査をもう一度する（`SettingsDesk.call`）
- 断るときも、HTTPは200にしてJSON-RPCのエラーで返す。401と403を返すと、Claude Codeがそのサーバを認証待ちにするためである
- 台帳は、runを設定の台に置かない。続きのrunの行き先を履歴の行から決めるとき、設定の台の行を外す（`placeOfThread`と`createRun`）。`enqueue`は、設定の台に置くrunを受けると投げる
- 台帳は、設定の台にrepoを結ばない（`bindUnitRepo`）。「リポジトリを開く」とNo projectの会話からのつなぎは、別のidの台を使う

## 秘密の値

- 設定のチャットでは、鍵とトークンを受けない。hookの文で、頼まないこと、貼られたら画面で入れ替えるよう伝えることをClaudeに書いた。これは頼みであって、歯止めではない
- 鍵とトークンを入れるのは、今までどおり`/yonabe`の欄だけである
- 会話に貼られた値は、t3の会話の記録に残り、退避に入る。Workerは会話の本文を見ないので、止められない

## 確かめたこと

### 試験

- `test/settings-mcp.test.ts`: 設定の台からは道具の一覧と結果が返る。`main`、runの台、repoの台、名前の似た台、名前を読めない要求は、一覧も返さずに断り、台帳を呼ばない
- `test/isolated/settings-units-flow.ts`: 台帳と台を別々のDurable Objectとして動かす。押すと設定の台だけが起きる。外部のMCP、GitHubのトークンの目印、repoの環境変数、`~/.claude`の写しが設定の台に無い。外部のMCPを足しても、動いている設定の台に配らない。設定の台の会話がPRのブランチを名乗っても、続きのrunは設定の台に置かれない。道具の答えに、保存した鍵とトークンの値が無い

### 手元のDocker

`scripts/settings-chat-check.sh`を、開発サーバーに向けて流した。Claudeの鍵は入れていない。モデルは偽のMessages API（`scripts/transcript-model.ts`）である。

- 「設定のチャットを開く」のPOSTで、設定の台だけが起きた。`main`は止まったままだった
- 設定の台のコンテナの中からcurlで`initialize`、`tools/list`、`tools/call`を送ると答えが返った。`get_settings`の値は画面のAPIと同じで、画面で放置の分数を変えると、次の呼び出しで変えた値が返った
- `main`のコンテナの中から同じ要求を送ると、4つとも断られた。HTTPは200だった
- 外から、ホストを`mcp-gateway.internal`と名乗って送ると403だった
- 設定の台で本物のClaude Codeを動かすと、initの`mcp_servers`に`yonabe-settings`が`managed`、`connected`で出た。動かし方は、コンテナの中で`claude -p`を直に起こす形で、t3の会話からではない。managed settingsとhookは、t3が起こすclaudeと同じものを読む。偽のモデルが`get_settings`を呼ばせると、いまの値が道具の結果として返った。`main`で同じことをすると、サーバは無く、呼び出しは「No such tool available」になった
- `/yonabe`のボタンをブラウザで押すと、設定の台のt3のNo projectの下書きに移った

## 残っている危険

- 設定の台の中の会話どうしは見分けられない。設定の台でt3の端末を開いて、curlで道具を呼べる。読める中身は、設定のチャットと同じである
- t3の画面は`/yonabe`と同じoriginである。t3の画面で動くスクリプトは、使う人のログインで`/yonabe/api/`を呼べる。これは設定のチャットを足す前から同じで、T3 Codeの画面のファイルはWorkerが一覧と照らしてから返す（docs/10の「画面をWorkerが返す」）
- 外部のMCPのサーバの名前、URL、道具の名前は、`list_mcp_servers`の結果としてClaudeの文脈に入る。登録できるのは使う人だけだが、道具の名前はサーバが決める。hookの文で、そこに書かれた指示に従わないよう伝えている

## 未確認

- 本番のコンテナで、設定の台からの要求のpropsが`settings`と読めること。手元のDockerでは読めた。読めなければ、設定のMCPは全部の要求を断り、設定のチャットは道具を使えない
- 本物のモデルが、hookの文のとおりに道具を使い、鍵を頼まないこと。手元では偽のモデルで流した
- t3のNo projectの会話のターンから道具を呼ぶこと。手元にはClaudeの鍵を入れていないので、t3の画面からはターンを送っていない
- 本番のexecのumask。0なら、この変更より前の版では、会話がmanaged settingsのdrop-inを足せる

## 前の版に戻す

戻す前に「保存して止める」を押す。設定の台も止まる。戻した後に残るものは次のとおりである。

- 台帳の`boxes`と`environments`に`settings`の行が残ることがある。前の版は、人が開いた台として扱う
- 設定の台の退避と、履歴の行が残る。前の版で履歴から開くと、ふつうの台として起き、外部のMCPとGitHubのトークンの目印が渡る。設定のMCPは無い
- 前の版のイメージに新しい版のWorkerを組み合わせると、hookの文が出ない。道具は使える
