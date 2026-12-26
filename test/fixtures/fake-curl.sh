#!/bin/bash
fail=""; url=""
for a in "$@"; do
  case "$a" in
    --*) ;;
    -*f*) fail=1 ;;
    http*) url=$a ;;
  esac
done
api() { case "$FAKE_CURL" in
  down) echo "curl: (7) Failed to connect" >&2; exit 7 ;;
  error) echo '{"error":"internal","code":"x"}' ;;
  *) echo "$1" ;;
esac; }
case "$url" in
  */action/api/mcp) api '{"servers":[],"calls":[]}' ;;
  */action/api/status) [ "$FAKE_CURL" = leak ] && api '{"phase":"running","note":"refresh-tok"}' || api '{"phase":"running"}' ;;
  */action)
    if [ "$FAKE_CURL" = page500 ]; then [ -n "$fail" ] && { echo "curl: (22) 500" >&2; exit 22; }; echo "<h1>500</h1>"; exit 0; fi
    echo "<main id=yonabe></main>" ;;
  *) echo "curl: (6) Could not resolve host" >&2; exit 6 ;;
esac
