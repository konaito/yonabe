// 画面とエラーの文（英語と日本語）の置き場。文を足すときはここに [英語, 日本語] の組で足す。片方が欠けると型で落ちる。
//
//   - 既定は英語。Accept-Language で一番に望まれている言語が日本語のときだけ日本語を出す。切り替えの設定は無い
//   - ERRORS のキーは、API の応答の code になる。呼ぶ側が読むので、決めたら変えない（test/messages.test.ts が一覧を見る）
//   - Durable Object は言語を知らないまま文を作って保存するので、文でなく Msg（code と args）を渡す。文にするのは routes と画面だけ。
//     保存した古い記録と、入れ替わる前の Durable Object は文字列を返すので、Text は文字列も受けてそのまま出す
//   - コンテナの中の文、issue に書くコメント、Claude への依頼、ログは英語だけ
import { redact } from "./redact";

export type Lang = "en" | "ja";
type Pair = readonly [en: string, ja: string];

const ERRORS = {
  // 要求の形
  no_route: ["No such path or method", "その道か method はありません"],
  relay_code_refused: ["action does not let this page load the container's answer as a script, worker or style", "action: コンテナの答えを、この画面の script、worker、style として読ませません"],
  invalid_body: ["The body must be a JSON object", "本文は JSON のオブジェクトにしてください"],
  unknown_field: ["Unknown field: {name}", "知らない項目です: {name}"],
  url_invalid: [
    "url must look like https://github.com/owner/repo/issues/12 or …/pull/34, and cannot be combined with repo, issue or pr",
    "url は https://github.com/owner/repo/issues/12 か …/pull/34 の形で、repo、issue、pr と一緒には書かないでください",
  ],
  repo_required: ["repo is required, as owner/repo. This API token has no default repository", "repo を owner/repo の形で書いてください（この API トークンには既定の repo がありません）"],
  repo_invalid: ["repo must be owner/repo", "repo は owner/repo の形で書いてください"],
  issue_or_pr: ["Use either issue or pr, not both", "issue と pr はどちらか1つにしてください"],
  issue_invalid: ["issue must be an integer of 1 or more", "issue は1以上の整数で書いてください"],
  pr_invalid: ["pr must be an integer of 1 or more", "pr は1以上の整数で書いてください"],
  source_invalid: ["source must be up to 64 letters, digits or ._:/- characters", "source は64文字までの英数字と ._:/- にしてください"],
  limit_out_of_range: ["{name} must be a number from {min} to {max}", "{name} は {min} から {max} までの数にしてください"],
  limit_out_of_range_integer: ["{name} must be a whole number from {min} to {max}", "{name} は {min} から {max} までの整数にしてください"],
  model_invalid: ["model must be a model name such as claude-haiku-5-5", "model は claude-haiku-5-5 のようなモデルの名前にしてください"],
  text_invalid: ["text must be a string of 1 to 20000 characters", "text は1文字以上20000文字までの文字列にしてください"],
  new_invalid: ["new must be true or false", "new は true か false にしてください"],
  pr_only_fields: ["text and new can only be used with pr", "text と new は、pr を指定したときだけ使えます"],
  idempotency_key_invalid: ["Idempotency-Key must be up to 200 printable ASCII characters", "Idempotency-Key は200文字までの表示できる ASCII にしてください"],
  state_invalid: ["state must be one of {states}", "state は {states} のどれかです"],
  thread_id_invalid: ["threadId is not valid", "threadId の形が違います"],
  id_invalid: ["id is not valid", "id がおかしいです"],

  // API トークン
  api_token_missing: ["API token required. Send Authorization: Bearer yon_…", "API トークンがありません。Authorization: Bearer yon_… を付けてください"],
  api_token_malformed: ["The API token is not in the right format", "API トークンの形が違います"],
  api_token_rejected: ["This API token does not work. It was deleted, or belongs to another action", "この API トークンは使えません。消されたか、別の action のものです"],
  api_token_name_invalid: ["Enter a name of up to 40 characters", "名前は40文字までで入れてください"],
  api_token_repo_invalid: ["Enter the default repository as owner/repo", "既定の repo は owner/repo の形で入れてください"],
  api_token_limit: ["You can have up to 20 API tokens. Delete one you do not use", "API トークンは20本までです。使わないものを消してください"],
  api_token_not_found: ["That API token does not exist", "その API トークンはありません"],
  api_token_allow_invalid: ["List the allowed repositories as owner/repo, owner/* or *", "許す repo は owner/repo、owner/*、* を並べて書いてください"],
  api_token_allow_empty: ["List at least one allowed repository, such as owner/repo or owner/*", "許す repo を1つ以上書いてください（例: owner/repo、owner/*）"],
  api_token_allow_too_many: ["You can list up to {max} allowed repositories", "許す repo は{max}個までにしてください"],
  api_token_allow_entry: ["The allowed repository \"{entry}\" must be owner/repo, owner/* or *", "許す repo の「{entry}」は owner/repo、owner/*、* のどれかの形にしてください"],
  api_token_text_flag_invalid: ["text must be true or false", "text は true か false にしてください"],
  api_token_default_outside: ["Add the default repository ({repo}) to the allowed repositories", "既定の repo（{repo}）を許す repo に入れてください"],
  api_token_out_of_scope: [
    "{repo} is not among this API token's allowed repositories. Add it to the token under API tokens on the action page",
    "{repo} はこの API トークンの範囲の外です。action の画面の「API トークン」で、このトークンの許す repo に足してください",
  ],
  api_token_no_text: [
    "This API token does not accept text. To send text, turn on Accept text for the token under API tokens on the action page",
    "この API トークンは持ち主の文（text）を受けません。送るなら、action の画面の「API トークン」で、このトークンの「文を受ける」を選んでください",
  ],

  // Claude の認証
  claude_auth_invalid: [
    "Enter an API key from the Claude Console (sk-ant-api… or sk-ant-usr…) or a token from claude setup-token (sk-ant-oat…)",
    "使えるのは、Claude Console の API キー（sk-ant-api… か sk-ant-usr…）と、claude setup-token のトークン（sk-ant-oat…）です",
  ],
  claude_unreachable: ["Could not reach Anthropic to check the API key. Nothing was saved", "Anthropic に届かず、API キーを確かめられませんでした。保存していません"],
  claude_key_rejected: ["Anthropic rejected this API key. Nothing was saved", "この API キーは Anthropic に受け付けられませんでした。保存していません"],
  claude_key_unchecked: ["Could not check the API key (Anthropic returned {status}). Nothing was saved", "API キーを確かめられませんでした（Anthropic の応答 {status}）。保存していません"],

  // GitHub
  github_token_invalid: [
    "Enter a GitHub fine-grained token (github_pat_…), a classic token (ghp_…) or a gh token (gho_…)",
    "使えるのは、GitHub の fine-grained token（github_pat_…）、classic token（ghp_…）、gh のトークン（gho_…）です",
  ],
  github_owner_invalid: ["The owner must be a GitHub user or organization name", "owner は、GitHub の個人か organization の名前にしてください"],
  github_owner_not_found: ["GitHub has no owner named {owner}", "GitHub に「{owner}」という owner がありません"],
  github_token_not_saved: ["{reason}. Nothing was saved", "{reason}。保存していません"],
  github_token_not_found: ["That token does not exist", "そのトークンはありません"],
  github_token_missing: [
    "No GitHub token for {owner}. Add one on the action page with {owner} as the owner",
    "「{owner}」に使う GitHub のトークンがありません。action の画面で owner を「{owner}」にして足してください",
  ],
  github_unreachable: ["Could not reach GitHub", "GitHub に届きませんでした"],
  github_unauthorized: ["GitHub rejected this token. It has expired or was revoked", "このトークンは GitHub に受け付けられませんでした。期限が切れているか、取り消されています"],
  github_forbidden: [
    "GitHub refused this token (403). The organization may not allow this kind of token, SAML approval may be needed, or a permission is missing",
    "GitHub がこのトークンを断りました（403）。organization がこの種類のトークンを禁じているか、SAML の承認か、権限が足りません",
  ],
  github_not_found: ["Not found. The name is wrong, or the token has no access", "見つかりません。名前が違うか、トークンに権限がありません"],
  github_status: ["GitHub returned {status}", "GitHub の応答が {status} でした"],
  github_scope_missing: ["This token does not have the repo scope", "このトークンには repo のスコープがありません"],
  github_user_unreadable: ["Could not read the GitHub user", "GitHub の利用者を読めませんでした"],
  github_owner_unreadable: ["Could not read the GitHub owner", "GitHub の owner を読めませんでした"],
  github_repo_unreadable: ["Could not read the GitHub repository", "GitHub の repo を読めませんでした"],
  github_reviews_unreadable: ["Could not read the reviews of pull request #{pr}", "PR #{pr} のレビューを読めませんでした"],
  github_reviews_failed: ["Could not read the reviews of pull request #{pr}: {reason}", "PR #{pr} のレビューを読めませんでした: {reason}"],
  about_repo: ["{repo}: {reason}", "{repo}: {reason}"],

  // 外部の MCP のサーバ
  mcp_server_name_invalid: [
    "name must be 1 to 32 lowercase letters, digits or hyphens, and not a name Claude Code or T3 Code already uses, such as t3-code",
    "名前は32文字までの英小文字、数字、ハイフンにしてください。t3-code など、Claude Code と T3 Code が使う名前は使えません",
  ],
  mcp_server_url_invalid: ["url must be a public https URL without a user name or password in it", "URL は、利用者名とパスワードを含まない、公開された https の URL にしてください"],
  mcp_server_token_invalid: ["token must be 8 to 4096 characters without spaces or quotes", "トークンは8文字から4096文字で、空白と引用符を含まない値にしてください"],
  mcp_server_limit: ["You can register up to {max} MCP servers", "登録できる MCP のサーバは {max} 個までです"],
  mcp_server_not_found: ["That MCP server is not registered", "その MCP のサーバは登録されていません"],
  mcp_server_unreachable: ["Could not read the tools from that URL. Nothing was saved", "その URL から道具の一覧を読めませんでした。保存していません"],
  mcp_server_token_refused: ["The MCP server refused this token ({status}). Nothing was saved", "MCP のサーバがこのトークンを断りました（{status}）。保存していません"],
  mcp_server_status: ["The MCP server returned {status}. Check the URL and the token. Nothing was saved", "MCP のサーバの応答が {status} でした。URL とトークンを確かめてください。保存していません"],
  mcp_server_no_tools: ["The MCP server has no tools. Nothing was saved", "その MCP のサーバには道具がありません。保存していません"],
  mcp_server_too_many_tools: ["The MCP server has more than {max} tools. Nothing was saved", "その MCP のサーバの道具が {max} 個を超えています。保存していません"],
  mcp_server_tools_invalid: ["tools must be a list of tool names this server has", "tools は、そのサーバにある道具の名前の一覧にしてください"],
  mcp_server_runs_invalid: ["runs must be true or false", "runs は true か false にしてください"],

  // 外部の MCP のサーバへのログイン（OAuth）
  mcp_oauth_unsupported: [
    "This server does not offer a sign-in that action can use. If the service gives you a token, enter it and add the server again",
    "このサーバには、action が使える形のログインがありません。サービスでトークンを作れるなら、トークンを入れて足してください",
  ],
  mcp_oauth_no_registration: [
    "This service does not accept new apps automatically. Create an OAuth client on the service, and paste its client ID and secret",
    "このサービスは、アプリの自動の登録を受け付けていません。サービスの側で OAuth のクライアントを作り、その ID と secret を貼ってください",
  ],
  mcp_oauth_client_invalid: ["Paste both the client ID and the client secret, without spaces or quotes", "クライアントの ID と secret を、両方とも、空白と引用符を含めずに貼ってください"],
  mcp_oauth_client_refused: [
    "The service refused the client ID or the client secret. Check them, or create a new client and paste it. Nothing was saved",
    "サービスが、クライアントの ID か secret を断りました。値を確かめるか、クライアントを作り直して貼ってください。保存していません",
  ],
  mcp_oauth_client_user_mismatch: [
    "This client works only for the Google account that created it, because it was made in Personal mode. Choose that account, or go back to the action page, choose Paste another client, and paste a client made for several accounts. Nothing was saved",
    "このクライアントは Personal mode で作ったものなので、作った Google のアカウントでしか使えません。そのアカウントを選ぶか、action の画面に戻って「別のクライアントを貼る」を選び、複数のアカウント用に作ったクライアントを貼ってください。保存していません",
  ],
  mcp_oauth_registration_refused: ["The service refused to register action ({status}). Nothing was saved", "サービスが action の登録を断りました（{status}）。保存していません"],
  mcp_oauth_url_refused: [
    "The sign-in settings of this server point to an address that is not a public https URL, so action stopped. Nothing was saved",
    "このサーバのログインの設定に、公開された https の URL でない宛先が書かれていたので、止めました。保存していません",
  ],
  mcp_oauth_unreachable: ["Could not reach the server or its sign-in service. Nothing was saved. Try again in a minute", "サーバか、そのログインのサービスに届きませんでした。保存していません。1分ほど待って、もう一度試してください"],
  mcp_oauth_unreadable: ["The sign-in service sent an answer that action could not read. Nothing was saved", "ログインのサービスの応答を読めませんでした。保存していません"],
  mcp_oauth_state_invalid: [
    "This sign-in expired, was already used, or started in another browser. Go back to the action page and connect again",
    "このログインは、時間が切れたか、もう使われたか、別のブラウザで始めたものです。action の画面に戻って、もう一度つないでください",
  ],
  mcp_oauth_issuer_mismatch: ["The answer came from a different sign-in service than the one you were sent to. Nothing was saved", "ログインの画面を開いたサービスとは、別のサービスから応答が届きました。保存していません"],
  mcp_oauth_denied: ["Access was not allowed on the service's page. Nothing was saved", "サービスの画面で許可されませんでした。保存していません"],
  mcp_oauth_refused: ["The service ended the sign-in with an error ({reason}). Nothing was saved", "サービスがログインをエラーで終えました（{reason}）。保存していません"],
  mcp_oauth_exchange_refused: ["The service did not give action a token ({reason}). Nothing was saved", "サービスがトークンを渡しませんでした（{reason}）。保存していません"],

  // 起動、停止、repo を開く
  disabled: ["Starting is turned off (disabled in action.config.json)", "起動は止めてあります（action.config.json の disabled）"],
  month_limit: ["This month's container hours have reached the limit ({hours} hours)", "今月のコンテナの時間が上限（{hours}時間）に届いています"],
  container_limit: ["The limit of {max} running containers is reached. Stop one and try again", "同時に動かせるコンテナの上限（{max}台）まで動いています。どれかを止めてからもう一度押してください"],
  container_id_invalid: ["The container id is not valid", "コンテナの id の形が違います"],
  environment_conflict: ["Container {other} already uses the same T3 Code environment id", "同じ T3 Code の environment id を、コンテナ {other} がすでに使っています"],
  not_running: ["Not running", "動いていません"],
  stopping: ["action is stopping. Try again once it has stopped", "止めているところです。止まってからもう一度押してください"],
  stopped: ["action is stopped", "action: 止まっています"],
  container_unreachable: ["action could not reach the container", "action: コンテナに届きませんでした"],
  repo_container_limit: [
    "Up to {max} containers can run at once, and {running} are running: {main} for conversations without a project, {runs} for API runs and {chats} for repository conversations. Wait until one stops after a while without use, press Save and stop on this page to stop them all, or raise limits.containers, then try again",
    "同時に動かせるコンテナは{max}台までで、いまはプロジェクトの無い会話の台{main}台と、API の run の台{runs}台と、repo の会話の台{chats}台の、合わせて{running}台が動いています。使われていない台がしばらくして止まるのを待つか、この画面の「保存して止める」で全部を止めるか、limits.containers を上げてから、もう一度押してください",
  ],
  change_arguments_invalid: ["The arguments are not valid for this tool. Pass only the documented fields", "この道具に渡した引数が正しくありません。決められた項目だけを渡してください"],
  change_empty: ["Nothing would change. The settings already have these values", "変わる項目がありません。設定はもうこの値です"],
  change_form_invalid: ["Open the page of this change again and press the button there", "この変更の画面を開き直して、そこのボタンを押してください"],
  change_model_invalid: ["Choose one of the models that get_settings lists, or null for the default", "get_settings が返すモデルのどれかを選んでください。null なら最初の値に戻します"],
  change_not_found: ["There is no such settings change", "その設定の変更の案がありません"],
  change_raise_too_high: [
    "The settings chat can raise {name} to {max} at most, twice the value in the config file. To go higher, enter it on the action page",
    "設定のチャットから上げられる {name} は {max} までです（設定ファイルの値の2倍）。それより上げるときは、action の画面で入れてください",
  ],
  change_stale: [
    "The settings changed after this was proposed, so nothing was changed. Ask the settings chat to propose it again",
    "案を出した後に設定が変わったので、何も変えていません。設定のチャットで、もう一度頼んでください",
  ],
  change_too_many: [
    "{max} changes are already waiting for approval. Approve or dismiss them on the action page first",
    "承認を待つ変更が、もう{max}件あります。先に action の画面で承認するか、やめてください",
  ],
  settings_chat_container_limit: [
    "Up to {max} containers can run at once, and {running} are running. Wait until one stops after a while without use, press Save and stop on this page to stop them all, or raise limits.containers, then try again",
    "同時に動かせるコンテナは{max}台までで、いまは{running}台が動いています。使われていない台がしばらくして止まるのを待つか、この画面の「保存して止める」で全部を止めるか、limits.containers を上げてから、もう一度押してください",
  ],
  repo_month_limit: [
    "This month's container hours have reached the limit ({hours} hours). Raise the container hours per month in the container settings on this page, or wait until next month",
    "今月のコンテナの時間が上限（{hours}時間）に届いています。この画面の「コンテナの設定」で1か月の時間を増やすか、来月まで待ってください",
  ],
  repo_busy: ["{repo} is being opened. Try again when it is done", "{repo} を開いているところです。終わってからもう一度押してください"],
  repo_open_interrupted: ["Interrupted twice", "2回途中で切れました"],
  repo_open_stopped: ["The container stopped before the repository was opened", "開く前にコンテナが止まりました"],
  boot_failed: ["Could not start: {reason}", "起動に失敗しました: {reason}"],
  boot_interrupted: ["Starting was interrupted twice", "起動が2回途中で切れました"],
  container_lost: ["The container stopped unexpectedly. The next start restores the last backup", "コンテナが途中で止まりました。最後に保存したところから戻せます"],
  save_failed: ["Could not save before stopping (attempt {tries}): {reason}", "止める前の保存に失敗しました（{tries}回目）: {reason}"],
  destroy_failed: ["Could not remove the container: {reason}", "コンテナを消せませんでした: {reason}"],
  backups_broken: ["No backup can be restored. All of them are damaged", "戻せる退避がありません。どれも壊れていました"],
  backup_other_container: ["Backup {object} belongs to another container", "退避 {object} は別のコンテナのものです"],
  backup_missing: ["Backup {object} is not in R2", "退避 {object} が R2 にありません"],
  backup_restore_failed: ["Could not restore any backup (tried {count}): {reason}", "退避を戻せませんでした（{count}つ）: {reason}"],
  backup_unreadable: ["Could not read the backup file", "退避のファイルが読めません"],
  backup_size_mismatch: ["The backup in R2 has the wrong size ({got} / {want})", "R2 に置いた大きさが違います（{got} / {want}）"],
  t3_token_rejected: ["T3 Code rejected the token it just issued", "発行した t3 のトークンが通りません"],
  t3_thread_id_missing: ["t3 thread start did not return a thread id", "t3 thread start がスレッドの id を返しませんでした"],
  t3_mcp_status: ["T3 Code's MCP server returned {status}", "t3 の MCP の応答が {status} でした"],
  t3_mcp_unauthorized: ["T3 Code's MCP server rejected the token", "t3 の MCP のトークンが通りませんでした"],
  t3_mcp_failed: ["T3 Code's MCP server failed ({tool})", "t3 の MCP の {tool} が失敗しました"],
  t3_mcp_error: ["T3 Code's MCP server failed ({tool}): {reason}", "t3 の MCP の {tool}: {reason}"],
  secret_invalid: ["AGENT_CLOUD_SECRET must be 32 bytes in base64", "AGENT_CLOUD_SECRET は base64 の32バイトにしてください"],
  ciphertext_short: ["The encrypted value is too short", "暗号文が短すぎます"],

  // run を受け付けるとき
  mcp_issue_only: ["MCP accepts issues only. To continue a pull request, use POST /api/runs", "MCP で受けるのは issue だけです。PR への続きは POST /api/runs で送ってください"],
  run_not_found: ["That run does not exist", "その run はありません"],
  issue_not_found: ["{repo}#{issue} was not found. The number is wrong, or the token has no access", "{repo} の #{issue} が見つかりません。番号が違うか、トークンに権限がありません"],
  pr_not_found: ["Pull request {repo}#{pr} was not found. The number is wrong, or the token has no access", "{repo} の PR #{pr} が見つかりません。番号が違うか、トークンに権限がありません"],
  repo_archived: ["{repo} is archived", "{repo} はアーカイブされています"],
  issue_is_pr: ['#{issue} is a pull request. To follow up on it, send "pr": {issue}', '#{issue} は PR の番号です。PR への続きは "pr": {issue} で送ってください'],
  issue_closed: ["#{issue} is closed", "#{issue} は閉じた issue です"],
  run_exists: ["{target} already has a run in progress ({run})", "{target} はもう動いています（{run}）"],
  run_target_issue: ["{repo}#{issue}", "{repo} の #{issue}"],
  run_target_task: ["Task {task} of {repo}", "{repo} の task {task}"],
  github_file_unreadable: ["Could not read {path} from GitHub", "GitHub から {path} を読めませんでした"],
  task_invalid: ["{repo}: {file} on {branch} cannot be used: {reason}", "{repo} の {branch} の {file} は使えません: {reason}"],
  task_not_found: ["{repo}: {file} has no task named {task}", "{repo} の {file} に {task} という task はありません"],
  task_exit: ["Exited with code {code}", "終了コード {code} で終わりました"],
  task_timeout: ["Stopped at the task's time limit ({minutes} minutes)", "task の時間の上限（{minutes}分）に届いたので止めました"],
  task_spawn_failed: ["Could not start the command: {reason}", "命令を始められませんでした: {reason}"],
  task_too_large: [
    "The command and the environment variables passed to it are larger than {kib} KiB, the most one command can take",
    "命令と、命令に渡す環境変数が、1つの命令に渡せる {kib}KiB を超えています",
  ],
  task_lost: ["The command's state was lost in the container", "コンテナの中で命令の状態が見つからなくなりました"],
  task_needs_env: [
    "Did not run because these repository environment variables are not set: {names}. Save them on the action page and start the task again",
    "repo の環境変数が足りないので走らせませんでした: {names}。action の画面で保存してから、もう一度頼んでください",
  ],
  container_stopping: ["The container is stopping. Send this again in about a minute", "コンテナを止めている途中です。1分ほど待って送り直してください"],
  claude_limit_hold: [
    "Claude hit a usage limit. New runs are refused until {until} ({reason})",
    "Claude の利用上限に当たっています。{until} まで新しい run を受けません（{reason}）",
  ],
  queue_full: ["The queue is full ({count} runs)", "順番待ちが上限（{count}件）に届いています"],
  run_ended: ["The run has already ended ({state})", "もう終わっています（{state}）"],
  run_no_thread: ["That run has no thread yet. Send this after it starts", "その run にはスレッドがまだありません。始まってから送ってください"],
  run_no_pr: ["This run has no pull request yet. Write what you want in text", "この run にはまだ PR がありません。頼むことを text に書いてください"],
  pr_from_fork: [
    "Pull request #{pr} comes from a branch in another repository (a fork). You can only follow up on pull requests from the same repository",
    "PR #{pr} は別の repo（fork）のブランチから出ています。続きを頼めるのは、同じ repo のブランチの PR だけです",
  ],
  pr_nothing_to_fix: [
    "Pull request #{pr} has no unresolved review comments or failed checks. Write what you want in text",
    "PR #{pr} に、まだ対応していないレビューの指摘も、落ちた CI もありません。頼むことを text に書いてください",
  ],
  pr_session_not_found: [
    'No session opened pull request {repo}#{pr}. Add "new": true to start a new one from its branch',
    '{repo} の PR #{pr} を出したセッションが見つかりません。PR のブランチから新しく始めるときは "new": true を付けてください',
  ],

  // 履歴から開くとき
  session_not_found: ["That session does not exist", "そのセッションはありません"],
  link_not_found: ["There is no such change of project", "そのプロジェクトの変更の記録がありません"],
  link_source_stopped: ["Not started, because you stopped the conversation", "会話を止めたので、始めませんでした"],
  link_source_running: ["Not started, because the first conversation did not finish its turn", "元の会話のターンが終わらなかったので、始めませんでした"],
  link_start_interrupted: ["Starting in the repository was interrupted twice, so it was stopped", "repo で始める途中で2回切れたので、止めました"],
  link_update_interrupted: [
    "Not started, because action was updated while the session in the repository was starting. This conversation is unchanged. Ask again to start it",
    "repo のセッションを始めている途中で action が更新されたので、始めませんでした。この会話はそのまま残っています。もう一度頼むと始まります",
  ],
  link_stopped: ["The container stopped before the session in the repository started", "repo のセッションが始まる前にコンテナが止まりました"],
  link_target_running: ["The session in the repository did not stop in time", "repo のセッションが時間内に止まりませんでした"],
  link_container_limit: [
    "Up to {max} containers can run at once, and {running} are running: this one, {runs} for API runs and {chats} for other conversations. Wait until one stops after a while without use, press Save and stop on the action page to stop them all, or raise limits.containers, then ask again",
    "同時に動かせるコンテナは{max}台までで、いまはこの会話の台と、API の run の台{runs}台と、ほかの会話の台{chats}台の、合わせて{running}台が動いています。使われていない台がしばらくして止まるのを待つか、action の画面の「保存して止める」で全部を止めるか、limits.containers を上げてから、もう一度頼んでください",
  ],
  link_source_unreadable: ["Not started, because the first conversation could not be read. Its container is not running", "元の会話を読めなかったので、始めませんでした。元の会話のコンテナが動いていません"],
  t3_settings_unreadable: ["The T3 Code settings could not be read", "T3 Code の設定を読めませんでした"],
  link_unit_slow: ["Not started, because the container for the repository did not start in time", "repo のコンテナが時間内に起きなかったので、始めませんでした"],
  link_target_lost: [
    "The conversation in {repo} was lost, because the container stopped before it was saved. Ask again here to start it over",
    "{repo} で始めた会話は、保存する前にコンテナが止まったので失われました。ここでもう一度頼むと、始め直します",
  ],
  t3_archive_failed: ["T3 Code did not archive the session: {reason}", "t3 がセッションをアーカイブしませんでした: {reason}"],
  session_gone: [
    "This session is no longer in T3 Code. It was deleted there, or could not be restored from the backup",
    "このセッションは T3 Code から消えています。画面で消したか、退避から戻せませんでした",
  ],
  transcript_missing: ["action has no copy of this conversation, or of this part of it", "この会話か、この部分の写しがありません"],
  transcript_read_only: [
    "Not sent. This is a copy, and the container is stopped. Copy your text, press \"Start and continue\" at the top, and send it there",
    "送っていません。止まっている会話の写しです。書いた文をコピーし、上の「起こして続ける」を押してから、開いた画面で送ってください",
  ],
  environment_not_found: ["No container has this conversation. Open it from the history in action", "この会話のコンテナが見つかりません。action の履歴から開いてください"],
  session_other_container: [
    "This session runs in another container. Opening it from the history is not supported yet",
    "このセッションは別のコンテナで動いています。履歴からはまだ開けません",
  ],

  // run が終わった理由（run の error）。claude_ の3つは Claude Code が出した文をそのまま見せる
  claude_limit: ["{text}", "{text}"],
  claude_auth: ["{text}", "{text}"],
  claude_error: ["{text}", "{text}"],
  claude_limit_previous: ["An earlier run hit a Claude usage limit: {reason}", "前の run が Claude の利用上限に当たりました: {reason}"],
  unknown_reason: ["Unknown reason", "理由は分かりません"],
  run_timeout: ["Stopped at the limit for one run ({minutes} minutes)", "1件の上限（{minutes}分）に届いたので止めました"],
  run_timeout_unreadable: ["Reached the time limit for one run while its thread could not be read: {reason}", "スレッドを読めないまま1件の上限の時間に届きました: {reason}"],
  run_queue_timeout: ["Could not start within {hours} hours, because the containers were in use", "コンテナが空かず、{hours}時間以内に始められませんでした"],
  run_needs_input: ["Stopped because it kept waiting for an answer. Open the thread to continue", "人の答えを待つ状態が続いたので止めました。スレッドを開けば続きを頼めます"],
  run_needs_env: [
    "Stopped because these repository environment variables are not set: {names}. Save them on the action page and the run continues in the same thread",
    "repo の環境変数が足りないので止めました: {names}。action の画面で保存すると、同じスレッドで続きます",
  ],
  run_without_pr: ["No pull request was opened", "PR が出ませんでした"],
  run_without_pr_reply: ["No pull request was opened. Last reply: {reply}", "PR が出ませんでした。最後の返事: {reply}"],
  run_thread_stopped: ["The T3 Code thread ended as {status}", "t3 のスレッドが {status} になりました"],
  run_cancelled: ["Cancelled through the API", "API から中止しました"],
  run_start_interrupted: ["Interrupted twice while starting the thread", "スレッドを起こす途中で2回切れました"],
  run_start_failed: ["Could not start the thread: {reason}", "スレッドを起こせませんでした: {reason}"],
  run_follow_up_failed: ["Could not send the follow-up: {reason}", "続きを送れませんでした: {reason}"],
  run_issue_closed: ["#{issue} was closed", "#{issue} は閉じられました"],
  run_pr_missing: ["This run has no pull request", "この run には PR がありません"],
  stopped_idle: ["The container stopped while idle", "動いていない間にコンテナが止まりました"],
  stopped_session_limit: ["The container reached the limit for one session", "連続で動かせる時間の上限でコンテナが止まりました"],
  stopped_month_limit: ["The container reached this month's limit", "今月のコンテナの時間の上限で止まりました"],
  stopped_disabled: ["Stopped by the settings", "設定で止めました"],
  stopped_by_user: ["Stopped from the page", "画面から止めました"],
  stopped_key_changed: ["Stopped because the credentials changed", "認証の情報が変わったので止めました"],
  stopped_lost: ["The container stopped unexpectedly", "コンテナが途中で止まりました"],
  stopped_env_conflict: ["Stopped because another container uses the same T3 Code environment id", "同じ T3 Code の environment id を別のコンテナが使っているので止めました"],
  stopped_boot_failed: ["The container could not start", "コンテナの起動に失敗しました"],

  // repo の環境変数
  env_name_invalid: ["Enter a name of letters, digits and _, not starting with a digit, up to 128 characters", "名前は英字、数字、_ で、数字で始めず、128文字までにしてください"],
  env_name_reserved: [
    "{name} cannot be set here because it would change how action or its guard works. Use another name. GitHub tokens go in the GitHub section",
    "{name} は action や歯止めの動きを変えてしまうので、ここには置けません。別の名前にしてください。GitHub のトークンは GitHub の欄に入れてください",
  ],
  env_value_invalid: ["Enter a value. It cannot contain a NUL character", "値を入れてください。NUL の文字は使えません"],
  env_value_too_long: ["A value can be up to {max} KiB", "値は{max}KiBまでです"],
  env_repo_too_many: ["A repository can have up to {max} variables. Delete one you do not use", "1つの repo に置ける変数は{max}個までです。使わないものを消してください"],
  env_repos_too_many: ["Variables can be kept for up to {max} repositories. Delete the ones you do not use", "変数を置ける repo は{max}個までです。使わない repo の変数を消してください"],
  env_repo_too_large: ["The variables of this repository are too large in total. Delete one you do not use", "この repo の変数の合計が大きすぎます。使わないものを消してください"],

  // code の無い文（ほかの道具のエラーなど）に付ける code
  internal_error: ["{text}", "{text}"],
} as const satisfies Record<string, Pair>;

