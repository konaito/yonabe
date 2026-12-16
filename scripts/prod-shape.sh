# 本番（Cloudflare）のコンテナと同じ権限の形を、手元の Docker で作る部品。台本が source して使う。
# 本番では、node で動かす exec も次の20個の capability を持ち（CapAmb 00000000abac35fb）、Seccomp は 0 で、/proc を載せ替えられる（docs/09）。
# 手元の Docker は、node の exec に capability を持たせない。この形を作らないと、本番だけで落ちるもの（#24）が見えない
PROD_CAPS=chown,dac_override,fowner,fsetid,kill,setgid,setuid,setpcap,net_bind_service,net_admin,net_raw,sys_chroot,sys_ptrace,sys_admin,sys_nice,sys_resource,sys_time,mknod,audit_write,setfcap
PROD_RUN=(--security-opt seccomp=unconfined --security-opt systempaths=unconfined --cap-drop ALL)
for _c in ${PROD_CAPS//,/ }; do PROD_RUN+=(--cap-add "$_c"); done
# prod_exec [docker exec の引数...] <コンテナ> <命令...>: Worker の exec と同じく、capability を持った node で動かす
prod_exec() {
  local opts=()
  while [[ "$1" == -* ]]; do
    case "$1" in
      -i|-d) opts+=("$1"); shift ;;
      *) opts+=("$1" "$2"); shift 2 ;;
    esac
  done
  local c=$1 caps="+${PROD_CAPS//,/,+}"
  shift
  docker exec ${opts[@]+"${opts[@]}"} -u root "$c" \
    setpriv --reuid=node --regid=node --init-groups --inh-caps="$caps" --ambient-caps="$caps" env HOME=/home/node "$@"
}
