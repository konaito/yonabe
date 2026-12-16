# ログインと拒否

## Sub-features
- Cloudflare Access の One-time PIN でポリシーの人だけが入る
- Worker が JWT をもう一度検証する。画面のアプリのサービストークンで通れるのは `/__void/` だけ（`/api/runs` は `runs-api.md`、`/api/mcp` は `mcp.md`）
- 別のサイトからの書き込みと WebSocket を断る

## How to get to it (user POV)
`yonabe.config.json` から決まる URL を開く。ログインしていなければ Access の画面に移る。

## Driving it with scripts/cloud.sh
- `bun run check` を流す。全部の行が `ok` で、終了コードが 0
- `scripts/cloud.sh login` の後、`scripts/cloud.sh open` が `ok` を出す

## Gotchas
- PIN のメールは `noreply@notify.cloudflare.com` から届く。`gog` の既定のアカウントが、ログインする email と同じでないと読めない
- 手元の `DEV_NO_AUTH=1` は Access を通らない。手元で通っても、この機能を確かめたことにならない