/** /action の HTML の文。HTML の印を含む。値は差し込まない */
const HTML = {
  checking: ["Checking", "確認中"],
  start: ["Start and open", "起動して開く"],
  open: ["Open", "開く"],
  stop: ["Save and stop", "保存して止める"],
  chat_title: ["Settings chat", "設定のチャット"],
  chat_note: [
    "Ask about the settings of this action in a conversation: the limits, the default model, the MCP servers, and which keys and tokens are saved. You can also ask it to change the limits, the default model, and which MCP tools are allowed. The chat only proposes a change, and nothing changes until you approve it on a page of this site. It runs in its own container, which counts toward the container limit and this month's hours and stops after a while without a turn. Do not paste keys or tokens into the chat. Enter them on this page.",
    "この action の設定を、会話でたずねられます。上限、既定のモデル、MCP のサーバ、保存してある鍵とトークンの種類が分かります。上限、既定のモデル、MCP の道具の許可は、変更も頼めます。チャットは変更の案を作るだけで、この画面から承認するまで設定は変わりません。専用のコンテナで動き、同時に動かせる台数と今月の時間に数えます。ターンが無ければ、しばらくして止まります。鍵とトークンはチャットに貼らず、この画面の欄に入れてください。",
  ],
  chat_open: ["Open the settings chat", "設定のチャットを開く"],
  chat_changes: ["Changes waiting for your approval", "承認を待つ変更"],
  history: ["History", "履歴"],
  history_note: [
    "You can see the list while action is stopped. Press a session to open it. action starts first if needed.",
    "止まっていても一覧は見られます。押すと、止まっていれば起動して、そのセッションを開きます。",
  ],
  history_search: ["Search by title, branch, or issue or pull request number", "題、ブランチ、issue と PR の番号で探す"],
  history_search_hint: ["Title, #12, …", "題、#12 など"],
  history_repo: ["Filter by repository", "repo で絞る"],
  history_state: ["Filter by state", "状態で絞る"],
  all_repos: ["All repos", "全部の repo"],
  all_states: ["All states", "全部の状態"],
  claude_note: [
    "Enter an API key from the Claude Console, or the token you get by running <code>claude setup-token</code> on your own computer.",
    "Claude Console の API キーか、自分の端末で <code>claude setup-token</code> を実行して出たトークンを入れます。",
  ],
  claude_input: ["Claude API key or setup token", "Claude の API キーか setup-token"],
  save: ["Save", "保存"],
  delete: ["Delete", "削除"],
  gh_note: [
    "The pull request button in T3 Code always uses the default token. For repositories of other owners, ask Claude Code to open the pull request. A new default takes up to 5 minutes to apply.",
    "T3 Code の画面の PR ボタンは、どの repo でも既定のトークンを使います。既定の owner でない repo では、Claude Code に PR を出すよう頼んでください。既定を替えると、最長5分で効きます。",
  ],
  gh_classic: [
    'One token for every organization: <a id="gh-classic" href="https://github.com/settings/tokens/new?description=action&scopes=repo" target="_blank" rel="noreferrer">create a classic token</a> with the repo scope. It can read and write every repository you can access. Leave the owner empty.',
    '1本で全部の organization: <a id="gh-classic" href="https://github.com/settings/tokens/new?description=action&scopes=repo" target="_blank" rel="noreferrer">classic token を作る</a>。スコープは repo。自分が入れる全部の repo を読み書きできます。owner は空けておきます。',
  ],
  gh_fine: [
    'One token for each owner: <a id="gh-fine" target="_blank" rel="noreferrer">create a fine-grained token</a> with read and write for Contents and Pull requests, and read for Metadata. It can use only the repositories you pick. You need one for each owner.',
    'owner ごとに絞る: <a id="gh-fine" target="_blank" rel="noreferrer">fine-grained token を作る</a>。権限は Contents と Pull requests の読み書き、Metadata の読み。選んだ repo だけを扱えます。owner ごとに1本要ります。',
  ],
  gh_owner: ["Owner (a user or organization name)", "owner（個人か organization の名前）"],
  gh_owner_hint: ["Owner (empty for classic)", "owner（classic なら空でよい）"],
  gh_token: ["GitHub token", "GitHub のトークン"],
  gh_token_hint: ["ghp_… or github_pat_…", "ghp_… か github_pat_…"],
  mcp_title: ["MCP servers", "MCP のサーバ"],
  mcp_note: [
    "Claude Code in the container can use the tools of the servers you add here. action keeps the token and adds it to each request outside the container. A server you add or delete applies to conversations you start after that.",
    "ここに足したサーバの道具を、コンテナの Claude Code が使えます。トークンは action が預かり、コンテナの外で要求ごとに付けます。足すか消すと、その後に始めた会話から変わります。",
  ],
  mcp_write_note: [
    "Only tools the server marks as read-only are allowed at first. Claude Code also reads text that other people wrote, such as issues, so allow a tool that writes only when you need it.",
    "はじめは、サーバが読むだけと示した道具だけを許します。Claude Code は issue など他人の書いた文も読むので、書く道具は要るものだけを許してください。",
  ],
  mcp_name: ["Server name", "サーバの名前"],
  mcp_name_hint: ["Name (for example, github)", "名前（例: github）"],
  mcp_url: ["Server URL", "サーバの URL"],
  mcp_token: ["Token", "トークン"],
  mcp_token_hint: ["Token (leave empty to sign in)", "トークン（ログインするなら空のまま）"],
  mcp_connect_failed: ["Could not connect", "つなげませんでした"],
  mcp_connect_back: ["Back to the action page", "action の画面に戻る"],
  mcp_runs: ["Allow for API runs. While a run is active, conversations in the container running it can use only the servers allowed here", "API の run にも許す。run が動いている間は、その run を動かすコンテナの会話は、ここを選んだサーバだけを使えます"],
  mcp_calls: ["Recent tool calls", "最近の呼び出し"],
  mcp_client_note: [
    "This service does not let action register itself. Create an OAuth client on the service, add the redirect URI below to it, and paste its client ID and secret.",
    "このサービスは、action の登録を受けません。サービスの側で OAuth のクライアントを作り、下の戻り先の URL を入れて、ID と secret をここに貼ってください。",
  ],
  mcp_client_from: ["Client", "クライアント"],
  mcp_client_same_note: [
    "action copies the client ID and secret you pasted before. You only choose the account on the service's page.",
    "前に貼った ID と secret を、action の中で写して使います。サービスの画面でアカウントを選ぶだけでつながります。",
  ],
  mcp_google_same_note: [
    "If the app is External and in Testing, first add this account under Test users in Audience. A client made in Personal mode works only for the account that created it. If Google shows client_user_mismatch, come back here and choose Paste another client.",
    "External のアプリが Testing なら、先に Audience の Test users に、このアカウントを足してください。Personal mode で作ったクライアントは、作ったアカウントでしか使えません。Google の画面に client_user_mismatch と出たら、ここに戻り、「別のクライアントを貼る」を選んでください。",
  ],
  mcp_google_which: [
    "How you create the client depends on how many accounts you want to connect. The names below are from Google's English documentation.",
    "クライアントの作り方は、つなぎたいアカウントの数で変わります。下の画面の名前は、Google の英語の文書のものです。",
  ],
  mcp_google_multi: ["Connect several accounts with one client", "1つのクライアントで、複数のアカウントをつなぐ"],
  mcp_google_multi_project: [
    "In the Google Cloud console, select a project, or create one. A project already set up in Personal mode does not work.",
    "Google Cloud のコンソールで、プロジェクトを選ぶか、作る。Personal mode にしたプロジェクトは使えない。",
  ],
  mcp_google_multi_api: ["Enable these two:", "次の2つを有効にする:"],
  mcp_google_multi_branding: [
    ": press Get Started and fill in the form. For Audience, select Internal only if every account you want to connect belongs to the same organization as the project. Otherwise, select External.",
    " で Get Started を押し、欄を埋める。Audience は、つなぎたいアカウントが全部、プロジェクトと同じ組織のものなら Internal を選ぶ。1つでも違えば External を選ぶ。",
  ],
  mcp_google_multi_users: [
    ": if you selected External, press Add users under Test users, and add every account you want to connect.",
    " で、External を選んだときは、Test users の Add users を押し、つなぎたいアカウントを全部足す。",
  ],
  mcp_google_multi_scope: [
    ": press Add or Remove Scopes, paste the value below under Manually add scopes, and press Add to Table, Update and Save.",
    " で Add or Remove Scopes を押し、Manually add scopes に次の値を貼る。Add to Table、Update、Save の順に押す。",
  ],
  mcp_google_multi_client: [
    ": select Web application. Under Authorized redirect URIs, press + Add URI and paste the redirect URI below.",
    " で Web application を選ぶ。Authorized redirect URIs の + Add URI を押し、下の戻り先の URL を貼る。",
  ],
  mcp_google_multi_create: ["Press Create, copy the Client ID and the Client Secret that appear, and paste them below.", "Create を押し、出てきた Client ID と Client Secret を、下に貼る。"],
  mcp_google_multi_note: [
    "While an External app is in Testing, each sign-in ends 7 days after you allow it, and you have to reconnect. Google's documentation gives this limit only for Testing. Publish app moves the app to In production. Until Google verifies the app, it may show a warning page before you allow access, and up to 100 accounts can use the app.",
    "External のアプリが Testing の間は、許可してから7日でログインが切れ、つなぎ直しが要ります。Google の文書がこの期限を書いているのは、Testing についてだけです。Publish app を押すと In production になります。Google の審査を受けるまでは、許可の前に警告の画面が出ることがあり、使えるアカウントは100個までです。",
  ],
  mcp_google_single: ["Connect only one account (Personal mode)", "1つのアカウントだけをつなぐ（Personal mode）"],
  mcp_google_open: ["In the Google Cloud console, open", "Google Cloud のコンソールで、次の画面を開く:"],
  mcp_google_link: ["Personal mode setup", "Personal mode の設定"],
  mcp_google_account: [
    "Check that the console is signed in to the Google account whose Gmail you want to connect.",
    "コンソールにログインしているアカウントが、つなぎたい Gmail のアカウントであることを確かめる。",
  ],
  mcp_google_project: ["Select a project, or create one.", "プロジェクトを選ぶか、作る。"],
  mcp_google_redirect: [
    "Keep Web application as the application type. Under Authorized redirect URIs, press + Add URI and paste the redirect URI below.",
    "種類は Web application のままにする。Authorized redirect URIs の + Add URI を押し、下の戻り先の URL を貼る。",
  ],
  mcp_google_agent: ["Make sure Use this client for an AI-powered agent is checked. Without it, Google refuses the token.", "Use this client for an AI-powered agent に印が付いていることを確かめる。印が無いと、Google がトークンを断る。"],
  mcp_google_continue: ["Agree to the Google API Services User Data Policy and press Continue.", "Google API Services User Data Policy に同意し、Continue を押す。"],
  mcp_google_paste: ["Copy the Client ID and the Client Secret that appear, and paste them below.", "出てきた Client ID と Client Secret を、下に貼る。"],
  mcp_google_note: [
    "Only the Google account that created the client can sign in. You cannot change the project later to serve other accounts.",
    "クライアントを作った Google のアカウントだけがログインできます。後から、ほかのアカウントでも使える形には変えられません。",
  ],
  mcp_client_name: ["Name", "名前"],
  mcp_client_name_note: [
    "Claude Code sees this name in the names of the tools. To connect several accounts, use a name that tells you which account it is, such as gmail-work. To change the name later, delete the server and connect again.",
    "この名前は、Claude Code が使う道具の名前に入ります。複数のアカウントをつなぐときは、どのアカウントか分かる名前にしてください（例: gmail-work）。後で名前を変えるには、消してつなぎ直します。",
  ],
  mcp_client_redirect: ["Redirect URI", "戻り先の URL"],
  mcp_copy: ["Copy", "コピー"],
  mcp_client_id: ["Client ID", "クライアントの ID"],
  mcp_client_secret: ["Client secret", "クライアントの secret"],
  mcp_client_secret_note: [
    "action stores the secret encrypted and does not show it again. You do not paste it again to reconnect.",
    "secret は暗号化して預かり、画面には出しません。つなぎ直すときに、貼り直す必要はありません。",
  ],
  mcp_client_connect: ["Connect", "つなぐ"],
  repo_title: ["Open a repository", "repo を開く"],
  env_title: ["Repository environment variables", "repo の環境変数"],
  env_note: [
    "Save a value once per repository. Claude Code reads it in every Bash command of that repository's sessions and API runs, including sessions that are already open. When Claude reports a missing variable, it appears here.",
    "repo ごとに1回保存すれば、その repo のセッションと API の run で、Claude Code の Bash が毎回読みます。開いているセッションにも、次の Bash から入ります。Claude が足りないと知らせた変数は、ここに出ます。",
  ],
  env_warn: [
    "Claude Code in the container can read these values, and so can instructions hidden in an issue or a file it reads (prompt injection). Every session can read the values of every repository, because every container receives all of them. Save only values you could afford to leak, with the narrowest scope. Do not save a value only because Claude asked for it.",
    "コンテナの中の Claude Code はこの値を読めます。Claude が読んだ issue やファイルに隠れた指示（プロンプトインジェクション）からも読めます。どのコンテナにも全部の repo の値を渡すので、どの repo のセッションからも読めます。漏れても困らない値を、範囲を一番絞って保存してください。Claude に頼まれたというだけで保存しないでください。",
  ],
  env_repo: ["Repository", "repo"],
  env_name: ["Name", "名前"],
  env_name_hint: ["Name (for example, DATABASE_URL)", "名前（例: DATABASE_URL）"],
  env_value: ["Value", "値"],
  env_value_hint: ["Value (not shown again after saving)", "値（保存した後は表示しません）"],
  tokens_title: ["API tokens", "API トークン"],
  tokens_note: [
    "Send an issue number to <code>POST /api/runs</code>, and Claude Code fixes the issue and opens a pull request. These tokens are for that. Each value is shown only once, right after you create it.",
    "<code>POST /api/runs</code> に issue の番号を送ると、Claude Code がその issue を直して PR を出します。そのときに使うトークンです。値は作った直後に1回だけ表示します。",
  ],
  token_new: ["New token (copy it now, it is not shown again):", "新しいトークン（もう表示できません。今控えてください）:"],
  token_name: ["Token name", "トークンの名前"],
  token_name_hint: ["Name (for example, curl)", "名前（例: curl）"],
  token_repo: ["Default repository (optional)", "既定の repo（省略可）"],
  token_create: ["Create", "作る"],
  token_power: [
    "Whoever holds one of these tokens together with the <code>/api/runs</code> service token can run Claude Code in the allowed repositories, with the GitHub token and the Claude key stored here. The container's guard can be bypassed, so treat a leak of the pair like a leak of your GitHub token. The allowed list limits only which repositories a run can start in. It does not narrow what the container can do with your GitHub token. Turn on Accept text to also accept instructions (<code>text</code>) that are not in an issue.",
    "このトークンと <code>/api/runs</code> のサービストークンの組を持つ人は、許した repo で、ここに預けた GitHub のトークンと Claude の鍵を使って Claude Code を動かせます。コンテナの歯止めには回り道があるので、組が漏れたときは GitHub のトークンが漏れたときと同じに扱ってください。許す repo で絞れるのは run を起こす repo だけで、コンテナから GitHub のトークンで操作できる範囲は変わりません。「文を受ける」を選ぶと、issue に無い任意の文（<code>text</code>）も送れます。",
  ],
  token_allow: ["Allowed repositories", "許す repo"],
  token_allow_hint: ["Allowed repositories (for example, owner/repo owner/*)", "許す repo（例: owner/repo owner/*）"],
  token_text: ["Accept text", "文を受ける"],
  token_save: ["Save", "保存"],
  token_cancel: ["Cancel", "やめる"],
  model_title: ["Default model", "既定のモデル"],
  model_note: [
    "The model for new conversations in T3 Code, and for <code>POST /api/runs</code> requests without <code>model</code>. Existing conversations keep their model. Changing it does not stop the container and applies from the next conversation. If you have chosen a default model in T3 Code's settings, T3 Code uses that one.",
    "T3 Code の画面で新しく始める会話と、<code>POST /api/runs</code> で <code>model</code> を省いた run に使うモデルです。今ある会話のモデルは変わりません。変えてもコンテナは止まらず、次に始める会話から使います。T3 Code の設定で既定のモデルを自分で選んでいれば、T3 Code の画面ではそちらを使います。",
  ],
  model_input: ["Default model", "既定のモデル"],
  settings_title: ["Container settings", "コンテナの設定"],
  settings_note: [
    "Saved values apply within a minute, without deploying again, and do not restart a running container. If a running container is already past a lowered limit, it stops at the next check, within a minute. Running API runs keep going: a lower number of runs at the same time makes the next ones wait, and a shorter run limit times out runs already past it. Hours used this month are kept.",
    "保存した値は、デプロイし直さずに1分以内に効きます。動いているコンテナは起動し直しません。下げた上限をもう超えていれば、次の見回り（1分以内）で止まります。動いている API の run は止めません。同時の本数を下げると次の run を待たせ、run の時間を下げると、もう超えている run は時間切れにします。今月使った時間は消えません。",
  ],
  lim_monthlyHours: ["Container hours per month", "1か月のコンテナの時間（時間）"],
  lim_sessionHours: ["Longest single session (hours)", "1回に続けて動かせる時間（時間）"],
  lim_idleMinutes: ["Minutes without a turn before it stops", "ターンが無いときに止まるまで（分）"],
  lim_apiIdleMinutes: ["Minutes before a container started only by the API stops after its runs end", "API だけで起こしたときに、run が終わってから止まるまで（分）"],
  lim_parallelRuns: ["API runs at the same time", "API の run の同時の本数"],
  lim_runMinutes: ["Longest single API run (minutes)", "run 1件の時間の上限（分）"],
  settings_reset: ["Reset to the config file", "設定ファイルの値に戻す"],
  size_title: ["Container size", "コンテナの大きさ"],
  size_how: [
    "The size cannot be chosen when starting. To change it, set <code>instanceType</code> in <code>action.config.json</code> and run <code>bun run setup</code> again.",
    "大きさは起動のときには選べません。変えるには <code>action.config.json</code> の <code>instanceType</code> を書き換え、<code>bun run setup</code> を流し直します。",
  ],
  cost_note: [
    'Costs are the most it can add to the $5 Workers Paid plan, with the CPU fully busy and nothing else in the account using the included amounts. <a href="https://developers.cloudflare.com/containers/pricing/" target="_blank" rel="noreferrer">Container pricing</a>',
    '費用は、Workers Paid の $5 に足される最大の額です。CPU を使い切り、同じアカウントのほかのアプリが無料分を使っていない前提です。<a href="https://developers.cloudflare.com/containers/pricing/" target="_blank" rel="noreferrer">コンテナの料金</a>',
  ],
  settings_disabled: [
    "Starting is turned off by <code>disabled</code> in <code>action.config.json</code>. It cannot be turned back on from this page.",
    "<code>action.config.json</code> の <code>disabled</code> で起動を止めてあります。画面からは外せません。",
  ],
  usage_title: ["Usage and backups", "使った時間と保存"],
  unofficial: [
    "action is an unofficial tool for running T3 Code. It is not affiliated with T3 Tools, Inc. or Anthropic.",
    "action は T3 Code を動かすための非公式の道具です。T3 Tools, Inc. とも Anthropic とも関係ありません。",
  ],
} as const satisfies Record<string, Pair>;

