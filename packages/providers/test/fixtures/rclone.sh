#!/bin/sh
# An rclone stand-in that keeps the remote in a folder, named by the test through the host setting.
root="$RCLONE_CONFIG_DEST_HOST"
for last; do :; done
file="$root/${last#DEST:}"
case " $* " in
*" obscure "*) printf 'obscured-%s' "$(cat)" ;;
*" rcat "*)
	[ "$RCLONE_CONFIG_DEST_PASS" = "obscured-hunter2" ] || { cat >/dev/null; echo "auth failed" >&2; exit 1; }
	mkdir -p "$(dirname "$file")" && cat >"$file" ;;
*" cat "*) cat "$file" ;;
*" deletefile "*) rm "$file" ;;
*" lsjson "*)
	[ -d "$file" ] || exit 3
	cd "$file" && find . -type f | sed 's|^\./||' | awk 'BEGIN{printf "["} {printf "%s{\"Path\":\"%s\",\"Size\":1,\"ModTime\":\"2026-01-01T00:00:00Z\"}", (NR>1?",":""), $0} END{printf "]"}' ;;
*) echo "unexpected: $*" >&2; exit 9 ;;
esac
