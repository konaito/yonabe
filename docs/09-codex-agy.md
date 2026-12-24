# CodexとAntigravity CLIを、t3の画面の会話で使う

Refs #10。t3の画面の会話で、Claude Codeに加えてCodexとAntigravity CLI（agy）を選べるようにした。ログインは、使う人が自分のコンテナの中で自分のアカウントで行い、止めて起こした後も残す。確かめ方は「実際に試した」「文書かソースで読んだ」「未確認」に分けて書く。

2026-12-17に、Cloudflareの上の持ち主の環境で、c494a69の版を本物のアカウントで確かめた。Codexとagyのどちらにもログインでき、1ターンずつ返事が来た。止めて起こした後も、入り直さずに前の会話の続きに返事が来た。t3の権限はfull accessで、どれも1回ずつである（「持ち主の環境で試した」の節）。

同じ日に、67d5cddの版でほかの権限も試した。Autoでは、Codexのコマンドが1つも動かなかった（「持ち主の環境で、権限を変えて試した」の節）。

その後、#24でAutoのコマンドが動くように直した。手元のDockerで本番と同じcapabilityの形を作り、偽のモデルで確かめた。直した版のAutoの会話は、Cloudflareの上では動かしていない（「Codexのサンドボックス」の節）。

## 決めたこと

- 対象は、t3の画面で人が進める会話だけである。`POST /api/runs`、ラベルから頼むrun、MCPから頼むrunは、Claude Codeのままにする。歯止めの多くがClaude Code専用だからである（「歯止め」の節）
- 既定のモデルと、新しい会話の既定は、今までどおりClaude Codeにする
- Codexとagyはイメージに焼く。版を固め、`$HOME`の外に置く（「イメージに焼く理由」の節）
- t3の設定のProvidersで、CodexとAntigravityを既定で止めておく。使う人が自分で有効にする。使わない人の起動の時間、メモリ、退避は、焼く前と比べて計測のばらつきより大きな差が出なかった
- Codexのログインと会話は退避に入れる。agyのログインと会話は、もともと退避に入る場所にある
- Claude.aiのログイン（`.credentials.json`）を退避しない決まりは変えない

## 入れたもの

| | 版 | 置き場 | 確かめ方 |
| --- | --- | --- | --- |
| Codex | 0.178.0 | npmの`@openai/codex`。`/usr/local/bin/codex` | npmの版。ビルドの時に`codex --version`を照らす |
| agy | 1.5.32 | `/opt/antigravity-cli/antigravity`。`/usr/local/bin/agy`から指す | Googleの配布のmanifest（`antigravity-cli-auto-updater`の`manifests/linux_amd64.json`）が示すURLとsha512。ビルドの時に`agy --version`を照らす |

どちらもrootの持ち物である。版を上げるときは`container/Dockerfile`を直す。t3の画面から入れた版は`$HOME`の下に入り、退避に入らない。イメージに焼いたCodexは、t3の設定の「Update」がnpmで`/usr/local`を書き換えようとするので、#24の後は上げられない見込みである（docs/03の「T3 Codeからcapabilityを外す」）。agyの「Update」の入れ先と、止めて起こした後にどの版が動くかは、確かめていない。

## t3の画面から入れたときの置き場（実際に試した）

手元のDocker（linux/amd64）で、イメージのt3 0.1.16の画面から入れて見た。

| | 画面の操作 | 入った場所 | 大きさ |
| --- | --- | --- | --- |
| Codex | 最初の画面の「Set up Codex」 | 公式の`install.sh`が`~/.codex/packages/standalone/`に0.178.0を入れ、`~/.local/bin/codex`から指す | `~/.codex`全体で595MB。うちバイナリ430MB、`~/.codex/.tmp/plugins`が110MB |
| agy | 「Set up Antigravity」 | `~/.local/bin/agy`（1.5.32）。会話とログインの置き場は`~/.t3/userdata/providers/antigravity/<id>/` | バイナリ355MB |

`~/.codex`と`~/.local`は、もとの退避の外である。画面から入れるだけでは、止めるたびにバイナリもログインも消える。`~/.t3/userdata`は退避に入るので、agyの会話とログインの置き場は、もとから退避に入る。

## ログインの手順

### Codex（持ち主の環境で、本物のアカウントでログインした）

持ち主の環境では、ChatGPTのアカウントで、次の手順3の端末からログインした。Providersに「Authenticated」と出た。