/** /action/links/<id> の画面の文。値を差し込んでから HTML の印を落とす（lib/link-page.ts） */
const LINK = {
  title: ["Project changed to {repo}", "プロジェクトを {repo} に変えました"],
  starting: ["Starting in {repo}", "{repo} で始めています"],
  failed: ["Could not start in {repo}", "{repo} で始められませんでした"],
  reverted: ["You went back from {repo}", "{repo} から元の会話に戻しました"],
  note: [
    "Going back stops the session in {repo} and removes it from the list. The first conversation is unchanged, and you can continue it.",
    "戻すと、{repo} のセッションを止めて一覧から外します。元の会話は変わっておらず、続けられます。",
  ],
  kept: ["Branches and pull requests on GitHub stay as they are.", "GitHub のブランチと PR はそのまま残ります。"],
  back: ["Go back to the first conversation", "元の会話に戻す"],
  button: ["Go back", "戻る"],
  stay: ["Stay in {repo}", "{repo} で続ける"],
  source: ["Open the first conversation", "元の会話を開く"],
} as const satisfies Record<string, Pair>;

/** 会話のコンテナが止まっているときの画面の文（lib/unit-page.ts）。script も textContent に入れるので、HTML の印を書かない */
const UNIT = {
  stopped: ["This conversation's container is stopped", "この会話のコンテナは止まっています"],
  stopped_note: ["Starting it restores the conversation from the last backup. It stops again when it has been idle for a while.", "起こすと、最後に保存したところから会話を戻します。しばらく使わないと、また止まります。"],
  starting: ["Starting this conversation's container", "この会話のコンテナを起こしています"],
  starting_note: ["The page reloads when it is ready.", "起きたら、この画面を読み込み直します。"],
  stopping: ["This conversation's container is saving and stopping", "この会話のコンテナを保存して止めています"],
  stopping_note: ["You can start it again when it has stopped.", "止まり終えたら、もう一度起こせます。"],
  missing: ["Conversation not found", "会話が見つかりません"],
  start: ["Start", "起こす"],
  reload: ["Reload", "読み込み直す"],
  waited: ["It is taking longer than expected. Reload to check again.", "思ったより時間がかかっています。読み込み直して、もう一度確かめてください。"],
  actionPage: ["Open action", "action を開く"],
  failed: ["action returned {status}", "action の応答 {status}"],
  unreachable: ["Could not reach action", "action に届きませんでした"],
} as const satisfies Record<string, Pair>;

