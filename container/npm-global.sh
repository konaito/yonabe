# npm i -g の入れ先（/usr/local/etc/npmrc の prefix）を PATH に足す。start-t3.sh と、ログインシェル（/etc/profile は PATH を作り直す）が読む。
# gh と git のラッパー、claude、codex、agy の本体より先に見つからないよう、最後に足す
case ":$PATH:" in
  *:/home/node/.npm-global/bin:*) ;;
  *) export PATH="$PATH:/home/node/.npm-global/bin" ;;
esac
