# Security

日本語: [SECURITY.ja.md](SECURITY.ja.md)

## Where to report

**Report it privately** if someone outside can exploit it now and it is not fixed yet. For example: opening the page, the API or T3 Code without signing in, or reading another person's saved key or token from outside.

1. Open the **Security and quality** tab of this repository on GitHub
2. Press **Report a vulnerability**

**Open an ordinary issue** for everything else: weaknesses that are already known, limits of the design, and problems that cannot be attacked from outside. The known ones are in the [Security](README.md#security) and [Limits](README.md#limits) sections of the README, and in the last sections of [docs/03-credentials.md](docs/03-credentials.md) and [docs/07-mcp-gateway.md](docs/07-mcp-gateway.md) (in Japanese).

If you cannot tell which one it is, report it privately.

## What to write

- The commit you are running, and whether it runs on Cloudflare or on your computer
- The steps, and what an attacker needs before starting
- What the attacker can read or do

Do not include live keys or tokens, email addresses, account IDs, or the domain of a real installation. Use `example.com` in examples. Test only on your own installation.

## After the fix

We publish what happened and how the attack worked, including for private reports.

Fixes go into `main`. To get them, follow [Update](README.md#update) in the README.