/** 写しを読む画面（lib/transcript-view.ts）の上に出す文 */
const READ = {
  title: ["Reading a copy. The container is stopped.", "写しを読んでいます。コンテナは止まっています。"],
  halted_question: ["It stopped while waiting for your answer. Start it to answer.", "質問の答えを待っている途中で止まりました。起こすと答えられます。"],
  halted_approval: ["It stopped while waiting for your approval. The request is cancelled, so start it and ask again.", "承認を待っている途中で止まりました。この承認は取り消されるので、起こしてから頼み直してください。"],
  halted_working: ["It stopped in the middle of its work.", "作業の途中で止まりました。"],
  copied: ["Copied {time}.", "{time} の写しです。"],
  without: ["Attachments and per-turn diffs are not in the copy.", "添付と、ターンごとの差分は入っていません。"],
  partial: ["Some long or old parts were left out.", "長い部分か古い部分を省いています。"],
  start: ["Start and continue", "起こして続ける"],
  starting: ["Starting the container. This conversation opens when it is ready.", "コンテナを起こしています。起きたら、この会話を開きます。"],
  failed: ["Could not start the container", "コンテナを起こせませんでした"],
  waited: ["It is taking longer than expected. Try again.", "思ったより時間がかかっています。もう一度押してください。"],
  unreachable: ["Could not reach action", "action に届きませんでした"],
  actionPage: ["Open action", "action を開く"],
} as const satisfies Record<string, Pair>;

