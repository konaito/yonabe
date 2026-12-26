# Contributing

日本語: [CONTRIBUTING.ja.md](CONTRIBUTING.ja.md)

The maintainer writes the issues and pull requests here in Japanese. Yours are welcome in English or Japanese. Report security problems as described in [SECURITY.md](SECURITY.md). [CLAUDE.md](CLAUDE.md) (in Japanese) has the detailed rules for the code, and Claude Code reads it when you open this repository.

## Keep personal information out

Issues, pull requests, commits and their logs are public. Before you post, remove email addresses, account IDs, the domain of your installation, Cloudflare Access values, paths on your computer, names of private repositories, keys and tokens. Check screenshots too. Use `example.com` in examples.

## Before you open a pull request

```sh
bun install --frozen-lockfile
bunx void prepare
bun run typecheck
bun test
bun run build
```

If you changed `container/`, run these too. They need Docker and do not touch Cloudflare:

```sh
docker build --platform linux/amd64 -t yonabe:ci container
./scripts/state-roundtrip.sh yonabe:ci
./scripts/github-routing.sh yonabe:ci
bun scripts/exec-caps-check.ts yonabe:ci
```

The last script checks the permissions of the commands that the Worker runs in the container. Run it when you change `lib/container.ts` or `lib/exec-caps.ts` too. It clones a public GitHub repository (`octocat/Hello-World`) without a token.

This script exits with 0 when every check passes. When a check finds something that it should not find, the script prints `FAIL` and exits with 1. When no check failed but the script could not finish some of them, it prints `UNVERIFIED` and exits with 3. You get 3 when Docker could not start a command, or when the process that watches for values left no record. Do not count a run that ended with 3 as a pass. Run the script again.

CI runs all of them on every pull request and on every push to `main`. To run the app on your computer, see [Development](README.md#development) in the README.

When you update T3 Code (`T3_VERSION` in `container/Dockerfile`), run `bun scripts/t3-client.ts update` to rewrite `container/t3-client.json`. It lists the T3 Code page files the Worker serves, and the build and the image stop when it does not match. Also run `scripts/project-link-check.sh`, `scripts/chat-check.sh`, `scripts/codex-hook-check.sh`, `scripts/routing-check.sh` and `scripts/transcript-read-check.sh`. Run `scripts/codex-hook-check.sh` when you update Codex too. When you change `client/chat.js`, run `scripts/chat-check.sh`. When you change `lib/routing.ts`, `lib/relay.ts`, `lib/t3-client.ts`, `client/environment.js`, `lib/unit-page.ts` or `client/unit.js`, run `scripts/routing-check.sh`. When you change `lib/relay.ts`, `lib/transcript-view.ts` or `client/transcript.js`, run `scripts/transcript-read-check.sh`. CI does not run these five. `scripts/project-link-check.sh` and `scripts/codex-hook-check.sh` need only Docker. `scripts/routing-check.sh` and `scripts/transcript-read-check.sh` need Docker and `agent-browser`. `scripts/chat-check.sh` needs a running Yonabe, `agent-browser` and two T3 Code chats. The top of each file says how to use it.

In the pull request, write why you made the change as well as what changed.

### The private value check

`bun test` looks for personal values in the files Git tracks. It finds the ones with a known shape, such as tokens, IDs and email addresses. To make it find your own domain or name too, list them in `.private-values`, one per line. Git ignores that file.

CI reads the maintainer's list from a secret. GitHub does not give secrets to pull requests from forks, so there CI checks only the known shapes and shows a warning. The warning does not fail the run.

### Code that keeps costing money

Durable Objects have no spending limit. If you add or change an alarm, a timer, a retry, a loop or an SQL query, look at every match of this command that you touched:

```sh
rg -n -g '*.ts' -e 'setAlarm\(' -e 'async alarm\(' -e 'set(Interval|Timeout)\(' -e '\.accept\(\)' -e 'while \(' -e 'for \(;;\)' -e 'sql\.exec|\.prepare\('
```

- An alarm sets the next alarm only while the container is running or work is waiting. It sets one for right now only when work is waiting
- Retries have a maximum count and a growing delay
- A constructor sets an alarm only when none is set
- A loop does not read or write storage row by row without a limit

Write what you checked in the pull request, under "Runaway cost".

### Cleanup in scripts

In `scripts/`, register cleanup with `on_exit` from `scripts/on-exit.sh` instead of `trap ... EXIT`. Where a script succeeds, call `finish` instead of `exit 0`. On macOS, `/bin/bash` (3.2) can return exit code 0 when a script with `set -eu` and an `EXIT` trap stops on an unset variable. `on_exit` makes a script that ends without `finish` return 1. `bun test` checks these rules.

### Values read from the page

In `scripts/cloud.sh`, put a value read from the page (the output of `ab`, `js`, `api`, and the functions that call them) in a variable first, as `x=$(...)`. Bash's `set -e` stops on a failed `$( )` only when it is the whole right side of an assignment. As a `case` word, inside `[ ]`, as a command argument, after `<<<`, in `<( )`, or as two `$( )` in one assignment, a failed read goes on with an empty value. The script then reports success and exits 0 without checking anything.

An assignment inside a function does not stop on failure when the function is called under `||`, `&&` or `if`. Inside a function, handle the failure with `|| die "..."`. When a loop should treat a failed read as "not yet" and keep waiting, write it as `|| x=""`. `bun test` checks these rules.

In the other scripts in `scripts/`, do not pass a reading `$( )` (`curl`, `docker`, `agent-browser`, and the functions that call them) straight into a comparison that expects an empty value or 0. A failed `$( )` is empty, and `grep -c` and `wc` count the empty input as 0. A comparison that checks "the value is absent", "nothing is printed" or "0 hits" then passes even when nothing was read. Put the value in a variable first with `x=$(...)`, or compare against a value that is not empty (such as `""` from `JSON.stringify`). Make that assignment outside a function, or handle its failure with `|| ...`. `local x=$(...)`, and an assignment inside a function called under `||`, `&&` or `if`, do not stop when the read fails. A function that also reads the error text with `2>&1` is not empty when the read fails, so it can be passed as it is. `bun test` checks this rule as well.
