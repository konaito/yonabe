# statusの記録とWorkers Logs

## Sub-features
- `status`の`log`にある記録は、全部がWorkers Logsの`console`の行にも出る
- コンテナを起こすたびに、Sandboxが`{"egress":"intercept","container":…}`を1行出す（#43）

## どの行がどこに出るか
`log`に書く場所は`durable-objects/workspace.ts`の`note()`だけで、保存した後に同じ中身を`{"workspace":<event>,…}`の1行で`console.log`に書く。runの台の記録も、台帳の`unitNote`を通って同じ`note()`に届く。両方に同じ行が出ることは`test/isolated/run-units-flow.ts`が見る。記録の種類と場所は、次のコマンドで並ぶ。

```sh
grep -rnE 'note\(["`]' lib durable-objects
```

`console`にだけ出て、`status`に出ない行もある。

| 行の始まり | 書く場所 | 出るとき |
| --- | --- | --- |
| `{"egress":"intercept"` | `lib/egress-intercept.ts` | コンテナを起こすとき |
| `egress refused:` | `lib/egress.ts` | 中継が要求を断ったとき |
| `access jwt rejected:` | `lib/access.ts` | Accessの値の検査に落ちたとき |
| `relay:` | `routes/[...path].ts` | t3の画面への中継が失敗したとき |
| `mcp:` | `lib/mcp.ts` | `/api/mcp`の処理が失敗したとき |
| `workspace alarm (`、`turns:`、`checkpoint:` | `lib/lifecycle.ts` | alarmの中の処理が失敗したとき。`checkpoint:`は`checkpoint-failed`として`status`にも出る |
| `github:`、`links:`、`history:`、`pr refresh:` | `durable-objects/workspace.ts` | それぞれの処理が失敗したとき |
| `unit <id> note <event>:`、`unit <id> closed:`、`alarm ignored:` | `lib/box.ts` | runの台から台帳に届かなかったとき。`note`の行が出た記録は、`status`にも無い |

## Driving it
本番だけ。読むだけで、コンテナは起こさない。

```sh
scripts/cloud.sh status | scripts/logs-check.sh 2    # 直近2時間を突き合わせる
```

終わったと言える状態は、`missing`が空で、終了コードが0。`intercept`には、起こした回数だけ行が並び、`container`が`main`かrunの台のidになる。

`missing`があっても、書かれなかったとは言えない。時間を空けて、同じ範囲を引き直す。記録の正本は`status`で、Workers Logsの行が無いことだけを理由に、動きが失敗したと判断しない。

## Gotchas
- Workers Logsへの反映は、Cloudflareの文書では[15〜60秒ほど](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)。持ち主の環境では、書いてから10〜22分たった行が5件届いていないことがあった。約20分後に同じ範囲を引き直すと、全部あった（2026-12-17、1回）。この5件が遅れた理由は分かっていない（#55）
- `intercept`の行は、もっと遅れる。Durable Objectの`console`の行は、そのとき動いているリクエストの記録に付き、リクエストが終わってから送られる。コンテナを起こすのは最初のexecのRPCで、その戻り値にはstubが入る。[stubを放すまでRPCは終わらない](https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/)が、Void 1.16の`sandbox.run()`は放さず、呼ぶ側からも放せない。持ち主の環境では、開いたままのRPCは、最後のexecが始まってから約15分後に、まとめて切れた。11日間の56回のうち37回で、最後に始まったRPCが890〜910秒開いていた（#57）。`intercept`の行は、コンテナを止めてから15分ほど待って引く
- Workers Logsの記録の時刻は、長く開いていたRPCでは始まりでも終わりでもない。同じDurable Objectに最後に届いたリクエストの始まりの時刻が、まとめて付いていた（2回見て2回とも）。始まりの時刻は、`cf sql query`で`events.durableObjectsInvocations`の`timestamp`から読む。`wallTimeUs`を足すと終わりになる
- #43を確かめるときは`intercept`の行を待たず、MCPの記録の`container`を見る（`features/mcp-gateway.md`の「どのコンテナからの要求か」）。呼び出しの直後に読める
- alarmの中で書いた行の`$workers.eventType`が、`alarm`でなく`jsrpc`になることがある。行は書いた処理ではなく、一番新しく届いたリクエストに付くため（[workerdの`getCurrentIncomingRequest`](https://github.com/cloudflare/workerd/blob/v1.20261208.1/src/workerd/io/io-context.h#L1672-L1686)）。画面が`status`を読み続けている間は、多くの行がこの形になる
- 2つの版を比べるときは、記録を書いてから引くまでの時間をそろえる
