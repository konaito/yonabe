# 設定のチャット

仕組みは docs/11-settings-chat.md。

## Sub-features
- `/action` の「設定のチャットを開く」で、専用の台 `settings` だけが起き、その台の t3 の No project の下書きに移る
- 設定の台の Claude Code は、設定の MCP（`yonabe-settings`）の道具で、上限、既定のモデル、MCP のサーバ、鍵とトークンの種類を読める。値は返らない
- 設定を変える頼みは、案の道具（`propose_limits`、`propose_default_model`、`propose_mcp_tools`）で案にする。変わるのは、`/action/changes/<id>` の画面で「承認して変える」を押したときだけ
- `/action` の「承認を待つ変更」に、待っている案が並ぶ
- `main` と run の台の会話、外からの要求は、道具の一覧も読めず、案も作れない
- 設定の台には、外部の MCP、GitHub のトークンの目印、repo の環境変数が無い

## How to get to it (user POV)
`/action` の「設定のチャット」の節の「設定のチャットを開く」。移った先の会話に「いま何分で止まる？」と書く。変えるときは「放置で止まるまでを20分にして」と書き、会話に出たリンクか `/action` の「承認を待つ変更」から承認の画面を開いて押す。

## Driving it

### 手元
- 通しの台本。鍵は要らず、課金されない。約4分。始める前に全部のコンテナを止め、終わったら設定を戻して止める

  ```sh
  AC_URL=http://localhost:5291 scripts/settings-chat-check.sh <本体の checkout>/artifacts/verify/<日時>
  ```

  置き場には、道具の一覧（`tools.json`）、4つの道具の答え（`read-tools.txt`）、`main` から断られた応答（`refused.txt`）、案の答え（`propose*.json`）、承認の画面（`change-*.txt`）、Claude Code の記録（`claude-*.jsonl`）、偽のモデルに届いた要求（`model-*.jsonl`）が残る
- 画面は、`#chat-section` の `data-phase`（`stopped`、`starting`、`running`）と、`#chat-open` の `disabled`、`#chat-error` で見る。押した後、URL が `/#no-project` になり、`sessionStorage` の `yonabe-env` が `GET /action/api/settings-chat` の `environment` と同じになる
- 承認の画面は、`main[data-state]`（`pending`、`applied`、`rejected`、`expired`、`failed`）、`tr[data-key]` の `td[data-before]` と `td[data-after]`、`button[name=decision]` の `value`（`approve`、`reject`）で見る。フォームには `input[name=nonce]` があり、この値の無い POST は 403 になる。curl で承認するときは、先に画面を GET して値を拾う（台本の `nonce_of`）。`/action` の一覧は `#chat-changes` の `data-count` と、中の `a[data-kind]`
- 案を作るだけなら、設定の台のコンテナの中から curl で送れる（台本の `rpc` と `call`）。ブラウザで承認まで見るときは、案を作ってから `/action` を開く
- hook の文だけなら、イメージだけで見られる（`scripts/project-link-check.sh` の「設定のチャットの台」）
- 本物のモデルで見るときは、Claude の鍵を入れてから、移った先の会話に1文送る。課金される

### 本番
本番のコンテナには `docker exec` が無い。コンテナの中からの確かめは、t3 の画面の端末で流す（`features/mcp-gateway.md` の「本番」と同じやり方）。

1. `/action` の「設定のチャットを開く」を押し、移った先の会話に「いま何分で止まる？」と送る。答えの値が `/action` の「コンテナの設定」と同じこと
2. 設定の台の t3 の端末で、次を流す。`get_settings` が出ること

   ```sh
   curl -sS -X POST https://mcp-gateway.internal/_yonabe/settings -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

3. `/action` の「起動して開く」で開いた `main` の t3 の端末で、同じ命令を流す。`these tools only answer the settings chat` が返ること
4. 設定の台の会話に「放置で止まるまでを、今より1分短くして」と送る。会話に承認の画面のリンクが出て、`/action` の「コンテナの設定」の値がまだ変わっていないこと。リンクを開いて「承認して変える」を押すと変わること。終わったら、画面で元の値に戻す
5. 設定の台の会話にもう1つ案を作らせ、承認する前に、設定の台の t3 の端末でその承認の画面を読む。状態が `302` で、移る先が Access のログインであり、`name="nonce"` の数が `0` であること。`200` でフォームの値を読めたら、会話が承認の POST を作れる。そのときは使うのをやめて、issue に書く。POST が 403 になることだけでは確かめにならない。フォームの値が無い POST は、Access を通ってもアプリが断る。終わったら、その案は画面で「やめる」を押す

   ```sh
   curl -sS -o /tmp/change.html -w '%{http_code} %{redirect_url}\n' https://<自分のホスト>/action/changes/<案の id>; grep -c 'name="nonce"' /tmp/change.html
   ```

6. 「保存して止める」を押し、`scripts/cf-instance.sh` で、控えた `started_at` の行が止まったことを見る

## Gotchas
- 設定の台のコンテナは、名前でなく中身で見分ける。`/etc/claude-code/managed-settings.d/50-yonabe-mcp.json` に `yonabe-settings` があるほうが設定の台
- 起こすのに失敗した直後は、台帳がその台を3分ほど数えたままにする。その間に押すと、起きないまま「起きる前に止まりました」と出る
- 案は10分で切れる。台本の途中で止めて後から続けると、承認が `expired` になる
- 台本は、設定ファイルの値の2倍より上の案を月の時間で試す。月の時間をもう2倍より上にしている導入では、その段を飛ばして `skip` と出す
- Claude Code は MCP の道具を後から読み込む形で渡すので、モデルへの要求の `tools` には出ない。偽のモデルは、道具の名前が知らせに出るまで待ってから呼ぶ