/** /action の script が使う文。textContent に入れるので、HTML の印を書かない */
const SCRIPT = {
  phase_stopped: ["Stopped", "止まっています"],
  phase_starting: ["Starting", "起動しています"],
  phase_running: ["Running", "動いています"],
  phase_stopping: ["Saving and stopping", "保存して止めています"],
  reason_idle: ["Stopped because no turn was running", "ターンが無いまま時間が過ぎたので止めました"],
  "reason_max-session": ["Stopped at the limit for one session", "連続で動かせる時間の上限で止めました"],
  "reason_month-limit": ["Stopped at this month's limit", "今月の時間の上限で止めました"],
  reason_disabled: ["Stopped by the settings", "設定で止めました"],
  reason_user: ["Stopped by you", "手で止めました"],
  "reason_key-changed": ["Stopped because the credentials changed", "認証の情報を変えたので止めました"],
  reason_lost: ["The container stopped unexpectedly", "コンテナが途中で止まりました"],
  "reason_boot-failed": ["Could not start", "起動に失敗しました"],
  "reason_env-conflict": ["Stopped because another container uses the same T3 Code environment id", "同じ T3 Code の environment id を別のコンテナが使っているので止めました"],
  "kind_api-key": ["API key", "API キー"],
  "kind_setup-token": ["Setup token", "setup-token"],
  "kind_fine-grained": ["fine-grained", "fine-grained"],
  kind_classic: ["classic", "classic"],
  kind_oauth: ["gh token", "gh のトークン"],
  join: [". ", "。"],
  dot: [" · ", "・"],
  failed: ["Failed ({status})", "失敗しました（{status}）"],
  status_failed: ["Could not read the state. If you have been signed out, reload this page", "状態を読めませんでした。ログインが切れていれば、このページを読み込み直してください"],
  run_containers: ["Containers working on API runs: {count}", "API の run で動いているコンテナ: {count}台"],
  chat_starting: ["Starting the container for the settings chat. The chat opens when it is ready", "設定のチャットのコンテナを起こしています。起きたら開きます"],
  chat_stopped: ["The container for the settings chat stopped before it was ready. Press the button again in a few minutes", "設定のチャットのコンテナが、起きる前に止まりました。数分待ってから、もう一度押してください"],
  chat_slow: ["It is taking a long time. Reload this page and press the button again", "時間がかかっています。このページを読み込み直して、もう一度押してください"],
  change_limits: ["Container limits", "コンテナの上限"],
  change_model: ["Default model", "既定のモデル"],
  change_mcp_tools: ["Allowed tools of an MCP server", "MCP のサーバの道具の許可"],
  starting_for: ["{sec}s elapsed", "{sec}秒経ちました"],
  turn_active: ["A turn is running", "ターンが動いています"],
  stops_at: ["Stops at {time} unless a turn starts", "{time} までにターンが始まらなければ止まります"],
  key_saved: [
    "{kind} saved ({time}). The value cannot be shown again. Changing it stops a running container",
    "{kind}を保存済み（{time}）。値はもう表示できません。変えると動いているコンテナは止まります",
  ],
  key_untested: ["The first turn shows whether this token works", "このトークンが動くかは、最初のターンで分かります"],
  key_none: [
    "Nothing saved yet. You can start without it and sign in to Claude Code yourself inside the container",
    "まだありません。無くても起動できます。そのときはコンテナの中の Claude Code に自分でログインします",
  ],
  all_owners: ["All owners", "全部の owner"],
  gh_item: ["{owner} ({kind}, {login}, {time})", "{owner}（{kind}、{login}、{time}）"],
  gh_default: [" · default", " 既定"],
  make_default: ["Make default", "既定にする"],
  make_default_label: ["Make the token for {owner} the default", "{owner} のトークンを既定にする"],
  delete: ["Delete", "削除"],
  gh_delete_label: ["Delete the token for {owner}", "{owner} のトークンを削除"],
  mcp_failed: ["Could not read the MCP servers", "MCP のサーバを読めませんでした"],
  mcp_adding: ["Reading the tools from the server", "サーバから道具の一覧を読んでいます"],
  mcp_item: ["{allowed} of {total} tools allowed, token saved {time}", "道具 {total} 個のうち {allowed} 個を許可、トークンは {time} に保存"],
  mcp_item_signed_in: ["{allowed} of {total} tools allowed, signed in {time}", "道具 {total} 個のうち {allowed} 個を許可、{time} にログイン"],
  mcp_add: ["Add", "足す"],
  mcp_connect: ["Connect", "つなぐ"],
  mcp_connect_preset: ["Connect {name}", "{name} をつなぐ"],
  mcp_connect_another: ["Connect another {name} account", "別の {name} のアカウントをつなぐ"],
  mcp_client_same: ["Use the one pasted for {name}", "{name} に貼ったものを使う"],
  mcp_client_other: ["Paste another client", "別のクライアントを貼る"],
  mcp_name_taken: ["{name} is already connected. Enter another name", "{name} は、もうつないであります。別の名前を入れてください"],
  mcp_name_unfinished: [
    "Use lowercase letters, digits and hyphens, and end with a letter or a digit, such as gmail-work",
    "英小文字、数字、ハイフンを使い、英小文字か数字で終わる名前にしてください（例: gmail-work）",
  ],
  mcp_connecting: ["Opening the sign-in page of the service", "サービスのログインの画面を開いています"],
  mcp_client_scope: ["action asks the service only for the permission {scope}.", "action がサービスに求める権限は {scope} だけです。"],
  mcp_copied: ["Copied the redirect URI", "戻り先の URL をコピーしました"],
  mcp_connected: [
    "Connected {name}. {allowed} of {total} tools are allowed. Conversations you start from now on can use them",
    "{name} をつなぎました。道具 {total} 個のうち {allowed} 個を許しています。この後に始めた会話から使えます",
  ],
  mcp_reconnect: ["Reconnect", "つなぎ直す"],
  mcp_reconnect_label: ["Reconnect {name}", "{name} をつなぎ直す"],
  mcp_reconnect_needed: ["The sign-in has ended. Reconnect to use the tools again", "ログインが切れました。つなぎ直すと、また使えます"],
  mcp_not_revoked: [
    "Deleted {name}. Its sign-in could not be canceled on the service. Remove action in the settings of the service",
    "{name} を消しました。サービスの側のログインは取り消せませんでした。サービスの設定の画面で action を外してください",
  ],
  mcp_item_runs: [", also allowed for API runs", "、API の run にも許可"],
  mcp_tools: ["Choose tools", "道具を選ぶ"],
  mcp_tools_label: ["Choose the tools of {name}", "{name} の道具を選ぶ"],
  mcp_writes: ["can write", "書く"],
  mcp_delete_label: ["Delete the MCP server {name}", "MCP のサーバ {name} を削除"],
  mcp_call: ["{time} {server} {tool}: {outcome}", "{time} {server} {tool}: {outcome}"],
  mcp_call_size: [", {bytes} bytes", "、{bytes} バイト"],
  mcp_call_runs: [", during {runs}", "、{runs} の間"],
  mcp_call_none: ["None yet", "まだありません"],
  outcome_ok: ["answered", "答えあり"],
  outcome_error: ["failed", "失敗"],
  outcome_refused: ["refused by action", "action が断った"],
  outcome_started: ["no answer recorded", "答えの記録なし"],
  repo_starting: ["Starting a container for {repo}", "{repo} のコンテナを起動しています"],
  repo_opening: ["Opening {repo}", "{repo} を開いています"],
  repo_ready: ["Opened {repo} in its own container", "{repo} を専用のコンテナで開きました"],
  repo_note: ["Each conversation runs in its own container. If a repository is not in the list, type its name", "会話ごとに専用のコンテナを起こします。一覧に無い repo は、名前を入れれば開けます"],
  repo_failed: ["Could not open {repo}: {reason}", "{repo} を開けませんでした: {reason}"],
  repos_failed: ["Could not read the repository list. You can still type a name to open one", "repo の一覧を読めませんでした。名前を入れれば開けます"],
  usage: ["{used} of {limit} hours used this month", "今月 {used} 時間 / 上限 {limit} 時間"],
  backup_last: ["Last backup {time} ({size} MB)", "最後の保存 {time}（{size} MB）"],
  backup_none: ["No backup yet", "保存したものはまだありません"],
  backup_fallback: [
    "At the start on {time}, {skipped} newer backup(s) could not be restored, so the one from {from} was used",
    "{time} の起動で、新しい退避 {skipped} つを戻せなかったので、{from} の退避から戻しました",
  ],
  tokens_failed: ["Could not read the API tokens", "API トークンの一覧を読めませんでした"],
  token_item: ["{name}, created {time}", "{name}、{time} に作成"],
  token_item_repo: ["{name} (default {repo}), created {time}", "{name}（既定 {repo}）、{time} に作成"],
  token_used: [", last used {time}", "、最後に使った {time}"],
  token_unused: [", not used yet", "、未使用"],
  token_delete_label: ["Delete the API token {name}", "{name} の API トークンを削除"],
  token_scope: [", allowed: {allow}, text {text}", "、許す repo {allow}、文を{text}"],
  token_scope_all: ["all", "全部"],
  token_text_on: ["accepted", "受ける"],
  token_text_off: ["refused", "受けない"],
  token_legacy: [
    "Created before allowed repositories existed. It can start runs in every repository. Narrow it with Scope",
    "許す repo を決める前に作ったトークンです。全部の repo に run を流せます。「範囲」から絞ってください",
  ],
  token_all_repos: ["It can start runs in every repository", "全部の repo に run を流せます"],
  token_scope_button: ["Scope", "範囲"],
  token_scope_label: ["Change the scope of the API token {name}", "{name} の API トークンの範囲を直す"],
  token_failed: ["Could not create the token ({status})", "作れませんでした（{status}）"],
  model_failed: ["Could not read the default model", "既定のモデルを読めませんでした"],
  model_now: ["Current default: {model}", "いまの既定: {model}"],
  model_fallback: ["Current default: {model} (used when none is chosen)", "いまの既定: {model}（選んでいないときの値）"],
  all_repos: ["All repos", "全部の repo"],
  settings_failed: ["Could not read the settings", "設定を読めませんでした"],
  settings_saved: ["Saved", "保存しました"],
  settings_stops: ["Saved. The running container stops within a minute: {reason}", "保存しました。動いているコンテナは1分以内に止まります: {reason}"],
  lim_range: ["{min} to {max}. Config file: {file}", "{min}〜{max}。設定ファイルの値: {file}"],
  lim_saved: ["set on this page", "画面で変えた値"],
  cost_month: ["Using all {hours} hours costs up to ${cost} a month", "{hours}時間を使い切ると、月に最大 ${cost}"],
  cost_session: ["One session of {hours} hours costs up to ${cost}", "1回 {hours}時間で最大 ${cost}"],
  size: ["{type}: {cpu} vCPU, {memory} GiB memory, {disk} GB disk. Up to ${cost} for each running hour", "{type}（{cpu} vCPU、メモリ {memory} GiB、ディスク {disk} GB）。動いている1時間で最大 ${cost}"],
  state_running: ["Running", "動いています"],
  state_waiting: ["Waiting", "返事を待っています"],
  state_failed: ["Failed", "失敗"],
  state_open: ["PR open", "PR が開いています"],
  state_merged: ["PR merged", "PR はマージ済み"],
  state_closed: ["PR closed", "PR は閉じています"],
  state_idle: ["No PR", "PR なし"],
  history_empty: ["Nothing yet. Sessions started in T3 Code or through the API appear here", "まだありません。T3 Code の画面か API で始めたセッションが、ここに並びます"],
  history_no_match: ["No matches", "当てはまるものがありません"],
  history_count: ["{shown} of {total}", "{total} 件中 {shown} 件"],
  history_updated: ["active {time}", "最後に動いた {time}"],
  history_gone: ["No longer in T3 Code", "T3 Code から消えています"],
  history_removed: ["The worktree was cleaned up. Opening the session creates it again from the branch", "worktree は片付けました。開くとブランチから作り直します"],
  history_ended: ["To continue, ask for a new branch from the latest default branch", "続きは、最新の既定のブランチから新しいブランチを切るよう頼んでください"],
  history_starting: ["Opens once action has started", "起動してから開きます"],
  history_failed: ["Could not read the history", "履歴を読めませんでした"],
  history_read: ["Read without starting", "起こさずに読む"],
  session_failed: ["Could not open it ({status})", "開けませんでした（{status}）"],
  env_failed: ["Could not read the repository environment variables", "repo の環境変数を読めませんでした"],
  env_saved: ["Saved. Claude Code reads it from the next Bash command", "保存しました。Claude Code は次の Bash から読みます"],
  env_continued: ["Saved. Continued {count} session(s) that were waiting for these variables", "保存しました。この変数を待っていたセッションを {count} 件続けました"],
  env_not_applied: [
    "Saved, but it could not be written to the running container. It is used from the next start",
    "保存しましたが、動いているコンテナに書けませんでした。次の起動から使います",
  ],
  env_saved_at: ["saved {time}", "{time} に保存"],
  env_missing: ["missing, reported {time}", "足りない（{time} に知らせ）"],
  env_enter: ["Enter value", "値を入れる"],
  env_enter_label: ["Enter a value for {name} of {repo}", "{repo} の {name} の値を入れる"],
  env_delete_label: ["Delete {name} of {repo}", "{repo} の {name} を消す"],
  env_dismiss: ["Dismiss", "外す"],
  env_dismiss_label: ["Dismiss the missing {name} of {repo}", "{repo} の足りない {name} を一覧から外す"],
} as const satisfies Record<string, Pair>;

