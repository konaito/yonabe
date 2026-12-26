# MCP から run を使う

台本は `scripts/mcp.ts`。仕組みは `docs/06-mcp.md` にある。

## 前に要るもの

- ヘッダ方式: 画面の「API トークン」で作った値のファイル（`RUNS_TOKEN_FILE`）と、本番だけ、`/api/mcp` の Access アプリに入れたサービストークンのファイル（`MCP_ACCESS_FILE`、`{"client_id","client_secret"}`）。トークンを作るときの「許す repo」は必須で、セッションのある repo を1つだけ入れる。`*` にすると、絞りを確かめられない
- OAuth 方式: `scripts/cloud.sh login` で Access に入れること
- `create_run` を最後まで流すときは `runs-api.md` と同じ準備。課金されるので、つながるかを見るだけなら `list_runs` で足りる

## 手順

```sh
bun scripts/mcp.ts discover                                   # 401、resource_metadata、認可サーバ、登録の口、PKCE
export RUNS_TOKEN_FILE=… MCP_ACCESS_FILE=…                    # 手元は MCP_URL=http://localhost:5291 と RUNS_TOKEN_FILE だけ
bun scripts/mcp.ts tools
bun scripts/mcp.ts call list_runs '{"limit":3}'
bun scripts/mcp.ts call get_status                            # 読むだけ。コンテナを起こさない
bun scripts/mcp.ts call list_sessions '{"limit":3}'
bun scripts/mcp.ts call get_session '{"threadId":"<list_sessions の threadId>"}'
```

OAuth は、次の命令が出す `OPEN` の URL を、`cloud.sh login` と同じ agent-browser のセッションで開き、Access の同意の画面で「Allow」を押す。押した後のブラウザは手元の戻り先にいるので、画面の操作に戻るときは `scripts/cloud.sh open` を先に流す。

```sh
MCP_OAUTH_FILE=<worktree の外の一時ファイル> bun scripts/mcp.ts oauth
env -u RUNS_TOKEN_FILE -u MCP_ACCESS_FILE MCP_OAUTH_FILE=<同じファイル> bun scripts/mcp.ts call list_runs '{"limit":1}'
```

| 確かめること | 命令 | 終わったと言える状態 |
| --- | --- | --- |
| discovery | `discover` | 終了コード0。`resource` が `<host>/api/mcp`、PKCE が S256 |
| ヘッダ方式 | `call list_runs` | 終了コード0と `runs` |
| 読むだけの道具 | `call get_status`、`call list_sessions`、`call get_session` | どれも終了コード0。`get_status` の `container.phase` が `scripts/cloud.sh status` の `phase` と同じで、呼ぶ前後で変わらない。結果に `sk-ant-`、`ghp_`、`github_pat_`、`yon_`、`/home/node` が無い。無い `threadId` は終了コード1 |
| セッションの絞り | 許す repo を1つにしたトークンで `call list_sessions`。`scripts/cloud.sh history` から選んだ、範囲の外の `threadId` で `call get_session` | `total` が画面の履歴より少なく、`repos` が許した repo だけ。範囲の外は終了コード1と `api_token_out_of_scope` |
| 本物の Claude Code | 空のディレクトリで `claude mcp add --transport http …` と `claude mcp get action` | `✔ Connected` |
| OAuth | `oauth` の後の `call list_runs` | 終了コード0と `runs`。サービストークンと yon_ は使わない |
| 断り方 | `raw` を、値なし、サービストークンだけ、違う yon_ で流す | どれも 401 |

## 片付け

- `claude mcp remove action` で、設定に残った値を消す
- 画面の「API トークン」で試験のトークンを消し、`raw` が 401 になることを見る
- `MCP_OAUTH_FILE=… bun scripts/mcp.ts revoke` で取り消し、数秒おいて `raw` が 401 になることを見てから、ファイルを消す
