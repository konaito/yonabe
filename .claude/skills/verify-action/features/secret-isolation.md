# 認証の値をコンテナに入れない

## Sub-features
- GitHub のトークンと Claude の鍵の値は、コンテナのどこにも無い。ファイルと環境変数には目印（`action-github-placeholder-<owner>`、`sk-ant-…-action-placeholder-…`）だけがある
- コンテナから `github.com`、`api.github.com`、`uploads.github.com`、`api.anthropic.com` へ出る HTTPS は、Worker が受けて目印を本物に替える
- Claude の値を付けるのは `lib/egress.ts` の `CLAUDE_ROUTES` の道だけ。ほかの道で目印を使うと 403 になり、Worker のログに `egress refused: <method> <道>` が出る
- repo と organization の設定を変える要求と、`Host` を偽った要求は、Worker が 403 で断る
- `main` 以外の台（run の台など）からの GitHub への要求は、その台の repo に絞る（docs/03 の「台のrepoに絞る」）。範囲の外の書き込みは 403 と `action app: this container only changes <owner/repo> on GitHub`、範囲の外の読みは値なしで送り、Worker のログに `egress narrowed: <台の id> …` が出る。`main` は絞らない

## How to get to it (user POV)
画面には出ない。鍵とトークンを保存して起動すれば、git、gh、Claude Code がそのまま動く。

## Driving it
- 手元だけで流す。`AC_URL=http://localhost:5325 scripts/secret-reach-check.sh` が `PASS` で終了コード0。保存した鍵とトークンを上書きして消すので、本番には向けない（台本が localhost 以外を断る）
- 中継が効いていることは、コンテナの中から目印のまま `gh api user --jq .login` と private の repo の `git clone` が通ることで見る。値を付けずに通るのは中継のおかげである
- 断ることは、コンテナの中から `curl -X PATCH https://api.github.com/repos/<owner>/<repo> -H "authorization: token action-github-placeholder-_any" -d '{}'` が 403 と `action app: changing repository …` を返すことで見る
- Claude の道を絞っていることは、コンテナの中から `curl https://api.anthropic.com/v1/mcp_servers -H "x-api-key: $ANTHROPIC_API_KEY"`（t3 の環境の目印）が 403 と `action app: the saved Claude credential …` を返すことで見る。setup-token のときは `authorization: Bearer $CLAUDE_CODE_OAUTH_TOKEN` にする
- Claude Code か t3 の版を上げたら、手元でターン、サブエージェント、WebFetch、`/context`、再開を1回ずつ流し、`grep "egress refused" artifacts/dev.log` を見る。手元の 2.1.347 で出るのは `/api/claude_cli/bootstrap` と `/api/claude_code_penguin_mode` の2つ。本番の setup-token の run では、ほかに `/api/event_logging/v2/batch`、`/api/artifacts/mcp`、`/api/eval/sdk-…` も出る。増えていたら、推論に要る道かを調べてから `CLAUDE_ROUTES` に足す
- 台の絞り込みは、偽物の上の `test/isolated/egress-units-flow.ts`（`bun test test/egress-units-flow.test.ts`）と `test/egress-scope.test.ts` で見る。本物では、run を1件流し、履歴からその台を開いて t3 の端末で次を流す
  1. `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://api.github.com/repos/<run の repo と別の owner>/<repo>/issues -H "authorization: token action-github-placeholder-_any" -d '{}'` が 403 で、本文が `action app: this container only changes <run の repo> on GitHub`
  2. run の repo への `gh pr view <番号>` と `git push` が通る。Worker のログに、この2つの `egress narrowed` は出ない
  3. `main` の端末で1と同じ要求を送ると、403 にならず GitHub の答え（権限が無ければ 404 など）が返る
- 本物の Claude の経路は、テスト用の API キーを保存して、画面のターン（`scripts/cloud.sh turn`）が答えを返すことで見る
- Worker のコマンドの capability（docs/03 の「Workerのコマンドからcapabilityを外す」）は、端末の見張りで見る。本番ではデプロイの後に5分待ち、`stop` と `start` をしてから流す。それまでは前のイメージのままで、sandbox-shim のラッパーと `repo-git.mjs` が無い
  1. `repo <owner/repo>` の後、`AC_PROJECT=<owner/repo> new` で下書きを開き、`term "$ROOT/scripts/exec-caps-inside.sh" <png> self` と `term … watch 300` を流す。`$ROOT` は SKILL.md の `term` の行にある
  2. `env-set <owner/repo> EXEC_CAPS_CHECK`（値は試しのもの）、`repo <owner/repo>`、`AC_PROJECT=<owner/repo> new`、`term … show` の順に流す。`env-set` は画面を `/action` に戻すので、`repo` で t3 に移ってから `new` する
  3. `show` に出るのは `github.mjs open`、`repo-env.mjs put`、`state.mjs turns` の3つ。本番では `repo-env.mjs put` が `CapPrm=0000000000000400`（`net_bind_service`）と `environ=denied`、ほかは `CapPrm=0000000000000000`。どれも `NoNewPrivs=1`。`self` は `CapPrm` が0で、3つのファイルが `not writable`
  4. sandbox-shim と `t3 auth session issue` は起動の途中で流れるので、この手順では出ない。手元の本番の形（`scripts/exec-caps-check.ts`）で見る。手元の Docker の exec は初めから capability が無いので、手元の vite で流すと全部0になる。この台本は、値が見えたときなど確かめた期待が外れると `FAIL` と書いて1で終わり、確かめを終えられなかっただけなら `UNVERIFIED` と書いて3で終わる。3の回は通過に数えず、流し直す。`UNVERIFIED` と `retry:` の下に出る監視役の様子（終了コード、標準エラー、状態、load average）は、原因を調べる手がかりとして証拠に残す
  5. 終わったら `env-delete <owner/repo> EXEC_CAPS_CHECK`

## Gotchas
- Apple silicon の手元では、`scripts/exec-caps-check.ts` の監視役（x86 の node）が、Rosetta の assertion（`was_rosetta_process_invoked_directly`）で終了コード133で落ちることがある。監視役が、終わりかけのプロセスの `/proc/<pid>/cmdline` を読んだときに起きる。台本は `retry:` と書き、その項目を3回まで流し直す。値が見えた回は流し直さない（#111）
- 手元の Docker はほかの利用者の capability を落とすが、本番の exec は root と同じ capability を持って始まる。会話と Worker の命令からは外してある（docs/03）が、台本は node でなく root で探す
- 起動の途中の `trustEgressCa` が失敗したら、intercept が登録されていない。Void を上げて `VoidPlatformSandbox` の形が変わった可能性がある（`test/egress.test.ts`）
- 動いているコンテナに鍵を保存すると止まる。台本は止まりきるのを待ってから起こす