/** t3 の画面に足すスクリプト（client/chat.js）の文 */
const CHAT = {
  changed: ["Project changed to {repo}", "プロジェクトを {repo} に変更しました"],
  /** 幅が狭いとき。{repo} は owner を省いた名前 */
  changed_short: ["Changed to {repo}", "{repo} に変更しました"],
  back: ["Go back", "戻る"],
  opening: ["Opening {repo}", "{repo} を開いています"],
  open_failed: ["Could not open {repo}: {reason}", "{repo} を開けませんでした: {reason}"],
  you: ["You", "あなた"],
  claude: ["Claude", "Claude"],
  revert_title: ["Go back to No project?", "No projectに戻しますか？"],
  revert_turn: ["1 exchange after this point disappears.", "ここから後のやり取り（1往復）が消えます。"],
  revert_turns: ["{turns} exchanges after this point disappear.", "ここから後のやり取り（{turns}往復）が消えます。"],
  revert_all: ["Everything after this point disappears.", "ここから後のやり取りが消えます。"],
  kept: ["Kept: ", "残るもの: "],
  kept_and: [", ", "、"],
  kept_branch: ["branch {branch}", "ブランチ {branch}"],
  kept_changes: ["uncommitted changes", "コミットしていない変更"],
  changes_lost: ["Uncommitted changes can no longer be opened after going back.", "コミットしていない変更は、戻すと画面から開けなくなります。"],
  cancel: ["Cancel", "やめる"],
  revert: ["Go back", "戻す"],
  reverting: ["Going back…", "戻しています…"],
  revert_failed: ["Could not go back: {reason}", "戻せませんでした: {reason}"],
  failed: ["action returned {status}", "action の応答 {status}"],
  unreachable: ["Could not reach action", "action に届きませんでした"],
} as const satisfies Record<string, Pair>;

