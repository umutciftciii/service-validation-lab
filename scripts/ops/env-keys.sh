#!/usr/bin/env bash
# What an env file defines, without its values: one line per key, the name and
# whether it is set or empty. This is the way to look at a host's .env.
#
#   env-keys.sh [--file PATH] [NAME ...]
#
# With names, only those are reported, and one that is not in the file reads
# "missing".
#
# Printing the file through a filter that hides known secret names is how a
# live bot token once reached a transcript: the filter knew KEY, SECRET and
# PASSWORD, and the variable ended in TOKEN. A list of what to hide is only
# ever as long as somebody's memory, so nothing here prints a value at all —
# not a length, not a prefix, not a line it could not read.
set -Eeuo pipefail

file="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/.env"
if [ "${1:-}" = --file ]; then
  [ $# -ge 2 ] || { echo "env-keys: --file needs a path" >&2; exit 2; }
  file="$2"
  shift 2
fi
case "${1:-}" in
  -*) echo "usage: env-keys.sh [--file PATH] [NAME ...]" >&2; exit 2 ;;
esac
[ -r "$file" ] || { echo "env-keys: cannot read $file" >&2; exit 1; }

# A name given on the command line is echoed back only if it is a name: a
# pasted NAME=value must not come out again.
for name in "$@"; do
  [[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "env-keys: names only, without a value" >&2; exit 2; }
done

awk -v wanted="$*" '
  /^[[:space:]]*(#|$)/ { next }
  {
    line = $0
    sub(/\r$/, "", line)
    if (!match(line, /^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=/)) { unread++; next }
    name = substr(line, 1, RLENGTH - 1)
    value = substr(line, RLENGTH + 1)
    sub(/^[[:space:]]*(export[[:space:]]+)?/, "", name)
    sub(/[[:space:]]+$/, "", name)
    gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
    if (!(name in state)) order[++count] = name
    # The last line wins, as it does for compose.
    state[name] = (value == "" || value == "\"\"" || value == "\047\047") ? "empty" : "set"
  }
  END {
    if (wanted != "") {
      count = split(wanted, order, " ")
    } else if (unread) {
      printf "env-keys: %d line(s) are not NAME=value\n", unread > "/dev/stderr"
    }
    for (i = 1; i <= count; i++) printf "%-8s %s\n", (order[i] in state) ? state[order[i]] : "missing", order[i]
  }
' "$file"
