#!/bin/sh
# sandbox-shim のラッパー（/usr/local/bin/sandbox-shim。本物は /usr/local/libexec/sandbox-shim）。
# Void の files.readFile と files.writeFile は、lib/container.ts の run() を通らず、このパスを exec で直に起こす。Cloudflare の exec は
# node でも root と同じ capability を持つので、会話が /tmp/agent-cloud の下を symlink に替えると、root の持ち物に書けてしまう（docs/03）
exec setpriv --inh-caps=-all --ambient-caps=-all --no-new-privs /usr/local/libexec/sandbox-shim "$@"