/** 設定のチャットが出した変更の案を、本人が承認する画面（lib/change-page.ts） */
const CHANGE = {
  title: ["Change to the action settings", "action の設定の変更"],
  note: [
    "The settings chat asked for this change. Nothing changes until you approve it here. The values below come from action, not from the text of the chat.",
    "設定のチャットが出した変更の案です。ここで承認するまで、設定は変わりません。下の値は action が今の設定から作ったもので、チャットの文ではありません。",
  ],
  item: ["Setting", "項目"],
  before: ["Now", "今"],
  after: ["After", "変更後"],
  approve: ["Approve and change", "承認して変える"],
  reject: ["Dismiss", "やめる"],
  applied: ["Changed", "変更しました"],
  rejected: ["Dismissed. Nothing was changed", "やめました。設定は変えていません"],
  expired: ["This change expired 10 minutes after it was proposed. Nothing was changed", "案を出してから10分が過ぎたので、無効になりました。設定は変えていません"],
  failed: ["Not changed", "変更できませんでした"],
  back: ["Back to the action page", "action の画面に戻る"],
  tool: ["Tool {tool} of the MCP server {server}", "MCP のサーバ {server} の道具 {tool}"],
  runs: ["API runs may use the MCP server {server}", "API の run が MCP のサーバ {server} を使う"],
  allowed: ["Allowed", "許す"],
  not_allowed: ["Not allowed", "許さない"],
} as const;

