# コンテナごとのDurable Objectと台帳

#4の2段目（#32）。導入全体で1つのもの（台帳）と、コンテナごとのもの（台）を分け、退避もコンテナごとに置けるようにした。この段には、`main`以外の台を起こす入口（画面、run、要求の振り分け）は無い。1台のときの動きは変えていない。

## 置き場

台帳は、いまの`Workspace`の`main`のままにした。コンテナ`main`の持ち物（段、bearer、退避の控え、alarm）も、`main`の中に今の名前で残した。`main`以外の台は、同じ`Workspace`のクラスの`container:<id>`という名前のDurable Objectが持つ。

新しいクラスを足さなかった理由は2つある。

- Cloudflareは、Durable Objectのクラスを作ったデプロイより前の版には戻せない（[Rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)の「A Durable Object class lifecycle change」）
- 手元で新しいクラスを足してビルドすると、新しいmigrationのtagが導入済みの`void-sandbox-v2`の前に入った。Void 1.16.0のデプロイは、最後のtagが本番と同じならmigrationを外して出す。本番では試していない

同じクラスなので、binding、migration、`void.lock.json`は変わらない。

| 置き場 | キー |
| --- | --- |
| 台帳（`main`）に足したもの | `boxes`（`main`以外の、止め終えていない台）、`environments`（T3 CodeのenvironmentIdからコンテナのidへ） |
| 台（`container:<id>`） | `container`（自分のid）、`session`、`bearer`、`backups`、`lastError`、`t3Model`、`unsettled`（台帳に届かなかった時間） |

鍵、GitHubのトークン、外部のMCP、repoの環境変数、run、つなぎ、履歴、月の使用時間は、台帳だけが持つ。台は鍵とrevを台帳から読む。run、つなぎ、履歴、repoを開く仕事は、この段では`main`だけが進める。

## 台帳か台かの見分け方

台は、台帳から最初にstartを受けたとき、alarmを予約する前に`container`のキーを書く。このキーが無いDurable Objectは`main`として動く（`lib/box.ts`の`roleOf`）。名前（`ctx.id.name`）は、alarmの中で読めないことがあるので、読めたときに食い違いを断るのにだけ使う。手元のworkerdでは、RPCの中でもalarmの中でも名前が読めた。本番では確かめていない。

startを受ける前にalarmだけが来たDurable Objectは、`main`とみなされても`session`が無いので、何にも触らない（`test/fleet.test.ts`）。

## 呼び合い

- 台帳から台へ（`UnitApi`）: start、stop、確かめる、値を置く。台はこの中で台帳を呼ばない
- 台から台帳へ（`LedgerApi`）: 台のalarmの中からだけ呼ぶ。鍵とrevを読む、置く値をもらう、1分ごとの知らせ、environmentIdの控え、止めた後の時間、記録
- 台のコンテナを触るのは台だけである。鍵、GitHub、MCP、環境変数を変えると、台帳が置く値を全部の台に渡し、動いている台だけが置く。GitHubと、消した環境変数を置けなかった台は止まる。起動の途中の台は、起動の終わりにrevを比べて置き直す
- 既定のモデルは、`main`以外の台では次の起動から効く
- 画面の「保存して止める」は、`main`と全部の台を止める

## 起こす前に数えること

台帳は、同時の台数と月の時間を数え、枠を取ってから台にstartを送る（`lib/fleet.ts`）。数える、決める、枠を取るは1つずつ順に行い、その間は台を呼ばない。`main`を起こすときも同じに数える。

- 台数は、`main`の`session`と`boxes`の台を足す。上限は`yonabe.config.json`の`limits.containers`（varは`MAX_CONTAINERS`）で、既定は1である。画面からは変えない
- 月の時間は、保存した合計と、動いている全部の台の経過を足す

## environmentId

台は起動し終えたときに`/.well-known/t3/environment`を読み、台帳に控える。`main`も同じに読む。別の台のidで控えてある値が来たら、上書きせずに、知らせてきた台を`env-conflict`で止める。2台が同じidを名乗ると、`lib/routing.ts`が行き先を見分けられないためである。同じ台が前と違う値を知らせたら、古い対応を消す。台を止めても対応は残す。台を消す処理（コンテナと退避を消す段）で、対応も消す。

退避は`workspaces/<id>/<時刻>.bin`に置く。`main`では今と同じ名前になる。別の台の名前の退避は戻さない。

## 落ちたとき

| 落ちる所 | どうなるか |
| --- | --- |
| 台帳 | 台の知らせが失敗する。今の見回りの失敗と同じに数え、3回続けば台は保存して止まる。止めた後の時間は台に控え、台帳が次に確かめたときに1回だけ足す |
| 台のalarm | コンテナは、`inactivityTimeoutMs`の5分でCloudflareが止める。台帳は、知らせが3分を過ぎて途切れた台を、起動の判断、状態の表示、見回りのときに確かめる。止め終えていれば時間を足し、動いていればalarmを予約し直させる。台帳からはコンテナを消さない |
| 枠を取った後、台へのstartが届かない | 枠を残して数え、台帳が確かめたときに外す。台がはっきり断ったときはすぐ外す |
| 台帳が知らない起動の台 | 次の見回りで止めさせる |

「台のalarmが落ちても5分で止まる」は、この段では`main`以外の台に画面の中継が届かないことに頼っている。中継が届くと、中継のたびにコンテナが起きたままになる。中継をつなぐ段で、止め忘れの防ぎ方をやり直す。

## 前の版に戻す

戻す前に「保存して止める」を押し、`main`と全部の台が止まってから戻す。前の版のコードは、どの名前のDurable Objectのalarmでも`main`のコンテナを扱う。台にalarmが残っていると、そのalarmが`main`のコンテナを消すことがある。止め終えた台には、止めた印の`session`だけが残り、alarmは残らない（`test/fleet.test.ts`）。`main`に足した`boxes`と`environments`は前の版が読まないので、`main`は今と同じに起きる。

## 費用

#25で作ったtraceの台本（偽物の上でDurable Objectを動かし、呼び出しを全部書き出す。repoには入れていない）で、直す前と後を比べた。1台のときに増えたのは次だけである。

- 見回り1回ごとに、storageの読み2回（`boxes`）
- 起動1回ごとに、コンテナへのHTTP 1回（environmentIdを読む）と、storageの読み1回。値が変わったときだけ書き1回
- `main`を起こす判断と状態の表示のときに、storageの読み数回
- Durable Objectが作られるたびに、storageの読み1回（`container`）

alarmの数と、Durable Objectどうしの呼び出しは増えていない。2台目からは、台ごとに今の`main`と同じ1分ごとのalarmと、台帳への呼び出しが1分に1回増える。

## 確かめたこと

- `test/fleet.test.ts`: 偽物のコンテナと保存で、台帳と台をつないで確かめる。上限、同時の頼み、2台の起動と停止、退避の置き場、止め終えた台のalarm、environmentIdの重なり、台帳が落ちたとき、alarmが無くなったとき
- 手元のviteとDockerで、確かめるための経路を別の写しに置き、台帳を通して2台を起こした。上限1で2台目と`main`が断られ、上限2で2台が動き、片方を止めてももう片方が動き続け、それぞれが自分の`workspaces/<id>/`の退避から戻った。画面の「保存して止める」の後に、どの台にもalarmが残らなかった
- 本番では確かめていない
