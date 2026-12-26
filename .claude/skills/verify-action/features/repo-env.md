# repo ごとの環境変数

## Sub-features
- repo（owner/repo）ごとに名前と値を保存する。画面と API は名前と時刻だけを返す
- 保存した値は、その repo のセッション（画面と API の run）で Claude Code の Bash が毎回読む。別の repo のセッションには入らない。開いているセッションにも次の Bash から入る
- コンテナの中の Claude が `action-env need NAME` で知らせた名前が、画面のその repo に「足りない」として出る
- 足りない名前を全部保存すると、needs-env で終えた API の run は同じスレッドで続きの run が自動で始まる。画面のスレッドは、動いていれば続きの文が届く
- 断る名前（`GIT_*`、`GH_*`、`GITHUB_TOKEN`、`ANTHROPIC_*`、`ACTION_*`、`PATH`、`UID` など、一覧は `lib/repo-env.ts`）は 400

## How to get to it (user POV)
`/action` の「repo の環境変数」（`#env-section`）。repo、名前、値を入れて「保存」。足りない名前の行は「値を入れる」を押すと、repo と名前が欄に入る。

## Driving it
- 一覧: `scripts/cloud.sh env`。判定は `#env-section` の `data-count`（保存した数）と `data-need`（足りない数）、`#env-list li` の `data-state`（`set` か `need`）、`data-repo`、`data-name` で見る
- 保存: `printf %s "$VALUE" | scripts/cloud.sh env-set <owner/repo> <NAME>`。足りない行から入れるときは `env-enter`。出力の `saved` は `#env-state` の文
- 消す: `scripts/cloud.sh env-delete <owner/repo> <NAME>`
- コンテナの中の振り分けは `scripts/repo-env-check.sh`（Docker だけ。GitHub と Anthropic に出ない）。`--claude <鍵の env ファイル>` で、本物の claude の SessionStart まで見る
- 足りない変数から続くまで（手元の vite と Docker、試験用 repo の issue）
  1. issue に「環境変数 `DEMO_SERVICE_KEY` が無いと進めない。あれば `env-check.txt` に ok と書いて PR」と書く。`ACTION_*` のような断る名前を使うと、`action-env need` が終了コード2で断り、run は needs-env でなく no-pr で終わる
  2. `scripts/runs.sh post <owner/repo> <issue>` の後、`wait` が failed で `error.kind` が `needs-env`、`envNeeded` に名前が入る
  3. issue のコメントに名前があり、値と action のホスト名が無い（`gh issue view <issue> -R <owner/repo> --json comments --jq '.comments[-1].body'`）
  4. 画面の `#env-list li[data-state=need]` に名前が出る。`env-enter` で値を保存すると、`saved` が「続けました」になる
  5. `scripts/runs.sh raw GET /api/runs` に `parent` が元の run の続きの run が出て、done と `prUrl` になる。PR の差分が issue のとおり
- 画面のスレッド: その repo を開いて `new` の後、`turn 'Run action-env list, then run: if [ -n "$NAME" ]; then echo NAME_SET len=${#NAME}; else echo NAME_UNSET; fi. Reply with both outputs.'`。`NAME_SET len=<値の字数>` が出る。別の repo のスレッドでは `NAME_UNSET`

## Gotchas
- 名前に `KEY`、`TOKEN`、`SECRET`、`PASS` を含む変数は、歯止めが `printenv NAME` を止める。有無は `${#NAME}` で見る。歯止めに一度止められたスレッドでは、Claude が言い換えた確かめも断るので、新しいスレッドで聞く
- 名前に `OAUTH_TOKEN` を含む変数は、その名前を書いた Bash のコマンドを歯止めが全部止める（`action-env need` も `$NAME` も）。画面から保存すると、プログラムの中から読む形でだけ使える
- 値は exec の環境変数でコンテナに渡る。手元の Docker でも `docker inspect` には出ないが、動いている `node repo-env.mjs` の `/proc/<pid>/environ` には一瞬だけある
- デプロイの直後に古いイメージのまま動いているコンテナでは、`repo-env.mjs` が無いので保存しても書けない（`saved` が「書けませんでした」）。止めて起こせば入る
- `CLAUDE_ENV_FILE` に書くのは読む1行だけ。値が `~/.claude` に残らないことは、`grep -r <試験の値> /home/node` が空で見る