export const TABLES = { ERRORS, HTML, LINK, SCRIPT, CHAT, UNIT, READ, CHANGE };

export type Code = keyof typeof ERRORS;
type Vars<S> = S extends `${string}{${infer P}}${infer R}` ? P | Vars<R> : never;
export type Arg = string | number | Msg;
/** 訳す前の文。args には別の Msg も入る（「起動に失敗しました: {reason}」の reason など） */
export type Msg = { code: Code; args?: { [k: string]: Arg } };
export type Text = string | Msg;

type ArgsOf<C extends Code> = Vars<(typeof ERRORS)[C][0]>;
/** 文を作る。差し込む値が足りないと型で落ちる。外の道具の文が入ることがあるので、値はここで伏せる */
export function msg<C extends Code>(code: C, ...rest: [ArgsOf<C>] extends [never] ? [] : [args: Record<ArgsOf<C>, Arg>]): Msg {
  const args = rest[0] as Record<string, Arg> | undefined;
  if (!args) return { code };
  return { code, args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "string" ? redact(v) : v])) };
}

const at = (lang: Lang) => (lang === "ja" ? 1 : 0);

export function render(t: Text, lang: Lang): string {
  if (typeof t === "string") return t;
  const pair: Pair | undefined = ERRORS[t.code];
  // 新しい版が保存した code を、戻した古い版が読んだとき
  if (!pair) return String(t.code);
  return pair[at(lang)].replace(/\{(\w+)\}/g, (all, k: string) => {
    const v = t.args?.[k];
    return v === undefined ? all : typeof v === "object" ? render(v, lang) : String(v);
  });
}

/** Accept-Language で一番に望まれているのが日本語なら ja。ほかは、ヘッダーが無いときも含めて en */
export function pickLang(header: string | null | undefined): Lang {
  let best = { tag: "", q: 0 };
  for (const part of (header ?? "").split(",")) {
    const [tag, ...params] = part.trim().split(";");
    const given = params.map((p) => /^\s*q=([0-9.]+)\s*$/i.exec(p)?.[1]).find(Boolean);
    const q = given === undefined ? 1 : Number(given);
    if (tag && q > best.q) best = { tag, q };
  }
  return /^ja(-|$)/i.test(best.tag.trim()) ? "ja" : "en";
}

/** 機械が読む名前。前置きや後書きを足しただけの文では、中の理由のほうを返す */
export function codeOf(t: Text): Code {
  if (typeof t === "string") return "internal_error";
  const inner = t.args?.reason;
  return (t.code === "about_repo" || t.code === "github_token_not_saved") && inner !== undefined && typeof inner !== "number" ? codeOf(inner) : t.code;
}

/** API のエラーの応答。error は人が読む文、code は機械が読む名前 */
export const errorBody = (t: Text, lang: Lang) => ({ error: render(t, lang), code: codeOf(t) });

/** 画面に出してよい文を持つエラー。message は英語で、ログに出す */
export class AppError extends Error {
  constructor(readonly msg: Msg) {
    super(render(msg, "en"));
  }
}

/** 捕まえたエラーを、保存するか画面に出す文にする。AppError でなければ、文をそのまま使う */
export const textOf = (e: unknown): Text => (e instanceof AppError ? e.msg : redact(e instanceof Error ? e.message : String(e)).slice(0, 500));

export const html = (key: keyof typeof HTML, lang: Lang): string => HTML[key][at(lang)];
export const linkText = (key: keyof typeof LINK, lang: Lang, repo: string): string => LINK[key][at(lang)].replaceAll("{repo}", () => repo);
export const changeText = (lang: Lang) => Object.fromEntries(Object.entries(CHANGE).map(([k, v]) => [k, v[at(lang)]])) as Record<keyof typeof CHANGE, string>;
export const chatText = (lang: Lang): Record<string, string> => Object.fromEntries(Object.entries(CHAT).map(([k, v]) => [k, v[at(lang)]]));
export const scriptText = (lang: Lang): Record<string, string> => Object.fromEntries(Object.entries(SCRIPT).map(([k, v]) => [k, v[at(lang)]]));
export const unitText = (lang: Lang) => Object.fromEntries(Object.entries(UNIT).map(([k, v]) => [k, v[at(lang)]])) as Record<keyof typeof UNIT, string>;
export const readText = (lang: Lang) => Object.fromEntries(Object.entries(READ).map(([k, v]) => [k, v[at(lang)]])) as Record<keyof typeof READ, string>;
