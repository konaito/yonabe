# action

Run [T3 Code](https://github.com/pingdotgg/t3code) and Claude Code in your own Cloudflare account, and use them from any browser. You can also send an issue number and get a pull request back.

- **You need** a Cloudflare account on the Workers Paid plan, a way to pay for Claude (an API key or a subscription), and Docker while you install. [Full list](#what-you-need)
- **It costs** $5 a month for Workers Paid, plus an estimated $2.24 in a month that uses all 40 container hours of the default limit. Claude is paid separately. [Details](#cost)

action is an unofficial tool. It is not affiliated with, endorsed by, or supported by T3 Tools, Inc. or Anthropic.

日本語: [README.ja.md](README.ja.md)

## What it does

- Opens T3 Code in a browser, with Claude Code running next to it in one container. Work continues after you close the browser
- Lets you pick Codex and Antigravity CLI (agy) in T3 Code chats too. They are off by default. Turn them on under Providers in T3 Code's settings and sign in with your own account. The sign-in survives a stop. In Codex chats set to Auto, Codex has its own model review a command before it commits or uses the network. We have tested Auto in local Docker, but not on Cloudflare yet ([docs/09](docs/09-codex-agy.md), in Japanese)
- [Finds the repository from your message](#starting-from-one-chat) and continues the same chat there
- [Fixes an issue and opens a pull request](#fixing-an-issue-through-the-api) when you send the issue number to its API. A GitHub Actions example [starts it from a label](#starting-a-run-from-a-label)
- [Continues on a pull request](#following-up-on-a-pull-request) in the session that opened it, from your text, review comments or failed checks
- Lists [past sessions](#past-sessions), even while the container is stopped, and reopens them
- Takes requests [over MCP](#using-it-from-claude-over-mcp), for example from Claude Code on your computer
- Keeps [environment variables for each repository](#environment-variables-for-each-repository), and continues a run when you save the one it was missing
- Lets Claude Code in the container use [external MCP servers](#external-mcp-servers) you add on the page. Their tokens stay outside the container
- Answers questions about the current settings and takes requests to change them [in a chat](#settings-chat). Nothing changes until you approve it on a page
- Saves the workspace, encrypted, to your own R2 bucket, and restores it on the next start
- Stops by itself: after 15 idle minutes, after 6 hours in a row, and at 40 hours a month. You can [change these limits on the page](#changing-limits-on-the-page)
- Lets in only the email addresses you choose, through Cloudflare Access

One installation is for one person. It is not a multi-user service.

## What you need

| What | Notes |
| --- | --- |
| Cloudflare account on Workers Paid | Containers are not available on the free plan. From $5 a month |
| Cloudflare Zero Trust | The free plan is enough. Open <https://one.dash.cloudflare.com/> once and choose a team name |
| [Bun](https://bun.sh) 1.4 or later, and Git | |
| Docker | Running while you install or update. Docker Desktop, OrbStack and similar all work |
| A way to pay for Claude | See [Claude and GitHub credentials](#claude-and-github-credentials) |

You do not need a domain.

## How it fits together

```mermaid
flowchart LR
  B[Your browser] --> A[Cloudflare Access<br>login by email code]
  A --> W[Worker<br>checks the login again]
  W --> D[Durable Object<br>start, stop, limits, encrypted keys]
  W --> C[Container<br>T3 Code + Claude Code]
  D --> C
  D --> R[(R2<br>encrypted backups)]
  C --> E[Worker<br>adds the saved credentials]
  E --> G[GitHub, Anthropic]
```

It is a [Void](https://void.cloud) app. `lib/settings.ts` turns your settings into the Worker configuration, and `lib/lifecycle.ts` decides when the container starts and stops.

This repository contains no T3 Code source, logo, or prebuilt image. Your computer installs the official `t3` and `@anthropic-ai/claude-code` packages from npm, unmodified, when it builds the container.

The Worker, not the container, serves the files of the T3 Code page. When it builds the Worker, your computer downloads the official T3 Code release from GitHub, checks it against the list in `container/t3-client.json`, and puts the page files into the Worker. What the container answers cannot run with the rights of the page. [docs/10](docs/10-containers.md) explains why (in Japanese, "画面をWorkerが返す"). The Worker adds one script of its own to the T3 Code page. The script shows a chat that moved to a repository as one conversation.

## Install

```sh
git clone https://github.com/konaito/yonabe.git
cd yonabe
bun install
bun run setup
```

`bun run setup` opens your browser to sign in to Cloudflare, asks which email may log in, and checks the plan, Docker and Zero Trust. Then it prints what it will create, what becomes public and what costs money, and waits for your `y`. Nothing is created before that. To only see the plan, run `bun run setup --plan`.

It then creates these, in this order:

1. The Worker, with a new encryption key
2. The Access login for its address, so that the login exists before anything is served, and a service token that only the deploy uses to check the app's health page
3. A private R2 bucket
4. The container image, built on your computer, and the deployment
5. A check that signed-out requests are refused

In our test on an Apple silicon Mac, with the container layers already cached, the deployment step took about 3 minutes. Building the container from nothing took 1 minute 41 seconds on its own. Both were measured once. The whole install took between 72 seconds, with the image already uploaded, and 214 seconds.

If it stops partway, run `bun run setup` again. It continues from what already exists.

When it finishes, **back up `~/.config/action/<name>/master-key`**. Without that key, saved credentials and workspaces cannot be opened.

### Options

| Option | Meaning |
| --- | --- |
| `--name <name>` | Worker name. The bucket and container are named after it. Default `action` |
| `--email <a,b>` | Who may sign in. Used only when the Access login is first created |
| `--domain <host>` | Use your own domain instead of workers.dev. See below |
| `--account <id>` | Needed when you can use several Cloudflare accounts |
| `--plan` | Show the plan and stop |
| `--yes` | Skip the confirmation |

### Using your own domain

By default the address is `https://<name>.<your subdomain>.workers.dev`. To use a hostname in a zone of the same Cloudflare account:

```sh
bun run setup --domain action.example.com
```

You can do this at install time or later. Setup refuses a hostname that already has a DNS record. In our tests the switch took 89 seconds once and more than 20 minutes another time. The new address can take up to about 35 minutes to become reachable from your computer, because a "not found" DNS answer may be remembered for that long. Setup waits for it. When you switch an existing installation, workers.dev is turned off first, so neither address may work during that wait. Cloudflare recommends a domain over workers.dev for production use. To go back, remove `domain` from `action.config.json` and the domain from the Worker's Domains & Routes in the Cloudflare dashboard, then run `bun run setup`.

## Use

1. Open `https://<your address>/action` and sign in with the code sent to your email
2. Add your credentials (next section)
3. Press **Start and open**. T3 Code opens in a new chat without a project when it is ready
4. Press **Save and stop** when you are done, or leave it. It stops by itself

In our measurements a start took 5 to 7 seconds. The first start after an install or update took from 9 to 111 seconds.

The page at `/action` and its messages are in English, or in Japanese when that is the first language in your browser. Messages inside the container and comments on issues are always in English.

### Starting from one chat

In a chat without a project, write what you want to work on, for example "continue the price fix in my shop app". Claude Code looks through the repositories your GitHub token can read. When one fits, action opens it and starts a session there, and the page moves to that session by itself. Your earlier messages stay above a thin line that says **Project changed to owner/repo**. When several fit, Claude Code asks which one.

If the repository is wrong, press **Go back** on that line. The session in that repository stops and leaves the list, and you are back in the first chat, which you can continue. Branches and pull requests that are already on GitHub stay.

The page reloads when it moves to the session and when you go back. Text you were typing comes along. The session runs in a container of its own, started when Claude Code picks the repository. If no container is free, it does not start, and the first chat says how many are running and how to make room. **Go back** saves and stops that container, and starts the container of the first chat if it has stopped. Changes you did not commit stay only in the stopped container, and the page has no way to open it again. A chat without a project inside such a container cannot pick a repository. Claude Code points you to **Open** on `/action` instead, and gives your request back in a form you can copy.

The line and **Go back** come from the script described in [How it fits together](#how-it-fits-together). If an update of T3 Code keeps the script from working, the first message of the session shows a link instead. Open that message, press the link, and go back from the page it opens.

### Claude and GitHub credentials

**Claude.** Save one of these on the `/action` page. Saving a new one replaces the old one and stops a running container.

| Credential | Notes |
| --- | --- |
| API key | From the [Claude Console](https://platform.claude.com/). Billed per use. Checked with Anthropic before it is saved |
| Setup token | Run `claude setup-token` on your own computer. Uses your Claude subscription and lasts one year. Only its format is checked, so a wrong one fails on the first turn |

You can also start without either and sign in to Claude Code yourself inside the container. That sign-in is not saved, so it is gone after a stop.

Use only your own credentials. Anthropic's [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) page says "developers may not collect, store, or intermediate Claude.ai credentials or session tokens". We read that as not covering your own token in your own Cloudflare account, which we never see. We have not confirmed this reading with Anthropic. Do not run action as a service that holds other people's tokens.

**GitHub.** Needed for private repositories, pushes and pull requests.

| Token | Notes |
| --- | --- |
| Classic token, scope `repo` | One token for every repository you can access. Leave the owner empty |
| Fine-grained token | One token for each owner (you or an organization), limited to the repositories you pick. Needs read and write for Contents and Pull requests. We have not tested a real one yet |

Add workflow permission if you want to push changes to `.github/workflows`. Either kind can also push to `main` and merge. action checks the commands that Claude Code, Codex and Antigravity CLI (agy) run and blocks those, but the checks can be bypassed, so use branch protection or rulesets on GitHub.

The token and the Claude key never enter the container. The Worker receives the container's traffic to GitHub and Anthropic and adds the credential there. The Claude key is added only to the requests Claude Code needs for model calls and for your organization's settings, not to other Anthropic APIs. Claude Code inside the container cannot read the values, but it can still act with the token's permissions. If you use runs, use a fine-grained token limited to the repositories you run on, not a classic token. Each run gets its own container. The Worker lets that container write to GitHub only in the run's repository, and read with git and REST only within the same owner. It cannot narrow GraphQL reads, so the advice to use a fine-grained token still holds (see "台のrepoに絞る" in [docs/03](docs/03-credentials.md)).

Once a token is saved, enter `owner/repo` under **Open a repository**. action starts a container for it, clones the repository there and opens a new conversation. T3 Code's own pull request button always uses the default token. For other owners, ask Claude Code to open the pull request.

Deleting a credential on the page does not revoke it. Revoke it at GitHub or Anthropic too. Details, in Japanese: [docs/03-credentials.md](docs/03-credentials.md).

### Past sessions

The **History** section lists past sessions, newest activity first, with repository, branch, pull request and state. You can search by title, branch or `#12`, and filter by repository and state. It opens while the container is stopped. Press a session to start the container if needed and open it in T3 Code, where you can keep asking in the same conversation. Sessions started in T3 Code show up too.

### Environment variables for each repository

Save the values your tests and builds need, such as a database URL, once for each repository. On the `/action` page, under **Repository environment variables**, enter the repository, a name and a value. Claude Code reads them in every Bash command of that repository's sessions and API runs, including sessions that are already open.

- When Claude Code reports that a variable is missing, its name appears in the same place on the page. An API run that cannot go on without it ends with `needs-env`, and action writes the missing names, but no values, on the issue
- When you save all the missing values, action continues in the same session. For an API run, it starts a follow-up run by itself. A session you started in T3 Code continues only if the container is running
- Only the Bash commands of Claude Code get the variables. T3 Code's terminal and Git buttons do not
- **Claude Code can read these values**, and so can instructions hidden in an issue or a file it reads (prompt injection). Every session can read the values of every repository, because every container receives all of them. Save only values you could afford to leak, with the narrowest scope
- Names that action, Git or Claude Code depends on are refused, such as `PATH`, `GITHUB_TOKEN`, `GIT_*` and `ANTHROPIC_*`. A repository can have up to 50 variables of up to 32 KiB each

Details, in Japanese: [docs/03-credentials.md](docs/03-credentials.md) and [docs/04-runs-api.md](docs/04-runs-api.md).

### External MCP servers

Under **MCP servers** on the `/action` page you can add remote MCP servers for Claude Code in the container. There are two ways to connect one.

- **Servers that take a token**: enter a name, the server's `https` URL and a token, then press **Add**. We have tested GitHub's server, `https://api.githubcopilot.com/mcp/`
- **Servers you sign in to**: press **Connect Notion** to go to Notion's page. After you allow access you come back to `/action`. For other services, enter a name and the URL, leave the token empty and press **Connect**. We have tested this only with a fake service on our own machine, not yet with the real Notion
- **Services where you paste a client ID and secret**: services such as Google Workspace do not let action register itself. You create an OAuth client on the service, paste its ID and secret, and then sign in. Press **Connect Gmail** to see the steps for creating the client on Google and the redirect URI to add to it. For each further account, press **Connect another Gmail account** and enter a name that tells you which account it is, such as `gmail-work`. It can use the client you pasted before, so you do not paste the ID and secret again. To use one client for several accounts, create it on Google without Personal mode. The page shows the steps for both ways. This button uses the URL without tools that send mail, `/mcp/v1self`, and asks only for permission to read mail (`gmail.readonly`). If you enter another URL by hand, action asks for every permission the server lists. For other services, the same fields appear when you press **Connect** and the service turns out not to accept registration. action stores the secret encrypted, and you do not paste it again to reconnect. We have tested this only with a fake service on our own machine, not yet with the real Gmail

Both work like this:


- The token stays outside the container. Claude Code talks to the Worker, and the Worker adds the token and calls the server
- The Worker renews a sign-in when it is used. When a sign-in ends, the page shows **Reconnect**. **Delete** also asks the service to revoke the sign-in
- At first only the tools the server marks as read-only are allowed. Press **Choose tools** to change that. Claude Code also reads text written by other people, such as issues, so allow only the writing tools you need
- While an API run is active, conversations in the container running it can use only servers marked **Allow for API runs**. Runs have containers of their own, so your chats are normally not affected. By default none are marked
- **Recent tool calls** shows the server, tool, time and result size of the last 100 calls, not their arguments or results

Conversations that started before you added a server do not see it. Start a new one. Details, in Japanese: [docs/07-mcp-gateway.md](docs/07-mcp-gateway.md).

### Settings chat

Press **Open the settings chat** on `/action` to open a chat about the settings. Write something like "After how many minutes does it stop?" or "Which tools of the GitHub MCP server are allowed?", and Claude Code reads the current values and answers. Ask for something like "Make it stop after 20 idle minutes", and it proposes the change.

- It can read the limits, such as the time before a stop, the default model, the MCP servers with their allowed tools, and which kinds of keys and tokens are saved. It cannot read the values of keys and tokens
- You can ask it to change the limits, the default model, and which tools of a registered MCP server are allowed. The chat only proposes a change and changes nothing. Open the page from the link in the chat or from **Changes waiting for your approval** on `/action`, check the current and the new values, and press **Approve and change**. A proposal expires after 10 minutes
- From the chat, a limit can be raised to twice the value in the config file at most. To go higher, enter the value under **Container settings** on `/action`
- Keys and tokens, adding and removing MCP servers, and repository environment variables cannot be changed from the chat. Use the fields on `/action`
- Do not paste keys or tokens into the chat. The chat cannot store them, and a pasted value stays in the conversation history. Enter them in the fields on `/action`
- The settings chat runs in a container of its own. Only chats in that container can use the settings tools. Other chats and API runs cannot
- That container counts toward the container limit and the monthly hours too. It stops after the same idle time as your other chats
- That container gets no external MCP servers, no GitHub token and no repository environment variables. Ask for work in a repository in your usual chats

Details, in Japanese: [docs/11-settings-chat.md](docs/11-settings-chat.md).

### Fixing an issue through the API

Send an issue number to `POST /api/runs`, and Claude Code in the container fixes the issue and opens a pull request with `Closes #N` in its body. No browser is needed. You merge the pull request yourself. Details, in Japanese: [docs/04-runs-api.md](docs/04-runs-api.md).

Set it up once:

1. On the action page, under **API tokens**, create a token. List the repositories it may start runs in as `owner/repo`, `owner/*`, or `*`. Turn on **Accept text** only if you will send your own instructions (`text`) that are not in an issue. The value starts with `yon_` and is shown only once
2. In the Zero Trust dashboard, under Access > Service credentials, create a service token. Note its Client ID and Client Secret
3. Under Access > Applications, add a self-hosted application for your hostname with two paths: `api/runs` and `api/runs/*`. Give it one policy with the action **Service Auth** that includes only that service token. Leave the application for the whole hostname as it is
4. Copy the new application's AUD into `action.config.json` as `access.runsAud`, then run `bun run setup` again

The service token reaches only `/api/runs`. The Worker refuses it everywhere else, including the page and T3 Code.

Whoever holds an API token together with the service token can run Claude Code in the allowed repositories with the GitHub token and the Claude key you stored. The container's guard can be bypassed, so treat a leak of the pair like a leak of your GitHub token. The allowed list limits only which repositories a run can start in. A run's container can write only to the run's repository. Requests for a repository outside the list, and `text` from a token without **Accept text**, get 403. You can change both later with **Scope** on the page.

```sh
curl -X POST https://<your host>/api/runs \
  -H "CF-Access-Client-Id: $CLIENT_ID" -H "CF-Access-Client-Secret: $CLIENT_SECRET" \
  -H "Authorization: Bearer $ACTION_TOKEN" \
  -H "Idempotency-Key: owner-repo-12" \
  -H "content-type: application/json" \
  -d '{"repo":"owner/repo","issue":12}'
# 202 {"run":{"id":"r_…","state":"queued","branch":"action/issue-12-…",…}}

curl https://<your host>/api/runs/r_… -H …   # state, threadUrl, prUrl, error
curl -X POST https://<your host>/api/runs/r_…/cancel -H …
curl "https://<your host>/api/runs?state=failed&source=ci" -H …
```

The body is `{"repo","issue"}` or `{"url":"https://github.com/owner/repo/issues/12"}`. Optional: `source`, any short label you can filter by, and `model`. Without `model`, the run uses the default model chosen under "Default model" on `/action`, or Claude Opus 5.5 (`claude-opus-5-5`) if none is chosen. The same default applies to new conversations you start in T3 Code, unless you chose a default model in T3 Code's own settings. Changing it does not stop the container and applies from the next conversation. Sending the same `Idempotency-Key` again returns the same run. A second request for an issue that already has a running run gets 409.

Errors look like `{"error":"…","code":"run_exists"}`. Branch on `code`, which does not change. `error` is for people, and is in Japanese when `Accept-Language` asks for Japanese first. A failed run has the same `code` in its `error`, next to `kind` and `message`. If the run stopped because Claude kept asking (`needs-input`), `error.questions` holds what it asked. Send the answer with `POST /api/runs/:id/messages`.

It starts a stopped container. A container started only by the API stops 3 minutes after its runs end. Each run gets 30 minutes and at most 3 turns: the request, one answer if Claude asks a question, and one reminder if no pull request appears. When a run fails, action writes the kind of failure on the issue once, unless someone stopped or cancelled it. Two runs go at once. More wait in a queue of up to 20.

To run a command without Claude, send `{"repo":"owner/repo","task":"report"}` instead. The repository lists its commands in `.action/tasks.json` on its default branch, and only people who can push there decide them. action reads the file at the head commit when it accepts the request and runs that commit's command once in a container. The run ends as `done` when the command exits with 0, and as `failed` with `error.kind` `exit` otherwise. It opens no conversation and no pull request, and writes nothing on issues. `GET /api/runs/:id` returns the last 16 KiB of the output, with the values of the repository environment variables passed to the command replaced by `[redacted]`. Details, in Japanese: "決まった命令の run" in [docs/04-runs-api.md](docs/04-runs-api.md).

Each run's session gets a container of its own. One container is always kept free for the page, so the number of run containers is at most one less than `limits.containers`: one with the default of 2. Follow-ups to a session that an earlier version started in the page's container still run there. When none is free, the run waits. You can open a session in its own container from the history on `/action`. If the container is stopped, opening the session starts it. If that would go over the container limit, it does not start and the page says why. A container you opened stops after a while without use, the same as your chats. You can also send follow-ups through the API. Claude Code settings, skills, and plugins you add in your chats are copied to these containers. Conversation history, logins, and the `env` field of `settings.json` are not ([docs/03-credentials.md](docs/03-credentials.md)). You pay for each container while it runs. The monthly limit (`limits.monthlyHours`) covers the total of all containers.

| Setting | Default | Meaning |
| --- | --- | --- |
| `access.runsAud` | none | AUD of the `/api/runs` Access application. Without it only people who can sign in reach `/api/runs` |
| `access.mcpAud` | none | AUD of the `/api/mcp` Access application. Without it `/api/mcp` refuses everyone |
| `limits.parallelRuns` | `2` | Runs at the same time, 1 to 4 |
| `limits.runMinutes` | `30` | Longest single run |

If Claude hits a usage limit (429, overloaded, "hit your limit"), action does not retry. It records the reset time on the run and refuses new runs until then, for at most 6 hours, or for 1 hour if it cannot read the time. Saving or deleting the Claude credentials on the page lifts this at once. Those 429 responses carry `Retry-After`, the number of seconds until action accepts runs again. Authentication and permission errors stop at once. Other errors are retried up to 3 times, after 1, 2 and 4 minutes.

Issue text and comments come from anyone who can write on the issue. Only text written by the owner, organization members and collaborators (OWNER, MEMBER, COLLABORATOR) goes to Claude; for an issue opened by anyone else, Claude gets the title only. That text is still marked as untrusted input. Claude Code is also blocked from pushing to the default branch, force pushing, deleting branches, merging pull requests and printing tokens. Those checks read the commands Claude runs and can be bypassed, so turn on branch protection or rulesets on GitHub as well.

#### Starting a run from a label

This GitHub Actions workflow sends the issue when you add the label `action`.

```yaml
on:
  issues:
    types: [labeled]
jobs:
  run:
    if: github.event.label.name == 'action'
    runs-on: ubuntu-latest
    steps:
      - run: |
          curl -sf -X POST "https://${{ vars.ACTION_HOST }}/api/runs" \
            -H "CF-Access-Client-Id: ${{ secrets.ACTION_CLIENT_ID }}" \
            -H "CF-Access-Client-Secret: ${{ secrets.ACTION_CLIENT_SECRET }}" \
            -H "Authorization: Bearer ${{ secrets.ACTION_TOKEN }}" \
            -H "Idempotency-Key: ${{ github.repository }}-${{ github.event.issue.number }}-${{ github.run_id }}" \
            -H "content-type: application/json" \
            -d '{"repo":"${{ github.repository }}","issue":${{ github.event.issue.number }},"source":"label"}'
```

A service of your own, such as an observation bot that files issues, can call it the same way with `"source":"observation"` and later list its runs with `?source=observation`.

### Following up on a pull request

Ask the session that opened a pull request for more changes. Each request becomes a new run.

```sh
curl -X POST https://<your host>/api/runs -H … -d '{"repo":"owner/repo","pr":34,"text":"Add tests"}'
curl -X POST https://<your host>/api/runs -H … -d '{"repo":"owner/repo","pr":34}'   # fix review comments and failed checks
curl -X POST https://<your host>/api/runs/r_…/messages -H … -d '{"text":"Update the README too"}'
```

- Without `text`, action reads unresolved review threads, reviews and comments after the last commit, and failed checks, and passes them to Claude as untrusted input. Only reviews and comments from the owner, organization members and collaborators are included, and checks are skipped for pull requests from forks
- If no session opened that pull request, you get 404. Add `"new": true` to start a new session from the pull request's branch
- For a merged or closed pull request, Claude is told to branch from the latest default branch and open a new pull request
- Requests for a session that is busy wait their turn

Details, in Japanese: [docs/05-history.md](docs/05-history.md).

### Using it from Claude over MCP

The same runs are available as a remote MCP server at `https://<your host>/api/mcp`, with the tools `create_run`, `list_runs`, `get_run` and `cancel_run`. You can ask for a run from claude.ai, the Claude mobile app or Claude Code. Cloudflare Access is the OAuth server, so only the people in your Access policy can connect. We have connected Claude Code with headers, but have not yet tried claude.ai or the mobile app. Three more tools only read: `list_sessions` and `get_session` show past sessions (title, repo, branch, state, pull request, linked run, but no conversation text), and `get_status` shows whether the container is running, when it stops next, this month's container time, queued runs and Claude's usage limit. Details, in Japanese: [docs/06-mcp.md](docs/06-mcp.md).

Set it up once:

1. In the Zero Trust dashboard, under Access > Applications, add a self-hosted application for your hostname with the path `api/mcp`. Give it a policy with the action **Allow** that includes only your email address. Leave the other applications as they are
2. In its advanced settings, turn on **Managed OAuth**. Turn on **Allow localhost clients** and **Allow loopback clients** for Claude Code, and add `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback` to the allowed redirect URIs
3. Copy the application's AUD into `action.config.json` as `access.mcpAud`, then run `bun run setup` again. Until then `/api/mcp` refuses everyone

**claude.ai and the mobile app**: on claude.ai, open Settings > Connectors, add a custom connector with the URL `https://<your host>/api/mcp`, then connect and sign in. Leave the OAuth client ID and secret empty.

**Claude Code, signing in with a browser**:

```sh
claude mcp add --transport http action https://<your host>/api/mcp
# then run /mcp inside Claude Code and sign in
```

**Claude Code, with headers and no browser**: add a second policy to the application with the Access action **Service Auth** that includes a service token, and create an API token on the action page.

```sh
claude mcp add --transport http action https://<your host>/api/mcp \
  --header "CF-Access-Client-Id: $CLIENT_ID" --header "CF-Access-Client-Secret: $CLIENT_SECRET" \
  --header "Authorization: Bearer $ACTION_TOKEN"
```

Claude Code saves these values in its settings file. The API token alone is not enough, because Access stops the request first.

## Settings

`bun run setup` writes `action.config.json`. Edit it and run `bun run setup` again to apply. It holds no secrets, and Git ignores it.

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | `action` | Worker name. Do not change it after installing |
| `accountId` | set by setup | Cloudflare account |
| `domain` | none | Your own hostname |
| `workersSubdomain` | set by setup | The part before `.workers.dev` |
| `access.teamDomain`, `access.aud` | set by setup | Your Access team and application. Without them the Worker refuses every request |
| `limits.monthlyHours` | `40` | Container hours per month (UTC). It will not start past this, and stops when it gets there |
| `limits.sessionHours` | `6` | Longest single run |
| `limits.idleMinutes` | `15` | Minutes without a running turn before it stops |
| `limits.containers` | `2` | How many containers may run at once. The minimum is 2: one is for the page, and API runs and sessions started from a chat without a project get containers of their own. `bun run setup` refuses 1, so remove the line or set 2 or more. Not changeable from the page |
| `instanceType` | `standard-1` | [Container size](https://developers.cloudflare.com/containers/pricing/) |
| `disabled` | `false` | `true` refuses to start and stops a running container |
| `names.bucket`, `names.container`, `names.sandboxClass` | from `name` | Only to match resources that already have other names. Do not change them after installing. `bun run setup` writes `names.sandboxClass` when it is missing, so the class keeps its name when a later version changes the default |

Who may sign in is not in this file. Change it in the Zero Trust dashboard, under Access, in the application with your installation's name.

### Changing limits on the page

Open "Container settings" on `/action` to change the limits without deploying again. Only someone signed in to the page can change them. API tokens and the `/api/runs` Access application cannot.

| Setting | From the file | Range on the page |
| --- | --- | --- |
| Container hours per month | `limits.monthlyHours` | 1 to 744 (31 days of 24 hours) |
| Longest single session (hours) | `limits.sessionHours` | 0.5 to 24 |
| Minutes without a turn before it stops | `limits.idleMinutes` | 1 to 240 |
| Minutes before a container started only by the API stops | none, `3` | 1 to 60 |
| API runs at the same time | `limits.parallelRuns` | 1 to 4 |
| Longest single API run (minutes) | `limits.runMinutes` | 5 to 360 |

- A value saved on the page wins over the file. "Reset to the config file" removes the page values. A value equal to the file's is not kept, so later changes to the file still apply
- Values outside the range are refused with the reason. They are not adjusted
- Saved values apply within a minute and do not restart a running container. If a running container is already past a lowered limit, it stops at the next check. Running API runs keep going. Fewer runs at the same time makes the next ones wait, and a shorter run limit times out runs already past it. Hours used this month are kept
- The page shows the most a full month at the chosen hours, and one session, can cost
- `disabled` and `instanceType` stay in the file. The size cannot be chosen when starting, because Void fixes it when it builds the app. The page shows the current size and its cost per hour

## Cost

Estimated from Cloudflare's list prices for [containers](https://developers.cloudflare.com/containers/pricing/) and [Workers](https://developers.cloudflare.com/workers/platform/pricing/), as of December 2026. These are not from an actual bill.

Assumptions: `standard-1` (1/2 vCPU, 4 GiB, 8 GB), the CPU fully busy the whole time, and nothing else in the account using the included amounts.

| Container hours in a month | On top of the $5 Workers Paid plan |
| --- | --- |
| 10 | $0.14 |
| 20 | $0.77 |
| 40 (the default limit) | $2.24 |

- A running hour is at most $0.074: memory $0.036, CPU up to $0.036, disk $0.002. CPU is billed only for what is used, so real use costs less. A stopped container costs nothing
- Workers Paid includes 25 GiB-hours of memory, 375 vCPU-minutes and 200 GB-hours of disk each month. If other apps in your account use them up, expect up to $0.074 for every hour
- Backups keep the three newest copies. Ours were about 10 MB each. R2 includes 10 GB a month
- Worker requests and Durable Object time stay within the included amounts for one person. Over 11 days in December 2026, our installation used about 16,000 Worker requests, 46,000 Durable Object requests and at least 21,500 GB-s of Durable Object time. A month includes 10 million, 1 million and 400,000 GB-s. We counted these from Cloudflare's invocation records. They are not billed amounts
- The Durable Objects stay in memory, and keep counting time, while a container runs and for about 15 minutes after it stops. Void's `sandbox.run()` does not dispose the result of a command
- Claude usage is billed separately by Anthropic

The limits apply to this app only. Cloudflare has no hard spending cap, so also set a budget alert in the dashboard.

## Security

- **The default is closed.** If the Access values are missing, or a login token is absent, expired, forged or for another application, the Worker refuses the request and passes nothing on. `bun run check` confirms from outside that signed-out requests are refused
- **Access sits on the hostname, not on the Worker.** Cloudflare's Worker-level Access does not support WebSockets, which T3 Code needs. If you add another route or domain by hand, the Worker still refuses it, but put Access there too
- **Claude Code can run any command in the container** and can reach the whole internet. It cannot read the Claude key or the GitHub token you saved on the page, but it can use them: to call Claude, and to do on GitHub what the token allows. Give it keys with a spending limit and tokens for only the repositories it needs
- **The AI tools in the container can read what is inside it**, including the repository environment variables and any sign-in you do there yourself. The Codex and Antigravity CLI (agy) sign-ins are also kept in files inside the container. action blocks Claude Code from reading those files, but the check only looks at the command, so Claude Code can still get to them, even in an API run that reads an untrusted issue. Codex and agy can read them with any command
- **Codex and agy chats have fewer guards than Claude Code.** Like Claude Code, both can run any command. The guards they get are the git hooks and the `gh`, `git` and `t3` wrappers. These block pushes to the default branch, force pushes, branch deletion, pushes that skip the hooks (such as `git push --no-verify`), merging a pull request or showing the token with `gh`, and creating a T3 Code session or pairing token (with `t3 auth session issue` or `t3 pair`) or starting the server with `t3` (such a token drives the T3 Code server the same way the page does). The `t3` wrapper passes only the commands the AI needs for its work, such as `t3 thread` and `t3 project`, and read-only commands. In Codex chats, action also blocks merging a pull request with T3 Code's own tool. The check before each tool use, the external MCP servers, loading the repository environment variables, and choosing a repository from a chat are for Claude Code only. On Cloudflare, we have tested this in chats with T3 Code's Full access permission, and with commands approved in Codex chats set to Supervised. We have tested Codex with Auto and Auto-accept edits in local Docker only. We have not tested agy with anything other than Full access
- **The hooks and the wrappers can be bypassed.** Calling the real `git`, `gh` or `t3` binary directly, or running `git` in a shell that git itself starts (such as `git rebase --exec`), skips the wrappers. `t3 auth session issue` signs its token with a local key under `~/.t3/userdata/secrets/` that every process in the container can read, so an AI can also forge a token without the CLI. With agy, action does not stop merging a pull request with T3 Code's own tool. Use branch protection or rulesets on GitHub for the repositories you work on; note these do not limit what a T3 Code session token can do inside the server (starting threads, terminals), which is off GitHub
- Codex and agy are only for chats in the T3 Code page. Runs started from the API, a label or MCP use Claude Code
- Saved credentials and repository environment variables are encrypted with your master key before they are stored. Backups are encrypted with a key of their own. Anyone who can deploy Workers in your Cloudflare account can still get at them
- Treat `~/.config/action/` as secret. It holds the master key and the deploy token
- Anyone who can read the email inbox you allowed can sign in

You are responsible for following the terms of Cloudflare, Anthropic and T3 Code.

To report a security problem, see [SECURITY.md](SECURITY.md).

## Update

Press **Save and stop** first, then:

```sh
git pull
bun install
bun run setup
```

A container that is already running keeps its old image until it stops. The Durable Object can keep running the old code for about five minutes. The T3 Code page changes as soon as the new Worker is live. If you update without stopping and the T3 Code version changed, the page and the container run different versions of T3 Code.

When the T3 Code version changed, the first build downloads the T3 Code release (about 200 MB). It is kept in `~/.cache/action/t3/` and used again next time.

To roll back to an earlier version, also press **Save and stop** first and wait until it has stopped. [docs/10](docs/10-containers.md) explains why (in Japanese).

To update from another computer, copy `~/.config/action/<name>/` there, then run `bun run setup --name <name>`. Your settings are kept in that folder too.

### Updating from Yonabe

This project used to be called Yonabe. It is now action, written in lowercase.

These old names still work. A later version will stop reading them, so move to the new names when you update. Issue #113 will say when.

| Old name | New name | What to do |
| --- | --- | --- |
| `.yonabe/tasks.json` in the repositories you run tasks in | `.action/tasks.json` | Move the file on the default branch. When both exist, only the new one is read |
| The page at `/yonabe` | `/action` | Update your bookmarks. The old path sends you to the new one |
| The OAuth redirect URL `/yonabe/oauth/callback` | `/action/oauth/callback` | For an MCP service where you pasted a client ID yourself, add the new redirect URL to the allowed list on the service's side. Until then you cannot reconnect that service. Connections you already have keep working |
| `yonabe.config.json` | `action.config.json` | Rename the file. When both exist, only the new one is read |
| `~/.config/yonabe/<name>/` | `~/.config/action/<name>/` | Move the whole folder. Until you do, the old folder is used |
| Names starting with `YONABE_` cannot be used for repository environment variables | Names starting with `ACTION_` cannot be used either | Rename any variable that starts with `ACTION_`, on the page and in the `env` list of `tasks.json` |
| Branches named `yonabe/...` | `action/...` | New runs push to `action/...`. Update anything of yours that matches the old prefix, such as branch rules and workflow filters |
| `yonabe-env` and `yonabe-project` in the container | `action-env` and `action-project` | Update notes in your repositories that tell Claude Code to run the old commands |
| `~/.cache/yonabe/t3/` | `~/.cache/action/t3/` | Delete the old folder. The next build downloads the T3 Code release again |

The Worker, the bucket, the container and the Durable Object class of your installation keep the names they have. When your config has no `names.sandboxClass`, `bun run setup` writes `YonabeSandbox` there, the class name your installation was made with. If you deploy in another way, add `"names": { "sandboxClass": "YonabeSandbox" }` to your config yourself before you update. The default for `--name` is now `action`. In a folder that does not have your config file, pass `--name` with the name of your installation, which is `yonabe` if you never chose one. Without it, setup plans a new installation named `action`.

## Remove

Push any work you want to keep to a Git remote first. The workspace cannot be recovered afterwards.

```sh
bun run teardown
```

It lists everything setup created and asks you to type the name. It deletes only those items, by ID: the Worker with its address and Durable Objects, the container application and its images, the R2 bucket, the Access application, the service token, and the local files. `bun run teardown --plan` only prints the list.

The Access applications for `/api/runs` and `/api/mcp`, and the service tokens you added for them, were made by hand, so teardown does not know about them and leaves them. Delete them in the Zero Trust dashboard, under Access > Applications and Access > Service credentials.

It leaves the Workers Paid plan, the Zero Trust team and the One-time PIN login method, because other apps in your account may use them. Cancel Workers Paid yourself if you no longer need it.

## Limits

- One container for the page and one workspace per installation
- Only `~/work`, T3 Code's data and worktrees, `~/.claude`, `~/.codex` (without the Codex binaries, temporary files, logs, and the plugins Codex downloads again from your ChatGPT account at each start) and `~/.gitconfig` are saved. Tools you install elsewhere are gone after a stop
- Chats and terminals in the container cannot do anything that needs root. `apt-get install` does not work, and neither does updating Claude Code with **Update** in T3 Code's settings. `npm install -g` works
- The Codex sign-in is refreshed as you use it. It can stop working, for example after a restore from an older backup. Then sign in again ([docs/09](docs/09-codex-agy.md), in Japanese)
- The workspace is saved when a turn ends, every 10 minutes during a long turn, and at stop. If the container crashes, work since the last save is lost
- Each save packs the whole workspace, so large repositories make starting and stopping slower. We have not measured how large is practical
- Old conversations are kept, so the backup grows with history and starts get slower. With 300 synthetic 1 MB conversations (a 44 MB backup), the page took a median of 17 seconds to open instead of 6 ([docs/05-history.md](docs/05-history.md))
- It depends on internal details of the pinned T3 Code version. Do not change the version in `container/Dockerfile` without testing
- If Claude Code prints a secret in a conversation, such as a repository environment variable, it stays in that conversation, its encrypted backup and the encrypted copy of the conversation in R2
- After a stop, an open T3 Code tab keeps saying it is reconnecting. Reload it
- Not tested: an account that has never used Zero Trust or workers.dev, choosing between several Cloudflare accounts, the first browser sign-in to Cloudflare during setup, using `--domain` on the very first install, going back from a domain to workers.dev with the dashboard steps above, installing from Windows or Linux, and phones. With credentials added by the Worker, as they are now, we have also not tested long turns, T3 Code's pull request button, or Git LFS

## Development

```sh
bun install
bunx void prepare
bun test
printf 'AGENT_CLOUD_SECRET=%s\nDEV_NO_AUTH=1\n' "$(openssl rand -base64 32)" > .env
bun run dev    # needs Docker. Does not touch Cloudflare
```

`DEV_NO_AUTH` works only on localhost, and `.env` is never deployed. Some internal names still say `agent-cloud`, the project's first name. Saved data depends on them.

Before you open a pull request, read [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). T3 Code and Claude Code have their own licenses and terms.
