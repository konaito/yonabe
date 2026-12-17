# 台本の後始末と終了コードの決まり。後始末は trap でなく on_exit で登録し、成功で抜けるところは exit 0 でなく finish を呼ぶ。
# macOS の /bin/bash 3.2 は、set -eu の台本が未定義の変数で止まると、$? を直前のコマンドの値のまま EXIT の trap を流し、
# trap の最後のコマンドの終了コードで終わる。最後まで流れて終わったときと $? では見分けられないので、
# finish を通らずに 0 で終わったら 1 にする（#60）
ON_EXIT_CLEANUP=; ON_EXIT_FINISHED=
on_exit() { ON_EXIT_CLEANUP=$1; trap __on_exit EXIT; }
finish() { ON_EXIT_FINISHED=1; exit "${1:-0}"; }
__on_exit() {
  local code=$?
  set +u
  eval "$ON_EXIT_CLEANUP"
  if [ "$code" = 0 ] && [ -z "$ON_EXIT_FINISHED" ]; then
    echo "finish を通らずに終わった（set -u の未定義の変数で止まったなど）。終了コードを 1 にする" >&2
    code=1
  fi
  exit "$code"
}
