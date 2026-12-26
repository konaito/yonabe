# 導入と消し方

`scripts/setup.ts`、`scripts/teardown.ts`、`scripts/install-lib.ts`、`lib/settings.ts` を変えたときに流す。Cloudflare に作って消すので、持ち主の了解を得てから行う。本番の名前は使わない。

## 手順

この repo で流し、導入は書き出した先で行う。`N` は試験の名前、`OUT` は空のディレクトリ。

```sh
ACTION_ACCOUNT=<ID> ZONE=<ゾーン ID> scripts/inventory.sh > before.txt
bun run export $OUT && cd $OUT && bun install
<repo>/scripts/answer.py 'Email address=<自分の email>' 'Continue?=y' -- bun run setup --name $N
AC_EMAIL=<自分の email> scripts/cloud.sh login; scripts/cloud.sh start; scripts/cloud.sh stop
<repo>/scripts/answer.py 'Continue?=y' -- bun run setup --domain <使っていないホスト名>   # 独自ドメインも見るとき
<repo>/scripts/answer.py "Type \"$N\"=$N" -- bun run teardown
cd <repo> && ACTION_ACCOUNT=<ID> ZONE=<ゾーン ID> scripts/inventory.sh > after.txt; diff before.txt after.txt
```

## 判定

- setup の最後の「Signed-out requests」が全部 `ok` で、終了コードが0
- `start` が `{"openSeconds":…}` を返し、`cf-instance.sh` の同じ `started_at` の行が `failed` か `stopped` に変わる
- `diff` に試験の名前と、setup のログに出たイメージのタグが無い。teardown の「Done」だけで決めない。「Done」と出たのにイメージが残ったことがある
- `~/.config/action/$N` が無い

## 注意

- ホスト名は、試す前に手元で引かない（`dig`、`curl`、ブラウザ）。「無い」という答えを30分ほど覚えられ、setup がその間待つ
- 途中で切る試験は、`Building` の表示の後に Ctrl-C し、同じ命令をもう一度流す
