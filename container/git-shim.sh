#!/bin/sh
# git のラッパー（/usr/local/bin/git。本物は /usr/bin/git）。コンテナの中の AI（/opt/agent-cloud/agent-context.sh で見分ける）が、
# action の pre-push を通らずに push するのを止める（--no-verify、core.hooksPath の上書き、send-pack、それらを包む alias）。
# 中身は hooks/guard.mjs の git の検査。本人が t3 の画面のボタンで動かす git は、今までどおり通す。
# t3 は git を何度も呼ぶ。見分けは /proc をたどって遅いので、push と、知らないサブコマンド（alias かもしれない）の
# ときだけ見分け、ほかは fork せずに本物へ渡す。git が中で呼ぶ git（/usr/lib/git-core/git）と、本物の直呼びは、ここを通らない（docs/09）
KNOWN="|add|am|annotate|apply|archive|bisect|blame|branch|bugreport|bundle|cat-file|check-attr|check-ignore|\
check-mailmap|check-ref-format|checkout|checkout--worker|checkout-index|cherry|cherry-pick|clean|clone|column|\
commit|commit-graph|commit-tree|config|count-objects|credential|credential-cache|credential-cache--daemon|\
credential-store|daemon|describe|diagnose|diff|diff-files|diff-index|diff-tree|difftool|difftool--helper|\
fast-export|fast-import|fetch|fetch-pack|filter-branch|fmt-merge-msg|for-each-ref|for-each-repo|format-patch|\
fsck|fsck-objects|fsmonitor--daemon|gc|get-tar-commit-id|grep|hash-object|help|hook|http-backend|http-fetch|\
imap-send|index-pack|init|init-db|instaweb|interpret-trailers|log|ls-files|ls-remote|ls-tree|mailinfo|\
mailsplit|maintenance|merge|merge-base|merge-file|merge-index|merge-octopus|merge-one-file|merge-ours|\
merge-recursive|merge-recursive-ours|merge-recursive-theirs|merge-resolve|merge-subtree|merge-tree|mergetool|\
mktag|mktree|multi-pack-index|mv|name-rev|notes|pack-objects|pack-redundant|pack-refs|patch-id|pickaxe|prune|\
prune-packed|pull|quiltimport|range-diff|read-tree|rebase|receive-pack|reflog|refs|remote|repack|replace|\
replay|request-pull|rerere|reset|restore|rev-list|rev-parse|revert|rm|sh-i18n--envsubst|shell|shortlog|show|\
show-branch|show-index|show-ref|sparse-checkout|stage|stash|status|stripspace|submodule|submodule--helper|\
subtree|switch|symbolic-ref|tag|unpack-file|unpack-objects|update-index|update-ref|update-server-info|\
upload-archive|upload-archive--writer|upload-pack|var|verify-commit|verify-pack|verify-tag|version|\
web--browse|whatchanged|worktree|write-tree|"
sub=""
skip=""
for a do
  if [ -n "$skip" ]; then
    skip=""
    continue
  fi
  case "$a" in
    -C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--attr-source) skip=1 ;;
    -*) ;;
    *) sub=$a; break ;;
  esac
done
case "$KNOWN" in
  *"|$sub|"*) exec /usr/bin/git "$@" ;;
esac
[ -n "$sub" ] || exec /usr/bin/git "$@"
. /opt/agent-cloud/agent-context.sh
agent_context
[ "$AGENT" = 1 ] || exec /usr/bin/git "$@"
node /opt/agent-cloud/hooks/guard.mjs git "$@" || exit 2
exec /usr/bin/git "$@"
