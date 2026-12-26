# 開発に加わる

English: [CONTRIBUTING.md](CONTRIBUTING.md)

このrepoのissueとPRは、持ち主が日本語で書いています。あなたが出すissueとPRは、英語でも日本語でもかまいません。安全の問題は[SECURITY.ja.md](SECURITY.ja.md)のとおりに報告してください。コードの細かい決まりは[CLAUDE.md](CLAUDE.md)にあります。このrepoをClaude Codeで開くと、Claude Codeが読み込みます。

## 個人の情報を書かない

issue、PR、コミット、CIのログは公開されます。出す前に、メールアドレス、アカウントのID、自分の導入のドメイン、Cloudflare Accessの値、手元のパス、非公開のrepoの名前、鍵とトークンを消してください。画面の写真も確かめてください。例には`example.com`を使ってください。

## PRを出す前に

```sh
bun install --frozen-lockfile
bunx void prepare
bun run typecheck
bun test
bun run build
```

`container/`を変えたときは、次も流してください。Dockerが要ります。Cloudflareには触りません。

```sh
docker build --platform linux/amd64 -t yonabe:ci container
./scripts/state-roundtrip.sh yonabe:ci
./scripts/github-routing.sh yonabe:ci
bun scripts/exec-caps-check.ts yonabe:ci
```

最後の台本は、Workerがコンテナで流すコマンドの権限を確かめます。`lib/container.ts`か`lib/exec-caps.ts`を変えたときも流してください。GitHubの公開のrepo（`octocat/Hello-World`）を、トークンを使わずにcloneします。

この台本は、全部通ると0で終わります。確かめた期待が1つでも外れると、`FAIL`と書いて1で終わります。外れた期待は無いが、確かめを終えられなかった項目があると、`UNVERIFIED`と書いて3で終わります。3は、Dockerが命令を始められなかったときや、値を見張るプロセスの記録が取れなかったときに出ます。3で終わった回は通過に数えず、流し直してください。

CIは、PRのたびと`main`へのpushのたびに、この全部を流します。手元で動かす方法は、READMEの[開発](README.ja.md#開発)にあります。

T3 Codeの版（`container/Dockerfile`の`T3_VERSION`）を上げるときは、`bun scripts/t3-client.ts update`で`container/t3-client.json`を作り直してください。Workerが返すT3 Codeの画面の一覧で、違うとビルドとイメージの組み立てが止まります。あわせて、`scripts/project-link-check.sh`、`scripts/chat-check.sh`、`scripts/codex-hook-check.sh`、`scripts/routing-check.sh`、`scripts/transcript-read-check.sh`も流してください。Codexの版を上げるときも、`scripts/codex-hook-check.sh`を流してください。`client/chat.js`を変えたときは、`scripts/chat-check.sh`を流してください。`lib/routing.ts`、`lib/relay.ts`、`lib/t3-client.ts`、`client/environment.js`、`lib/unit-page.ts`、`client/unit.js`のどれかを変えたときは、`scripts/routing-check.sh`を流してください。`lib/relay.ts`、`lib/transcript-view.ts`、`client/transcript.js`のどれかを変えたときは、`scripts/transcript-read-check.sh`を流してください。この5つはCIでは流れません。`scripts/project-link-check.sh`と`scripts/codex-hook-check.sh`はDockerだけで動きます。`scripts/routing-check.sh`と`scripts/transcript-read-check.sh`は、Dockerと`agent-browser`が要ります。`scripts/chat-check.sh`は、動いているYonabe、`agent-browser`、T3 Codeの2つの会話が要ります。使い方は、それぞれのファイルの先頭にあります。

PRには、何を変えたかと一緒に、なぜ変えたかを書いてください。

### 個人の値の検査

`bun test`は、Gitが追跡するファイルに個人の値が無いかを調べます。見つけるのは、トークン、ID、メールアドレスのように形で分かる値です。自分のドメインや名前も調べるには、`.private-values`に1行に1つ書いてください。このファイルはGitに入りません。

CIは、持ち主の一覧をsecretから読みます。GitHubはforkからのPRにsecretを渡さないので、そのPRのCIは形で分かる値だけを調べ、警告を出します。この警告でCIは失敗しません。

### 課金が止まらなくなる書き方

Durable Objectsには支出の上限がありません。alarm、タイマー、再試行、ループ、SQLを足すか変えたら、次のコマンドで出た行のうち、自分が触ったものを全部見てください。

```sh
rg -n -g '*.ts' -e 'setAlarm\(' -e 'async alarm\(' -e 'set(Interval|Timeout)\(' -e '\.accept\(\)' -e 'while \(' -e 'for \(;;\)' -e 'sql\.exec|\.prepare\('
```

- alarmが次のalarmを予約するのは、コンテナが動いているときか、待っている仕事があるときだけにしてください。すぐに動くよう予約するのは、待っている仕事があるときだけにしてください
- 再試行には回数の上限を付け、待つ時間を延ばしていってください
- constructorでalarmを予約するのは、予約が無いときだけにしてください
- ループの中で、上限なしに保存先を1行ずつ読み書きしないでください

確かめたことは、PRの「Runaway cost」の欄に書いてください。

### 台本の後始末

`scripts/`の台本で後始末を登録するときは、`trap ... EXIT`でなく`scripts/on-exit.sh`の`on_exit`を使ってください。成功で抜けるところでは、`exit 0`でなく`finish`を呼んでください。macOSの`/bin/bash`（3.2）では、`set -eu`と`EXIT`のtrapを持つ台本が未定義の変数で止まると、終了コードが0になることがあります。`on_exit`は、`finish`を通らずに終わった台本の終了コードを1にします。この決まりは`bun test`が確かめます。

### 画面から読んだ値

`scripts/cloud.sh`で画面から読んだ値（`ab`、`js`、`api`と、それらを呼ぶ関数の出力）は、先に`x=$(...)`の形で変数に入れてください。bashの`set -e`が`$( )`の失敗で止まるのは、代入の右辺全体に置いたときだけです。`case`の語、`[ ]`の中、コマンドの引数、`<<<`、`<( )`、1つの代入に2つ並べた`$( )`では、読めなかった空の値で先へ進みます。その結果、確かめていないのに成功と出して0で終わります。

関数の中の代入は、関数が`||`、`&&`、`if`の下で呼ばれると、失敗しても止まりません。関数の中では`|| die "..."`で受けてください。読めない回を「まだ」と読んで待ち続けるときは、`|| x=""`のように書きます。この決まりは`bun test`が確かめます。

`scripts/`のほかの台本では、空か0を期待する比較に、読み込み（`curl`、`docker`、`agent-browser`と、それらを呼ぶ関数）の`$( )`をそのまま渡さないでください。読めなかった`$( )`は空になり、`grep -c`と`wc`は空を数えて0を出します。そのため、「値が無い」「何も出ない」「0件」を確かめる比較は、読めなかった回も通ります。先に`x=$(...)`で変数に入れるか、空でない値と比べる形（`JSON.stringify`の`""`など）にしてください。変数に入れるのは、関数の外で行うか、`|| ...`で受けてください。`local x=$(...)`と、`||`、`&&`、`if`の下で呼ばれた関数の中の代入は、読めなくても止まりません。`2>&1`で失敗の文も読む関数は、読めない回に空にならないので、そのまま渡してかまいません。この決まりも`bun test`が確かめます。
