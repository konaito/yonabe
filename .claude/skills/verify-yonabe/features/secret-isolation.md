# 認証の値をコンテナに入れない

## Sub-features
- GitHub のトークンと Claude の鍵の値は、コンテナのどこにも無い。ファイルと環境変数には目印（`yonabe-github-placeholder-<owner>`、`sk-ant-…-yonabe-placeholder-…`）だけがある
- コンテナから `github.com`、`api.github.com`、`uploads.github.com`、`api.anthropic.com` へ出る HTTPS は、Worker が受けて目印を本物に替える
- Claude の値を付けるのは `lib/egress.ts` の `CLAUDE_ROUTES` の道だけ。ほかの道で目印を使うと 403 になり、Worker のログに `egress refused: <method> <道>` が出る
- repo と organization の設定を変える要求と、`Host` を偽った要求は、Worker が 403 で断る

## How to get to it (user POV)
画面には出ない。鍵とトークンを保存して起動すれば、git、gh、Claude Code がそのまま動く。

## Driving it
- 手元だけで流す。`AC_URL=http://localhost:5325 scripts/secret-reach-check.sh` が `PASS` で終了コード0。保存した鍵とトークンを上書きして消すので、本番には向けない（台本が localhost 以外を断る）
- 中継が効いていることは、コンテナの中から目印のまま `gh api user --jq .login` と private の repo の `git clone` が通ることで見る。値を付けずに通るのは中継のおかげである
- 断ることは、コンテナの中から `curl -X PATCH https://api.github.com/repos/<owner>/<repo> -H "authorization: token yonabe-github-placeholder-_any" -d '{}'` が 403 と `Yonabe: changing repository …` を返すことで見る
- Claude の道を絞っていることは、コンテナの中から `curl https://api.anthropic.com/v1/mcp_servers -H "x-api-key: $ANTHROPIC_API_KEY"`（t3 の環境の目印）が 403 と `Yonabe: the saved Claude credential …` を返すことで見る。setup-token のときは `authorization: Bearer $CLAUDE_CODE_OAUTH_TOKEN` にする
- Claude Code か t3 の版を上げたら、手元でターン、サブエージェント、WebFetch、`/context`、再開を1回ずつ流し、`grep "egress refused" artifacts/dev.log` を見る。手元の 2.1.347 で出るのは `/api/claude_cli/bootstrap` と `/api/claude_code_penguin_mode` の2つ。本番の setup-token の run では、ほかに `/api/event_logging/v2/batch`、`/api/artifacts/mcp`、`/api/eval/sdk-…` も出る。増えていたら、推論に要る道かを調べてから `CLAUDE_ROUTES` に足す
- 本物の Claude の経路は、テスト用の API キーを保存して、画面のターン（`scripts/cloud.sh turn`）が答えを返すことで見る
- Worker のコマンドの capability（docs/03 の「Workerのコマンドからcapabilityを外す」）は、スレッドか下書きを開いて `scripts/cloud.sh term scripts/exec-caps-inside.sh <png> watch 300` の後、`repo` と `env-set` を流し、`term … show` で見る。値を渡す `repo-env.mjs put` は `CapPrm=0000000000000400`（`net_bind_service`）と `environ=denied`、`t3 auth session issue` は `CapPrm=0000000020000000`（`audit_write`）、ほかは `CapPrm=0000000000000000`。どれも `NoNewPrivs=1`。手元の Docker の exec は初めから capability が無いので、手元では全部0になる。本番の形は `scripts/exec-caps-check.ts` で見る

## Gotchas
- 手元の Docker はほかの利用者の capability を落とすが、本番の exec は root と同じ capability を持って始まる。会話と Worker の命令からは外してある（docs/03）が、台本は node でなく root で探す
- 起動の途中の `trustEgressCa` が失敗したら、intercept が登録されていない。Void を上げて `VoidPlatformSandbox` の形が変わった可能性がある（`test/egress.test.ts`）
- 動いているコンテナに鍵を保存すると止まる。台本は止まりきるのを待ってから起こす