1. ChatGPTのセキュリティの設定で、device codeでのログインを有効にする。workspaceのアカウントは、管理者がworkspaceの権限で有効にする（[Codexの認証の文書](https://developers.openai.com/codex/auth/)。手元で読んだときは、learn.chatgpt.comに転送された）
2. t3の設定のProvidersで、Codexを有効にする。有効にする前は「Not installed.」と「Install Codex」のボタンが出るが、ボタンは押さない。有効にすると「Installed.」に変わる
3. Yonabeで開いたt3の会話の画面の右上の「Toggle terminal drawer」で端末を開き、`codex login --device-auth`を入れてEnterを押す。手元のパソコンの端末で打つと、手元のCodexがログインし、コンテナのCodexはログインしない。行の頭が`node@`の端末が、コンテナの中の端末である
4. 端末に出たURL（`https://auth.openai.com/codex/device`）を自分のブラウザで開き、端末に出た一時コードを入れる。コードは15分で切れる
5. t3の設定のProvidersで「Refresh provider status」を押し、Codexに「Authenticated」と出るかを見る

有効にした後の画面は「Sign in from Codex's provider settings, or run `codex login`」と案内するが、t3の設定のCodexの「Sign in」は使えない。出るのは「Open browser」と「Copy sign-in link」で、ブラウザでログインして戻ってくる形である。段1で試した同じ形のボタンは、戻り先が`http://127.0.0.1:1455/auth/callback`で、コンテナの中にしかないので戻れなかった。t3の最初の画面（Welcome）のサインインには「Other ways to sign in」の「Use a terminal」があり、同じ端末の形で進められた。Yonabeはt3を新しい会話の画面で開くので、手順には端末を書いた。

ログインの情報は`~/.codex/auth.json`に置かれる。Codexの文書によると、`cli_auth_credentials_store`が`file`なら`auth.json`に、`keyring`ならOSの置き場に置き、`auto`は置き場が無ければ`auth.json`に置く。コンテナにはキーリングが無い。持ち主の環境で、本物のアカウントでログインした後は、ログインの情報が`~/.codex/auth.json`にあり、権限は600だった。

### agy（持ち主の環境で、本物のアカウントでログインした）

持ち主の環境では、Providersの「Sign in」からGoogleのアカウントでログインし、Providersに「Authenticated」と出た。次の手順3から5の画面の文言は、手元のDockerでログインの手前まで進めたときに見たものである。

1. t3の設定のProvidersで、Antigravityを有効にし、一覧のAntigravityを選ぶ
2. Accountの「Sign in」を押す
3. 「Open browser」を押す。開かないときは「Copy sign-in link」で写して、自分のブラウザで開く
4. Googleのアカウントでログインすると、`antigravity.google`の画面にコードが出る
5. t3の画面の「Code from the Antigravity page」の欄に貼り、「Connect」を押す

t3の設定の「Sign-in method」には、Googleのアカウントのほかに、Gemini APIのキーとAgent Platformがある。この変更では、Googleのアカウントの形だけを見た。

t3は`agy acp --gemini-dir ~/.t3/userdata/providers/antigravity/<id> --app-data-dir antigravity-acp --login`を動かす。戻り先は`https://antigravity.google/oauth-callback`で、コードを貼る形なので、コンテナが遠くにあっても使える。

端末の`agy login --no-browser`は使わない。t3が使う置き場の外にログインを書く見込みのためである。agyの中の文字列`invalid token store config (product=%q, appDataDir=%q)`から、トークンの置き場は`--app-data-dir`で決まると読んだ。

### agyのトークンの置き場

持ち主の環境で、本物のアカウントでログインした後は、トークンが`~/.t3/userdata/providers/antigravity/<id>/antigravity-acp/antigravity-oauth-token`にあり、権限は600だった。同じ`antigravity-acp/`の下には`cache/acp-auth-state.json`（600）もあった。`antigravity-acp`は、t3がagyに渡す`--app-data-dir`の値である。

なぜファイルに置かれるかは、次のとおりソースで読んだ。確かめてはいない。agyの公式の文書には、OSのキーリングに置くとだけ書いてある。ファイルに置く形は書いていない。t3 0.1.16は、agyに次の環境変数を渡す。

- `AGY_ACP_FORCE_FILE_STORAGE=1`
- `SSH_CONNECTION`（SSHの上で動いていると思わせ、キーリングを使わせない）
- `GEMINI_HOME`（`~/.t3/userdata/providers/antigravity/<id>`）

agy 1.5.32の変更の記録には、D-Busのセッションが無い環境（画面の無い機械とコンテナ）ではキーリングを使わない、と書いてある。このため、ログインは`GEMINI_HOME`の下のファイルに置かれる見込みだった。持ち主の環境で見た置き場は、この見込みと合う。どの環境変数が効いたかは確かめていない。straceで確かめようとしたが、手元の試験の機械はamd64をエミュレートしていて、システムコールを読めなかった。

## イメージに焼く理由

使わない人の起動に測れる差は無く、増えるのはイメージの大きさだけだった。使う人は、焼かないと起動のたびに入れ直すことになる。このため焼く形を採った。

### 使わない人の起動（実際に試した）

`scripts/measure-image.sh`で、焼く前、焼いた後（Yonabeの既定で止める）、焼いた後で有効のまま（既定を書かない）の3つを、この順に交互に5巡起こした。1試行ごとに新しいコンテナを起こす。手元のMac（Docker Desktop、linux/amd64のエミュレート）で、load averageは6から14だった。ほかのセッションのコンテナも動いていた。

| 中央値（最小から最大、各5回） | 焼く前 | 焼いた後 | 焼いた後で有効のまま |
| --- | --- | --- | --- |
| `start-t3.sh`からt3が200を返すまで | 10.0秒（8.0〜16.8） | 10.4秒（9.2〜18.0） | 10.5秒（8.7〜11.4） |
| 開いて30秒後のプロセスのRSSの合計 | 671MiB（647〜674） | 659MiB（634〜674） | 683MiB（659〜867） |
| 開いて30秒後の`~/.codex` | 無し | 12KB（5回とも） | 111MB（5回のうち1回は取得の途中の14MB） |
| 動いたままの保存の大きさ | 110,824バイト | 110,057バイト | 229,976バイト |

開くまでの時間とRSSの差は、どちらもばらつきの中にある。この機械の混み具合では、差があるとは言えない。有効のままだとCodexがpluginsの写しを取り、`~/.codex`が111MBになる。写しは退避から外すので、保存は約12万バイト増えるだけである。これはログインしていない手元の値である。持ち主の環境では、本物のログインと1ターンの後に、`~/.codex/plugins/cache`が46MBあった。ChatGPTのアカウントから取り直すpluginで、退避から外した（「退避」の節）。

### イメージの大きさ（実際に試した。各1回）

| | 焼く前 | 焼いた後 | 差 |
| --- | --- | --- | --- |
| 展開した大きさ（`docker image inspect`） | 1,253,474,217バイト | 2,036,153,798バイト | +782,679,581バイト |
| `docker save`を`gzip -6`で縮めた大きさ | 495,629,769バイト | 788,152,744バイト | +292,522,975バイト |

Cloudflareでイメージを引く時間そのものは測っていない。持ち主の環境で、画面の「起動して開く」を押してからt3の画面が描かれるまでを測った（`scripts/cloud.sh`の`start`が出す`openSeconds`）。

| 起動 | CodexとAntigravity | 時間 |
| --- | --- | --- |
| 前の版 | - | 32.4秒 |
| この版をデプロイした直後の最初の起動。ログインの前 | オフ | 58.2秒 |
| この版の2回目の起動。ログインの前 | オフ | 22.0秒 |
| ログインと1ターンの後に、止めて起こした起動 | オン | 20.5秒 |

どれも1回ずつなので、版やオンとオフで差があるとは言えない。最初の起動が長かった理由は分からない。standard-1のディスクは8GBである。イメージがこのディスクに数えられるかは確かめていない。数えられるとすると、8GBのうち約2.0GBを使う。

### 使わないファイルを消す（#3）

t3の実行環境を焼く`RUN`の中で、使わないファイルを消す。同じ`RUN`の中で消さないと、前の層に残って小さくならない。

| 消すもの | 使わない理由 |
| --- | --- |
| t3の画面のファイル（`client/`） | 画面はWorkerがAssetsから返す（[docs/10](10-containers.md)の「画面をWorkerが返す」）。`index.html`は残す。無いとt3が`/`に503を返し、t3が立ったかを`/`で見るWorkerと台本が待ち続ける |
| `@transcribe-cpp`の`libggml-vulkan.so` | GPU用で、`libvulkan.so.1`の無いこのイメージでは読み込めない。t3の文字起こしの部品が見つける計算の装置は、消す前も後もCPUの1つだった |

ライセンスのファイルは消さない。t3の版を上げて`libggml-vulkan.so`の置き場が変わると、イメージの組み立てが止まる。

2026-12-24に、消す前と後のイメージを各1回測った。

| | 消す前 | 消した後 | 差 |
| --- | --- | --- | --- |
| 展開した大きさ（`docker image inspect`） | 2,102,531,055バイト | 1,899,271,735バイト | −203,259,320バイト（−9.7%） |
| 層ごとに`gzip -6`で縮めた大きさの合計 | 814,459,736バイト | 722,043,058バイト | −92,416,678バイト（−11.3%） |
| うちt3の実行環境の層（縮めた後） | 198,451,058バイト | 106,034,722バイト | −92,416,336バイト |

次のものは消していない。大きさは縮めた後の値である。

- Codexの`codex-resources/voice`（17.3MB）。Codexの音声の機能の部品で、消すと機能を落とす
- `@cursor/sdk`の`dist/esm`と`dist/cjs`（3.8MB）。t3がどれを読むかを確かめていない
- Windows用の`node-pty`のバイナリ（1.2MB）とmusl用のバイナリ（0.7MB）。使わないが、減る量が小さい

Cloudflareでの起動の時間が変わるかは測っていない。

### 画面から入れ、退避に入れない形との比べ

| | 焼く（採った） | 画面から入れ、退避に入れない |
| --- | --- | --- |
| 使わない人の起動 | 上の計測で差は見えなかった | 変わらない |
| 使わない人のイメージ | 縮めて+293MB | 変わらない |
| 使う人の、起動ごとの操作 | 無し | 起動のたびに「Set up Codex」と「Set up Antigravity」を押し、取得を待つ。待つ時間は測っていない |
| 使う人のコンテナのディスク | イメージの中 | `$HOME`の下に約950MB（Codex 595MB、agy 355MB） |
| 版 | 固定し、npmの版とsha512で確かめる | 押した時の最新 |
| ログイン | 退避で残る | Codexの`auth.json`を残すには、どちらの形でも`~/.codex`の退避が要る |

## 退避

### 入れるもの、外すもの

`container/state.mjs`の`PATHS`に`~/.codex`を足した。次のものは、`~/.codex`を頭に固定して外す。

| 外すもの | 理由 |
| --- | --- |
| `packages` | t3の「Update」と画面からの導入が入れるバイナリ。約430MB |
| `.tmp`、`tmp` | Codexが起動のたびに取り直すpluginsの写し。約110MB |
| `log`、`logs_*` | Codexのログ |
| `plugins/cache`の下の、remoteの6つのmarketplace | ChatGPTのアカウントに入れたplugin。Codexが起動のたびに落とし直す（「plugins/cache」の節） |
| `plugins/.remote-plugin-install-staging`、`plugins/.marketplace-plugin-source-staging` | pluginを入れる途中の一時の置き場（「plugins/cache」の節） |

残るのは、`auth.json`、`config.toml`、会話（`sessions/`）、SQLite（`state_5.sqlite`など）、`plugins/data`と、`plugins/cache`の残りである。

### plugins/cache

`~/.codex/plugins/cache/<marketplace>/<plugin>/<版>`は、Codexがpluginを入れた先である。Codexは、ここに版のディレクトリがあるpluginを、入れたものとして扱う。読んだのは、イメージと同じ版（0.178.0）の公開のソースである。場所は`codex-rs/`からの相対で書く。版のディレクトリの扱いは`core-plugin-common/src/installed.rs`にある。

読んだ書き手は次の3つで、起動のときに作り直すかが違う。ほかの名前（`openai-bundled`、`openai-primary-runtime`など）の書き手は読んでいない。読んでいない名前は退避に残る。

| marketplace | 中身 | 起動のとき | 退避 |
| --- | --- | --- | --- |
| `openai-curated-remote`、`created-by-me-remote`、`workspace-directory`、`workspace-shared-with-me`、`workspace-shared-with-me-private`、`workspace-shared-with-me-unlisted` | ChatGPTのアカウントに入れたplugin | アカウントの一覧を取り、無いものと版の違うものを落とし直す | 外す |
| `openai-curated`など、`.tmp/plugins`のmarketplace | `.tmp/plugins`の写しから、`config.toml`に書いたpluginを写したもの | ChatGPTでログインしていると`.tmp/plugins`を取らず、作り直さない | 残す |
| 人が足したmarketplace | `codex plugin marketplace add`で足したmarketplaceのplugin | Gitのmarketplaceのclone（`.tmp/marketplaces`）は、無ければcloneし直す。pluginは写し直さない | 残す |

- remoteの6つの名前は`plugin-materialization/src/remote.rs`にある。起動の仕事は`core-plugins/src/manager.rs`の`maybe_start_plugin_startup_tasks_for_config`で、アカウントの一覧から落とすのは`core-plugins/src/remote/remote_installed_plugin_sync.rs`である。一覧はChatGPTのログインが無いと取れない。手元のDockerで偽のログインで試したとき、`plugins/cache`ができなかったのはこのためである
- `openai-curated`を写し直すのは`core-plugins/src/loader.rs`の`refresh_curated_plugin_cache`で、`.tmp/plugins`を取った後に動く。`manager.rs`の`maybe_start_curated_repo_sync_for_config`は、remoteのcatalogが使えるときは`.tmp/plugins`を取らない。remoteのcatalogは、`features/src/lib.rs`の`remote_plugin`で既定で有効である
- 人が足したmarketplaceのcloneの置き場は、`core-plugins/src/installed_marketplaces.rs`の`.tmp/marketplaces`で、もとから退避の外にある。Gitのmarketplaceのcloneが無ければ、起動の仕事が`core-plugins/src/marketplace_upgrade.rs`の`upgrade_configured_git_marketplace`でcloneし直す。pluginを写し直すのは、app-serverがpluginの一覧を求められたときだけである（`app-server/src/request_processors/plugins.rs`）。写しが無いpluginは、`loader.rs`の`load_plugin`が`plugin is not installed`として読まない

外したので、ChatGPTでログインした人は、起動のたびにアカウントのpluginを落とし直す。落とし直しは裏で進み、終わるまでは、そのpluginのskillとMCPは読み込まれない。落とせなかったものは、次の同期まで使えない。どちらもソースで読んだだけで、試していない。落とし直すことは、持ち主の環境で見た（この節の、外す前と外した後の表の下）。落とす先はAPIが返すURLで、ソースに決まったホストは無い。中継（`lib/egress.ts`の`EGRESS_HOSTS`）はGitHubとAnthropicのホストだけなので、GitHubのURLでなければ中継を通らない。返るホストは確かめていない。

入れたままにすると、ターンの終わり、10分ごと、止める前の保存のたびに、この分を暗号化して運ぶ。`.tmp`の下のpluginsの写しも、起動のたびに取り直す形を採っている。同じ決め方で、アカウントから取り直せるものだけを外した。

持ち主の環境では、本物のアカウントでログインして1ターン動かした後、`~/.codex`が54MBで、うち`plugins/cache`が46MBだった。このとき退避は約72MBから約103MBに増えた（1回）。後で、外す前の版のコンテナを止めて起こした直後に内訳を見た（1回）。`plugins/cache`の下は、`openai-curated-remote`（46MB、plugin 17個）と`created-by-me-remote`（1MB以下、1個）だけで、どちらも外す側である。一時の置き場は空で、`~/.codex`は53MBだった。`~/.codex/.tmp`は無く、ChatGPTでログインしていると`.tmp/plugins`を取らない、という読みと合う。この起動では、退避が102,718,491バイトで、復元に9,195ms、画面が開くまでに18.9秒かかった。

外した後の版も、持ち主の環境で測った（2026-12-17、回数の無いものは1回）。

| | 外す前 | 外した後 |
| --- | --- | --- |
| 退避の大きさ | 103.1MB | 72.2MB |
| 起こしたときの、退避の取得から展開まで | 8.4〜9.6秒（5回） | 6.0秒 |

外した後の退避から起こすと、直後は`plugins/cache`にpluginが3個（12MB）あった。Codexの会話を1ターン流した約1分後には、17個（46MB）と`created-by-me-remote`の1個がそろった。Codexが自分で取り直している。前の会話の続きにも返事が来た。もう一度止めたときの退避は72.5MBで、取り直した分は入らなかった。

pluginを入れる途中の一時の置き場は2つある。`plugin-materialization/src/remote_bundle.rs`の`plugins/.remote-plugin-install-staging`と、`core-plugins/src/npm_source.rs`の`plugins/.marketplace-plugin-source-staging`である。どちらも`tempdir_in`で作り、入れ終われば消える。入れる途中で止まると中身が残る。古いものを消す処理は、このソースでは見つけていない。外したので、起動のたびの落とし直しの間に動いたままの保存をしても、途中の写しは退避に入らない。

Codexの版を上げるときは、`plugin-materialization/src/remote.rs`のmarketplaceの名前を見直す。名前が増えても、増えた分は退避に残るだけで、pluginは消えない。

手元のDockerでは、偽のpluginを置いて`scripts/state-roundtrip.sh`で確かめた。remoteの6つと一時の置き場の2つは戻らず、`openai-curated`、人が足したmarketplace、`plugins/data`は戻る。`plugins/cache`を丸ごと外す形では、この試験が落ちることも見た。

動いたままの保存では、CodexのSQLiteを、t3のDBと同じく一貫した写しで取る（Codexが開いたまま書いていても、途中の状態にならない）。

agyのログインと会話は、`~/.t3/userdata/providers/antigravity/`の下にあるので、前から退避に入る。

退避は今までどおり、退避ごとに使い捨ての鍵でAES-256-GCMの暗号化をしてR2に置く。鍵は`AGENT_CLOUD_SECRET`から導いた鍵で包み、Durable Objectに置く。コンテナの中の`auth.json`は、Codexが書いたとおりの平文のファイル（600）である。戻した後も600のままであることを、`scripts/state-roundtrip.sh`で見る。

### Codexのrefresh token

Codexは、ログインを更新するたびに新しいトークンを`auth.json`に書く。文書には、別の機械や並んで動く仕事が先にトークンを替えると、更新に失敗するとある（[CI/CDの文書](https://developers.openai.com/codex/auth/ci-cd-auth)）。古い`auth.json`に戻ると、その中のrefresh tokenはもう使えない見込みである。

2つの形を比べた。

| | 退避に入れ、書き換わったら保存する（採った） | `auth.json`だけを最新の1つとして別に暗号化して持つ |
| --- | --- | --- |
| 異常に止まる直前の更新 | 1分ごとの見回りがファイルの時刻を見て保存する。残るのは、更新から次の見回りまでの約1分と、保存の時間 | 同じ。別に持つにも、見回りで読む必要がある |
| 一番新しい退避が壊れ、古い世代から戻したとき | 古い`auth.json`に戻る。入り直す | 最新の`auth.json`を上に書くので、切れない |
| ログインの情報の置き場 | 退避の中だけ | 退避の中と、Durable Objectの2か所 |
| 作るもの | 見回りの比較1つ（`lib/checkpoint.ts`） | 読み出し、暗号化、書き戻し、ログアウトの扱い、消し方 |

古い世代から戻すのは、一番新しい退避が壊れたときだけである。置き場を増やさず、作るものが小さい方を採った。

ログインが切れるのは、次のときである。

- Codexがログインを更新してから約1分のうちに、コンテナが異常に止まった（保存して止める操作なら、止める前に保存する）
- 一番新しい退避が壊れ、古い世代から戻した。戻した世代が、最後の更新より前のもの
- OpenAIの側でログインが切れた（長く使わなかった、パスワードを変えたなど）。同じ`auth.json`を別の機械で使った

切れたら、「ログインの手順」のCodexの3から5をもう一度行う。手元の機械の`~/.codex/auth.json`をコンテナに写す形は勧めない。写しを2台で使うと、どちらかのログインが切れるおそれがある。

agyのトークンが更新でrefresh tokenを替えるかは、確かめていない。替える場合は、古い世代から戻したときにCodexと同じく切れる。agyのファイルは時刻を見ていないので、ターンの外の更新は、次のターンの終わりか、止める前の保存まで退避に入らない。

## 外への通信

OpenAIとGoogleへの通信は中継を通らず、コンテナからそのまま出る。中継を通るのは、Codexがpluginsを取るときの`github.com`だけで、断られずに取れた。

最終のイメージを手元のvite（Workersの手元の実行環境）で起こし、コンテナの中から確かめた（実際に試した）。手元の実行環境は、本番と同じく`interceptOutboundHttps`で中継のCAを作る。本番では試していない。

| ホスト | 証明書の発行者 | `curl`の応答 |
| --- | --- | --- |
| `api.github.com`、`github.com` | Cloudflareの中継のCA（`Cloudflare TLS proxy-everything Intercept CA`） | 200 |
| `auth.openai.com` | 公開のCA（Let's Encrypt） | 200 |
| `chatgpt.com`、`api.openai.com` | 公開のCA（Google Trust Services） | 200、421 |
| `accounts.google.com`、`oauth2.googleapis.com`、`cloudcode-pa.googleapis.com`、`antigravity.google`、`storage.googleapis.com` | 公開のCA（Google Trust Services） | 302、404、404、200、400 |

- `codex login --device-auth`は、URLと一時コードを出した
- Codexを有効にすると、Codexは`github.com`の`openai/plugins`をgitで取り、`~/.codex/.tmp/plugins`が111MBになった。Workerのログに`egress refused:`は0行だった
- `.tmp`の下のpluginsの写しは退避から外すので、Codexを有効にし、ChatGPTでログインしていない人は、起動のたびに取り直す。gitの要求1つごとに、Workerの呼び出しとDurable Objectの呼び出しが1回ずつ増える。要求の数は数えていない。公開のrepoなので、gitはGitHubの目印を送らない見込みである。確かめていない
- ChatGPTでログインしていると、Codexは`.tmp/plugins`を取らない。代わりに、アカウントに入れたpluginを起動のたびに落とし直す（「退避」の「plugins/cache」の節）。落とす先のホストと、中継を通るかは確かめていない
- 手元では、agyがモデルを呼ぶ通信（`cloudcode-pa.googleapis.com`など）は、ログインしていないので流していない

持ち主の環境では、CodexとagyのターンにOpenAIとGoogleのモデルから返事が来た（「持ち主の環境で試した」の節）。本番で通信がどの道を通ったか、証明書の発行者、Workerのログの`egress refused:`は見ていない。

## Codexのサンドボックス

Refs #24。t3の権限がAutoとAuto-accept editsのとき、Codexはコマンドを自分のサンドボックス（bubblewrapとseccomp）の中で動かす。Autoのサンドボックスは、直す前は本番で起動しなかった。

### 起動しなかった理由と直し方（実際に試した）

Cloudflareは、`node`で動かすexecにも20個のcapabilityを持たせる（`CapAmb`は`00000000abac35fb`）。bubblewrapは、root以外の利用者のプロセスにcapabilityがあると、`Unexpected capabilities but not setuid`と出して終わる（Codexのソースの`codex-rs/vendor/bubblewrap/bubblewrap.c`の`acquire_privs`）。手元のDockerはcapabilityを持たせないので、手元では見えなかった。

`container/start-t3.sh`がt3を起こすときに、`setpriv --inh-caps=-all --ambient-caps=-all --no-new-privs`を通すようにした。t3と、その子のClaude Code、Codex、agy、端末の全部からcapabilityが外れる。何が変わるかはdocs/03の「T3 Codeからcapabilityを外す」にある。

### サンドボックスの中で見えるもの（実際に試した）

手元のDockerで、本番と同じ形のコンテナを起こし、偽のモデルでAutoの会話を流した。

| Codexのコマンド | サンドボックスの中 | 審査を通って、外で動いたとき |
| --- | --- | --- |
| 作業場所と`/tmp`への書き込み | できる | できる |
| `~`など、ほかの場所への書き込み | できない | できる（rootの持ち物を除く） |
| `git commit` | できない。`.git`は読むだけになる | できる |
| 外への通信と、コンテナの中のポートへの通信 | できない | できる |

- サンドボックスで足りないとき、Codexは外で動かす許可を求める。Autoでは、Codexが自分のモデルに審査させる（`approvals_reviewer`の`auto_review`）。審査のたびにモデルへの要求が増える。Auto-accept editsでは本人に聞く
- 審査が拒むと、そのコマンドだけが動かない。拒否が続くと、Codexはターンを中断した
- コミットと、GitHubへのpushのような通信は、審査を通ってから外で動く
- Auto-accept editsのサンドボックスの中でも、コマンドが動いて歯止めが付いた。Supervisedは、コマンドの前に本人の返事を待った

### サンドボックスの中の歯止め（実際に試した）

サンドボックスはPIDの名前空間を分ける。`container/agent-context.sh`は`$$`から祖先をたどっていたので、サンドボックスの中ではcodexに行き着かず、`T3CODE_THREAD_ID`だけで見分けていた。これを消すと、`gh auth token`、`main`へのpush、`git push --no-verify`が通った。`t3`のラッパーも同じ見分けを使う。Claude Code専用の道具も断らなかった。

祖先を`/proc/self`からたどり、PID 1も見るように直した。`/proc`の見え方は2つあり、どちらでも見分けられる。

| `/proc`の見え方 | 祖先 |
| --- | --- |
| サンドボックスが載せ替えた新しいもの。Cloudflareの上はこの形だった | サンドボックスのcodexがPID 1に見える |
| コンテナのもの。Dockerの既定はこの形になる | コンテナの番号で、t3まで見える |

- `T3CODE_THREAD_ID`を消しても、上の3つと、`t3 auth session issue`、`t3 pair`は止まった。審査を通って外で動いたコマンドにも、同じ歯止めが付いた
- `/opt/agent-cloud`は、サンドボックスの中から読める。`gh`と`git`のラッパーと、その検査も中で動いた
- `scripts/guard-check.sh`に、2つの見え方の試験を足した。直す前は、`t3`のラッパーの試験を足す前の14件のうち8件が落ちた。直した後は全部通った
- `scripts/codex-hook-check.sh`に、Autoの会話の試験を足した。この台本と`scripts/state-roundtrip.sh`は、本番と同じcapabilityの形でコンテナを起こす（`scripts/prod-shape.sh`）
- Apple siliconのDockerでは、amd64のイメージの中でCodexのseccompが入らない。台本は、Autoの試験だけを機械と同じarchのイメージで流す。amd64のイメージでのAutoの会話は、手元では流せていない

APIのrunのClaude Codeが、自分でcodexを起こした場合は、サンドボックスの中からrunのclaudeの環境変数を読めない。runの限定は`T3CODE_THREAD_ID`だけで付くので、これを消すと、対象のrepo以外への書き込みが止まらない。`main`へのpushなど、どの会話にも付く歯止めは残る。

## 歯止め

Codexとagyの会話に付くのは、gitのhook、`gh`と`git`と`t3`のラッパー、Codexの管理者の設定のhookである。どれにも回り道があるので、GitHubのブランチの保護かrulesetを付ける。

| 歯止め | Codexとagyの会話 |
| --- | --- |
| gitのhook（pre-push） | 付く。既定のブランチ、`main`、`master`へのpush、force push、ブランチの削除を止める |
| `gh`のラッパー | 付く。PRのマージ、refの書き換え、repoの設定の変更、`gh auth token`を止める |
| `git`のラッパー | 付く。pre-pushを通らないpushを止める。`--no-verify`、`core.hooksPath`の上書き、`send-pack`と、それらを包むaliasが当たる |
| `t3`のラッパー | 付く。T3 CodeのトークンやpairingのURLの作成と、サーバーの起動を止める。1段目は許可リストで、`thread`、`project`、`browser`、`status`、`workflow`（`hooks`を除く）、`auth`の`list`、使い方と版の表示だけ通す。`pair`、`serve`、`up`、`connect`、`auth`の作成・承認・取り消し、命令なしの`t3`と将来の命令は止める |
| Codexの管理者の設定のhook（`/etc/codex/requirements.toml`） | Codexだけに付く。t3のMCPの道具を、Claude Codeと同じ規則で見る。`pull_request_merge`を止める |
| 道具を使う前の検査（PreToolUseの`guard.sh`） | 付かない。読むのはClaude Codeだけである |
| 外部のMCPのサーバ（managed settings） | 付かない |
| repoごとの環境変数 | 付かない |
| No projectの会話のrepoの選択 | 付かない。`yonabe-project`と`yonabe-env`は、Codexとagyからは断る |

### 見分け方を直した（実際に試した）

hookとラッパーが止めるのは、`container/agent-context.sh`がAIの作業と見分けたときだけである。直す前は、祖先のclaude、`CLAUDECODE=1`、`T3CODE_THREAD_ID`の3つで見分けていた。

- t3は、会話のスレッドのコマンドに`T3CODE_THREAD_ID`を渡す。Codexはスレッドの`shell_environment_policy`で渡し、`codex app-server`のプロセスの環境には無い。agyは`agy acp`のプロセスの環境に入る。このため、会話の中では直す前でも止まった
- コマンドの前に`env -u T3CODE_THREAD_ID`を付けると、`main`へのpush、force push、ブランチの削除、`gh auth token`、`gh pr merge`が、直す前は全部通った
- 会話のコマンドの祖先には、Codexは`bash ← codex（app-server）← t3`、agyは`bash ← agy（acp）← t3`が見えた。t3の権限がfull-accessの会話で、PIDの名前空間はコンテナと同じだった

そこで、祖先にcodexかagy（comm、またはargv[0]の名前）があればAIの作業と見分けるようにした。祖先にclaudeがあれば、Claude Codeの作業として扱う。claudeの下でcodexを動かしても、runの限定は外れない。

- 実物のcodex 0.178.0とagy 1.5.32を、偽のモデルのサーバーを相手にt3の会話で動かした。直した版を写すと、`env -u T3CODE_THREAD_ID`を付けても、`main`へのpushは1、force pushは1、`gh auth token`は2、`gh pr merge`は2で止まった
- `scripts/guard-check.sh`に、偽の祖先codex、codex-linux-sandbox、agy、antigravityの下での試験を足した。直す前のイメージでは、足した見分けの試験17件が落ちた。ほかに4件が落ちたが、通ってしまったpushで状態が変わったためである。直した後は83件が全部通った。本人が画面のボタンで動かすpush（祖先がt3だけ）が通る試験も残した
- Claude Code専用の道具（`yonabe-project`、`yonabe-env`）は、祖先がcodexかagyなら断る。Codexのスレッドのidは、コマンドが書き換えられる環境変数からしか読めず、別の会話に当たるおそれがあるためである。`project-hook.sh`は何も出さず、`repo-env-hook.sh`は`CLAUDE_ENV_FILE`に書かない。`scripts/repo-env-check.sh`と`scripts/project-link-check.sh`で、Claude Codeからは今までどおり動くことを見た

### 足した歯止め（実際に試した）

Refs #12。直す前の回り道のうち、3つを塞いだ。

- ログインの置き場を読ませない。`guard.mjs`の読ませない場所に、`~/.codex/auth.json`と`~/.t3/userdata/providers/`の下を足した。Claude Codeの`Read`、`Grep`、`Glob`、`Write`と、コマンドの中のパスを見る。パスは`~`、`$HOME`、`${HOME}`、`cd`の後の相対パス、グロブで書いても当たる。`~/.codex/config.toml`の読み出しと`~/.codex`の一覧は止めない
- `git`のラッパー（`container/git-shim.sh`）を`/usr/local/bin/git`に置いた。サブコマンドがpushのようなもの以外なら、AIの作業かを見ずに本物のgitを動かす。pushのときは、祖先にclaude、codex、agyがいれば引数を`guard.mjs`に渡す。`--no-verify`、`-c core.hooksPath=…`、環境変数かrepoの設定での`core.hooksPath`の上書き、`send-pack`、`http-push`、`remote-*`と、それらを包むaliasを止める
- `git commit --no-verify`は通す。pre-commitを飛ばしても、pushのときにpre-pushが送るコミットを調べるためである。人が画面のボタンで動かすpushは、祖先がt3だけなので、ラッパーは見ない
- Codexの管理者の設定`/etc/codex/requirements.toml`に、PreToolUseのhookを置いた。`mcp__`で始まる道具を`node guard.mjs codex`に渡し、t3のMCPの道具だけを、Claude Codeと同じ`checkMcp`で見る。止まるのは`pull_request_merge`、`t3_mcp_server_update`、`t3_environment_preferences_update`、承認のreview、既定のブランチをheadにしたPRの作成である。同じファイルで`[features] hooks = true`を固定する。ファイルはrootの644で、会話と端末からは書き換えられない。#24で直す前の本番では、capabilityがあるので書き換えられる形だった（docs/03の「T3 Codeからcapabilityを外す」）
- 人が画面のボタンで行うマージは、t3のサーバーがCodexを通さずに動かすので、Codexのhookには当たらない。構成から読んだことで、画面では試していない

### t3のセッションのトークンの作成を止めた（実際に試した）

Refs #20。コンテナの中のAIは、`t3 auth session issue`でT3 Codeのセッションのトークンを作れた。既定のscopeには`orchestration:operate`、`terminal:operate`、`source-control:write`が入る。手元のDockerで、このトークンを`/ws?orchestrationProtocol=2`に付けると、画面と同じ`orchestration.dispatchCommand`が通った。`thread.archive`は実行の層まで届き、検査落ちではなくスレッドが無いというドメインのエラーになった。これはWorkerが「戻す」で使う経路（`lib/container.ts`の`archiveThread`）と同じである。比べると、Workerの読むだけのトークン（`--subject mcp-client --scope orchestration:read`）は`/ws`で接続ごと断られた。`gh`と`git`のラッパーとpre-pushは、t3のサーバーから動いた操作を見ないので、このトークンはそれらを素通りする。`t3 auth`の下だけでなく、1段目の`t3 pair`でも、動くサーバーを相手にpairingのURLとトークンが出た。`t3 auth pairing list`に、`orchestration:operate`や`terminal:operate`の付いた行が残った。

- `t3`のラッパー（`container/t3-shim.sh`）を`/usr/local/bin/t3`に置いた。npmが置くsymlinkを、`Dockerfile`の`RUN rm -f /usr/local/bin/t3`で消してから、このラッパーを普通のファイルとして置く。消さずに`COPY`すると、`COPY`がsymlinkをたどって本物の起動役を上書きし、起動役が自分自身を無限に`exec`してt3が動かなくなる。本物の起動役は`/usr/local/lib/node_modules/t3/bin/t3.mjs`に残り、rootの持ち物でnodeは書き換えられない。起動役はruntimeを絶対パスで起こすので、ラッパーは1回だけ呼ばれ、再入しない。AIの作業（祖先にclaude、codex、agy、または`CLAUDECODE=1`か`T3CODE_THREAD_ID`）のときだけ、引数を`node guard.mjs t3`に渡す
- `t3`の1段目は許可リストで見る。通すのは、作業に要る`thread`、`project`、`browser`、`status`、`workflow`（下の`hooks`を除く）と、使い方と版の表示（`help`、`--help`、`--version`）、`auth`の下の秘密を見せない読むだけの`list`（`session`、`pairing`、`connect-device`）だけである。ほかの1段目の命令は止まる。トークンやpairingのURLを作る`pair`（`auth pairing create`と同じく、別のブラウザからつなげるURLを出す）と`auth session issue`、サーバーを起こす`serve`と命令なしの`t3`と`t3 <dir>`、遠隔アクセスの`up`と`connect`、ほかの環境とつなぐ`environment`、hookの秘密付きURLを見せる`workflow hooks`、`app`、`service`、`install`、`update`、`uninstall`、`doctor`、`policy`、`triage`、`feedback`、`theme`、`trace`、知らない命令が当たる。t3が将来足す命令も、既定で止まる。`t3 --help`で1段目のSUBCOMMANDSを全部見て、通すものの下（`thread`、`project`、`workflow`、`browser`、`status`）にトークンを出す・外から届く命令が無いことを確かめた。`workflow`の下で`hooks`だけが外から届く（hookのURLに秘密が入る）ので、そこは止めた
- `guard.mjs`の`checkT3`は、Claude CodeのBashのコマンドの中の`t3`にも当たる（`guard.sh`経由）。`gh`と同じく、ラッパーとBashのhookの両方で見る。`t3 --log-level info auth session issue`のようにグローバルフラグを前に付けても、`t3 -- auth session issue`や`t3 auth -- session issue`のように`--`を挟んでも、`cd`の後でも、`t3 auth se''ssion issue`のように引用符で割っても止まる。フラグの値の飛ばし方をt3の解釈に合わせたので、途中にフラグが入っても本当のサブコマンドを見つける
- 本人が画面の端末で使う`t3`と、Workerが`exec`で呼ぶ`t3`（`issueBearer`、`issueMcpToken`）は、祖先がAIでないので通す。`gh`のラッパーがWorkerの`gh auth token`を通すのと同じ見分けである

確かめたこと。

- `scripts/guard-check.sh`に、`t3`のラッパーの試験を足した。手元のDocker（linux/amd64のエミュレート）で、`CLAUDECODE=1`と、祖先のcodex・agy・antigravityの下で、`t3 auth session issue`、`t3 auth pairing create`、`t3 auth connect-device approve`、各`revoke`、1段目の`pair`、`serve`、`up`、`connect`、`environment link`、`workflow hooks`、命令なしの`t3`、`t3 <dir>`、知らない命令、`--`を挟む形が終了コード2で止まった。通すのは、`thread`、`project`、`status`、`workflow list`、`browser setup`、`help`、`--version`、読むだけの3つの`list`、使い方の表示である。本人（`CLAUDECODE`も祖先のAIも無い）の`t3 auth session issue`と`t3 auth pairing create`は通り、トークンとpairingのURLが出た。`start-t3.sh`で`t3 serve`が3780に上がった状態で、本人の`t3 pair`はpairingのトークンを作り、`CLAUDECODE=1`の`t3 pair`は止まった。`t3 --version`は1回で返り、サーバーの起動に再入もハングも無い
- ラッパーを置く`Dockerfile`は、symlinkを消さずに`COPY`すると起動役を壊すので、`/usr/local/bin/t3`が普通のファイルで、起動役の1行目が`#!/usr/bin/env node`のままかを、`guard-check.sh`と`test/guard.test.ts`で見る。本物の起動行は`timeout`で囲み、壊れてハングしたらFAILにする
- `test/guard.test.ts`に、`checkT3`とラッパーの入力の試験を足した。`checkT3`の配線を抜くと、足した試験が落ちる。`Dockerfile`のsymlinkを消す行を抜くと、置き場の試験が落ちる。直した後は全部通った

t3の設定でなく`requirements.toml`を使ったのは、ほかの置き場が使えなかったためである（Codexのソースで読んだ）。t3はスレッドを始めるときに`disabled_tools`を渡し、`/etc/codex/config.toml`と`~/.codex/config.toml`の`disabled_tools`を上書きする。`/etc/codex/managed_config.toml`に道具の許可だけを書くと、URLの無いMCPサーバの欄になり、設定として通らない。

確かめたこと。

- `scripts/codex-hook-check.sh`で、本物のCodex 0.178.0とt3 0.1.16を、偽のモデルのサーバーを相手に動かした。Codexはcode modeで、t3の道具を`exec`のJavaScriptの中から呼んだ。hookがあると`pull_request_merge`は止まり、`pull_request_read`はt3まで届いた
- `~/.codex/config.toml`で`hooks = false`にしても、止まった。hookのcommandを壊すと、Codexは道具を止めた
- `requirements.toml`を外すと、`pull_request_merge`はt3のGitHubの操作まで届いた。試験ではGitHubを塞いであった
- 同じ会話で、Codexの`exec_command`から`git push --no-verify`を流すと、`git`のラッパーが止めた。`GIT_CONFIG_*`の3つはCodexのコマンドに届き、普通のpushと、repoに`core.hooksPath`（huskyの形）があるpushは通った
- `scripts/guard-check.sh`に、ラッパー、ログイン、Codexのhookの入力の試験を足した。直す前のイメージでは、足したか変えた試験24件が落ちた。直した後は115件が全部通った。`test/guard.test.ts`は、直す前のコードで33件が落ち、直した後は329件が全部通った
- 手元のDocker（linux/amd64のエミュレート）で、ラッパーを通る`git rev-parse`は、1回あたり約20ミリ秒遅くなった。100回ずつを5組測り、`sh -c :`を1回動かす時間とほぼ同じだった。t3は、Codexの会話1回（16秒）の間にgitを39回、何もしていない1分の間に27回呼び、どれもpush以外だった。本番では測っていない

### 残る回り道（実際に試した）

- 本物のgit（`/usr/bin/git`）と、gitが中で使う`/usr/lib/git-core/git`を直に呼ぶと、`git`のラッパーを通らない。`/usr/bin/git push --no-verify`で`main`に入った
- gitが自分で起こすシェルの中の`git`は、`/usr/lib/git-core`を先に探すので、ラッパーを通らない。祖先がcodexの下で、`git rebase --exec "git push --no-verify …"`と、語を組み立てた`!`のaliasで、`main`に入った。`!`のaliasは、中身に`push`や`no-verify`などの語があれば止める
- `/usr/bin/gh`を直に呼ぶと、`gh`のラッパーを通らない
- Codexのhookが見るのは、`mcp__`で始まる道具だけである。`exec_command`から`curl`でGitHubのAPIを呼ぶと、Workerが値を付けるので、トークンの権限でマージできる見込みである。Claude Codeと同じ形の回り道で、この節の試験では流していない
- `t3`のラッパーを通さずにトークンを作る道が残る。本物の起動役（`/usr/local/lib/node_modules/t3/bin/t3.mjs`）と、ビルドのときに焼いた実行環境（`~/.t3/runtime/versions/*/t3`）を直に呼ぶと、ラッパーを通らない。祖先がcodexの下で、`node`で起動役を呼ぶのも同じである。手元のDockerで、直に呼ぶと終了コード0でトークンが出た
- `t3 auth session issue`はサーバーが止まっていても通る。ローカルの署名鍵（`~/.t3/userdata/secrets/server-signing-key.bin`、`node`の持ち物の600）で署名するためである。鍵を読んで自分で署名すれば、CLIを通さずにトークンを作れる見込みである。コンテナの中のプロセスは全部`node`で動くので、どのAIからも鍵を読める。鍵の読み出しは、この版では止めていない。ファイルの持ち主や権限では止められない。#24で会話からcapabilityを外した後も、`t3 serve`とAIは同じ`node`なので、`t3 serve`が読む鍵はAIにも読める
- agyからの`pull_request_merge`は止まらない。Yonabeの中で止める置き場が無いためである（文書かソースで読んだ）
  - t3はagyに、t3のMCPを道具を探して呼ぶ中継の道具（`tool_search`、`tool_call`）の形で渡す。道具の名前で外す設定が当たらない
  - agyの設定（`antigravity-acp/settings.json`）は、t3が起動のたびに書き直す。agyの`hooks.json`は`node`の持ち物の置き場にしか置けず、失敗すると通す
  - agyのコマンドの環境には、t3のMCPのトークン（`T3_ACP_MCP_AUTHORIZATION`）がある。t3はagyに、コマンドからt3の道具を呼ぶ方法を教える
  - t3のpolicyとスレッドの`toolOverrides`は、MCPのサーバとskillを丸ごと切り替えるだけで、道具を1つずつは切れない（t3 0.1.16の`t3 policy settings`とソース）
- ログインを読ませない検査は、Claude Codeの道具だけに付く。Codexとagyは、コマンドで互いのログインを読める。Claude Codeでも、`f=auth; cat ~/.codex/$f.json`のように語を変数に分けると、`guard.mjs`は止めなかった（手元のnodeで入力の形を流した）

### 入口で目印の環境変数を付ける形（比べた。入れていない）

祖先で見分けられないサンドボックスの中のために、codexとagyの入口で目印の環境変数を付ける形を比べた。`/usr/local/bin/codex`と`agy`を、目印を付けてから本体を動かす小さい台本に替える形である。

- コマンドが`env -u`で目印を消すと通る。この点は、いまの`T3CODE_THREAD_ID`と同じで、サンドボックスの中で強くなるものは無い
- t3はCodexのスレッドのコマンドに`T3CODE_THREAD_ID`をすでに渡している。サンドボックスの中で目印が届くなら、同じ道で`T3CODE_THREAD_ID`も届く見込みである
- t3の設定の「Update」で`$HOME`の下に入れた版や、設定のBinary pathで指した版は、入口の台本を通らない

このため入れなかった。サンドボックスの中も、いまは祖先のcodexで見分ける（「サンドボックスの中の歯止め」の節）。
- agyが動かすコマンドの環境には、t3のMCPのトークン（`T3_ACP_MCP_AUTHORIZATION`）と、Gemini APIのキーの形でログインしたときの`GEMINI_API_KEY`が引き継がれる。名前だけを見た

### ログインの情報を読めるもの（実際に試した）

Codexの`auth.json`と、agyのトークンのファイル（偽のもの）は、どちらも`node`の持ち物の600だった。コンテナの中のプロセスは全部`node`で動くので、Claude Code、Codex、agyのどれからも読める。runのスレッドのClaude Codeと同じ形の入力を`guard.sh`に流すと、直す前は2つのファイルの`Read`と`cat`が止まらなかった。直した後は止まる（「足した歯止め」の節）。コマンドの組み立て方による回り道は残るので、信用できないissueを読むrunのClaude Codeから、読んで外へ送る道は無くなっていない。

持ち主の環境の本物のログインのファイルも、権限は600だった。どの利用者の持ち物かは見ていない。

### 足していない歯止め（案）

- Codexの`requirements.toml`のhookの対象を、`exec_command`にも広げる。Claude Codeと同じコマンドの検査で、ログインの読み出しや`t3 auth`も見られる。いまはCodexの`exec_command`の`t3 auth`は、`t3`のラッパーが止める。hookを広げれば、ラッパーを通さない道（本物の起動役の直呼び）も、コマンドの文字列として見られる見込みである。Claude Code向けの規則がCodexの作業を止めないかは、確かめていない
- `~/.t3/userdata/secrets/`の署名鍵を、Claude Codeに読ませない。`guard.mjs`の読ませない場所に足せば、ログインと同じ形で、コマンドの文字列としては止まる。ただし確実ではない。コマンドの組み立て方による回り道が残り、CodexとagyのBashのhookは無く、鍵は`t3 serve`とAIが同じ`node`で読めるためである（上の「残る回り道」）
- 確実に止めるのは、GitHubのブランチの保護かrulesetである。T3 Codeのセッションのトークンで動く操作（スレッドの起動やterminal）は、GitHubの外なので、これでは止まらない

## 規約

- agy: [Antigravityの追加の利用規約](https://antigravity.google/terms)の6は、改変していないagyを、対応した口（ACPなど）で別の画面から動かすことと、画面なしで動かすことを認めている。Antigravityのサービスが渡すOAuthのトークンなどを、公式の実行環境の外で使うことは禁じている。Yonabeは、トークンを退避の中に暗号化して置き、同じコンテナの同じagyに戻すだけで、Workerは読まず、要求にも付けない。Claudeのように、Workerが要求ごとに値を付ける形にはしない。この形が規約に当たらないというのは、このプロジェクトの解釈で、Googleには確かめていない。規約には、資格の情報の保存と、CLIをイメージに入れることについての記述が無かった
- Codex: 文書は、1つの`auth.json`を使うのは1台か、順番に動く1本だけにするよう求めている。ログインは`main`だけに置き、ほかの台には写さないので、この形に当たる。手元の機械の`auth.json`を写さず、コンテナの中でログインする

## 確かめたこと

### 実際に試した

#### 持ち主の環境で試した

2026-12-17に、Cloudflareの上の持ち主の環境で、c494a69の版を画面から試した。どれも1回ずつで、t3の権限はfull accessである。

- 持ち主が、会話の画面の端末の`codex login --device-auth`で、ChatGPTのアカウントにログインした。Providersの「Sign in」で、Googleのアカウントからagyにログインした。Providersは、どちらも「Authenticated」になった
- 新しい会話で、Codex（GPT-6-Luna）とAntigravity（Gemini 4 Hydrogen）に短い文を1ターンずつ送り、返事が来た
- 「保存して止める」の後に「起動して開く」で起こし直すと、どちらも入り直さずに「Authenticated」のままだった。前の会話の続きに送った文にも、返事が来た
- ログインの情報は、`~/.codex/auth.json`と、`~/.t3/userdata/providers/antigravity/<id>/antigravity-acp/antigravity-oauth-token`にあった。同じ`antigravity-acp/`の下に`cache/acp-auth-state.json`もあった。どれも権限は600だった
- Codexにログインした直後に、ターンの終わりを待たずに動いたままの保存が1回走った。記録にきっかけの名前は出ない。ログインのファイルの変化がきっかけと考えられる
- ログインと1ターンの後、退避は約72MBから約103MBに増えた。`~/.codex/plugins/cache`が46MBあった。中身はChatGPTのアカウントから取り直すpluginだけだったので、退避から外した（「退避」の節）
- 起動して画面が開くまでの時間（「イメージの大きさ」の節の表）
- Codexを有効にする前の画面には「Not installed.」と「Install Codex」が出て、有効にすると「Installed.」に変わった。有効にした後は「Sign in from Codex's provider settings, or run `codex login`」と出た

#### 持ち主の環境で、権限を変えて試した

2026-12-17に、67d5cddの版で、Codex（GPT-6-Luna）の会話を試験用のrepoで試した。どれも1回ずつである。

| t3の権限 | 結果 |
| --- | --- |
| Auto | Codexのサンドボックスが起動せず、コマンドが1つも動かなかった。`bwrap: Unexpected capabilities but not setuid, old file caps config?`と出た。Codexは、ファイルを読むこともできない |
| Supervised | 承認したコマンドは、サンドボックスの外で動いた。`container/agent-context.sh`はCodexの作業と見分け、`T3CODE_THREAD_ID`と`CLAUDECODE`を消しても同じだった。`gh auth token`と`git push --no-verify`は、どちらも止まった |
| Full access | `pull_request_merge`は、Codexのhookが止めた。本物のGitHubのPRは開いたままで、`main`も動かなかった |

CodexのAuto-accept editsと、agyのfull access以外は試していない。

同じ版の会話の端末で、#24の直した後と同じ`setpriv`を通し、コンテナの中を見た（1回）。

- `/dev/null`などのデバイスと、中継のCAを読めた。`https://api.github.com`は200を返した
- `/home/node`と`/tmp/agent-cloud`に、`node`の持ち物でないファイルは無かった
- rootの持ち物のhookには書けなかった
- `codex sandbox`の中でコマンドが動いた。`/proc`は新しいもので、PID 1はcodexだった。`T3CODE_THREAD_ID`は届いた

#### 手元のDockerで試した

手元のDocker（linux/amd64のエミュレート、t3 0.1.16）で、2026-12-16に試した。本物のアカウントでは、どれもログインしていない。

段1（画面から入れたイメージ）

- t3の最初の画面とProvidersに、CodexとAntigravityが出る
- 画面から入れたときの置き場と大きさ（上の表）
- t3の設定に`providerInstances.codex`と`providerInstances.antigravity`を`enabled: false`で書くと、t3はCodexを起こさず、`~/.codex`は12KBのままだった。書かないと、起動の直後に`codex app-server`が動き、`~/.codex`が112MBになった

最終のイメージ（手元のviteから、画面の「起動して開く」で起こした）

- 起動した直後のt3の設定に、Codexとagyを止める欄が書かれた。Durable Objectのログに`t3-providers-off`が出た
- ProvidersでCodexを有効にすると、欄は`enabled: true`のまま残った。既定を書く台本を流し直しても、書き換えなかった（出力の`disabled`が空）
- 端末の`codex login --device-auth`が、URLと一時コードを出した
- agyは、「Copy sign-in link」のURLの戻り先が`https://antigravity.google/oauth-callback`で、コードを貼る欄と「Connect」が出た
- 偽の`auth.json`を書くと、ターンが無いまま約1分で、動いたままの保存が1回走った。その後の2分半は、保存は増えなかった
- 「保存して止める」の後に「起動して開く」で起こし直すと、偽の`auth.json`とagyの偽のトークンが600のまま戻った。Providersの有効も残り、既定は書き直さなかった
- 外への通信と歯止め（上の節）
- `scripts/state-roundtrip.sh`で、偽の`auth.json`、偽の会話、偽のagyのトークン、書き手が開いたままのCodexのSQLiteを、動いたままの保存と止めてからの保存の両方で、別の空のコンテナに戻せた。直す前のコードでは、Codexのログインが戻らずに落ちた

### 文書かソースで読んだ

- Codexのdevice codeのログインには、ChatGPTのセキュリティの設定で有効にする操作が要る
- t3がagyに渡す環境変数と、agyの変更の記録のキーリングの扱い
- Antigravityの追加の利用規約の6

### 未確認

- 直した版のAutoの会話を、Cloudflareの上で、本物のモデルで流すこと。審査がコミットとpushをどのくらい通すかも見ていない
- CodexのAuto-accept editsの会話をCloudflareの上で流すことと、agyのfull access以外の会話
- 持ち主の環境で、ChatGPTのセキュリティの設定の操作（「ログインの手順」のCodexの1）が要ったか
- Codexが`auth.json`をどのくらいの間隔で書き換えるか。agyのトークンの更新で、refresh tokenが替わるか
- Codexにログインした直後の保存のきっかけ。記録にきっかけの名前が出ない
- この版をデプロイした直後の最初の起動が、58.2秒と長かった理由
- 起こした後にpluginを落とし直し終えるまでの時間と、落とす先のホスト（#13）
- agyの`conversation_summaries.db`（WALのSQLite）は、動いたままの保存で一貫した写しを取っていない。tarがそのまま写す。agyの`log`の大きさも見ていない。どちらも退避に入る
- Cloudflareの上での動き。イメージを引く時間、OpenAIとGoogleへの通信がどの道を通るか、中継の下でのpluginsの取得の要求の数
- Codexの`requirements.toml`のhookが、`pull_request_merge`以外の道具を止めることを、本物のモデルで試すこと
- No projectの会話を、実物のCodexかagyで始めたときの画面の動き
- t3の設定の「Update」で入れた版と、「Reset Codex provider settings to default」の後の動き。Resetで欄が消えると、次の起動でYonabeがまた止める見込みである
