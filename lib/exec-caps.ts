// Worker がコンテナで流すコマンドの capability を決める（docs/03 の「Workerのコマンドからcapabilityを外す」）。
// Cloudflare の exec は、node の利用者でも20個の capability を持つ。外す処理をイメージの台本に置くと、イメージを替える前から
// 動いているコンテナで Worker の命令が全部落ち、止める前の保存もできない。なので、どのイメージにもある setpriv を Worker から渡す

/**
 * 値を渡すか受け取る exec に残す、害の無い capability。1つでも持っていると、カーネルは、持たない会話の側に
 * environ、メモリ、fd を読ませない（ptrace_may_access）。同じものを持つ exec どうしは読めるので、会話が書き換えられる
 * コードを動かす exec には、ほかと違うものを残す
 */
const KEEP = {
  /** Worker が環境変数で渡す値。会話が書けるコードを動かさない命令だけに使う */
  values: ["net_bind_service", "10"],
  /** t3 の CLI が標準出力に出すトークン。t3 は会話が書ける ~/.t3/runtime から動く */
  t3Token: ["audit_write", "29"],
} as const;
export type Hide = keyof typeof KEEP;

const DROP = ["setpriv", "--inh-caps=-all", "--ambient-caps=-all", "--no-new-privs"];
/** 手元の Docker の exec は capability を持たず、足すと失敗する。持っているときだけ残す */
const DROP_BUT_ONE = `c=-all
while read -r k v; do [ "$k" != CapPrm: ] || [ $((0x$v >> $2 & 1)) = 0 ] || c="-all,+$1"; done < /proc/self/status
shift 2
exec setpriv --inh-caps="$c" --ambient-caps="$c" --no-new-privs "$@"`;

export const dropCaps = (argv: string[], hide?: Hide): string[] => (hide ? ["sh", "-c", DROP_BUT_ONE, "sh", ...KEEP[hide], ...argv] : [...DROP, ...argv]);
