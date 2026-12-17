#!/usr/bin/env bash
# The off-machine side of the encrypted backup (OFFSITE-BACKUP-001). Runs on a
# Mac that is not the host.
#
#   scripts/ops/offsite-copy.sh init --source USER@HOST [--dir REMOTE_DIR]
#   scripts/ops/offsite-copy.sh pull                  fetch, verify, prune, judge age
#   scripts/ops/offsite-copy.sh rehearse [--bundle FILE] [--migrate-image IMAGE]
#   scripts/ops/offsite-copy.sh install | uninstall   hourly LaunchAgent for pull
#
# init makes the key pair. The private key goes from openssl straight into this
# user's login keychain (item "taktic-offsite-backup") and is never written to
# a file or printed; the certificate goes to the host. Losing the key makes
# every bundle unreadable, so keep a second copy in a password manager:
#
#   security find-generic-password -s taktic-offsite-backup -w | pbcopy
#
# pull fetches what is missing over the ssh access that already exists, keeps a
# bundle only if its checksum matches, and fails — with a notification on this
# Mac, at most one a day — when the newest bundle here is older than
# $TAKTIC_OFFSITE_MAX_AGE_HOURS (36). That one judgement covers every way the
# chain can break: a failed dump, a stopped Docker, a host that is off.
# Kept: the newest 30, and the first of each month for 12 months.
#
# rehearse decrypts one bundle into a 0700 temporary directory, checks every
# part against the checksum taken at backup time, restores it with
# restore-rehearsal.sh (an isolated throwaway PostgreSQL) and appends the
# result to rehearsals.log. Nothing decrypted is left behind.

# shellcheck source=scripts/ops/lib.sh
source "$(dirname "$0")/lib.sh"

copy_dir="${TAKTIC_OFFSITE_DIR:-$HOME/Backups/taktic-offsite}"
config="$copy_dir/source"
max_age_hours="${TAKTIC_OFFSITE_MAX_AGE_HOURS:-36}"
keep_newest=30
keep_months=12
key_item=taktic-offsite-backup
agent_label=com.taktick.offsite-copy
agent_plist="$HOME/Library/LaunchAgents/$agent_label.plist"
bundle_pattern='^taktic-offsite-[0-9]{8}T[0-9]{6}Z\.tar\.cms$'

command="${1:-}"
[ "$#" -eq 0 ] || shift

remote() { ssh -o BatchMode=yes -o ConnectTimeout=15 "$source_host" "$@" </dev/null; }

read_config() {
  [ -f "$config" ] || die "not set up: run offsite-copy.sh init --source USER@HOST"
  source_host="$(sed -n 's/^host=//p' "$config")"
  source_dir="$(sed -n 's/^dir=//p' "$config")"
  expected_recipient="$(sed -n 's/^recipient_sha256=//p' "$config")"
}

local_bundles() { find "$copy_dir" -maxdepth 1 -type f | sed 's|.*/||' | grep -E "$bundle_pattern" | sort -r || true; }

read_key() { security find-generic-password -s "$key_item" -w; }

init() {
  source_host="" source_dir="Backups/taktic/offsite"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --source) source_host="${2:?--source needs USER@HOST}"; shift 2 ;;
      --dir) source_dir="${2:?--dir needs a directory}"; shift 2 ;;
      *) die "unknown argument: $1" ;;
    esac
  done
  case "$source_host" in '' | -* | *[!A-Za-z0-9@._-]*) die "--source needs USER@HOST" ;; esac
  case "$source_dir" in -* | *[!A-Za-z0-9/._-]*) die "--dir may contain only letters, digits and / . _ -" ;; esac
  require_cmd openssl security ssh
  mkdir -p "$copy_dir" && chmod 700 "$copy_dir"

  if read_key >/dev/null 2>&1; then
    [ -f "$copy_dir/recipient.pem" ] || die "the key exists but $copy_dir/recipient.pem does not; restore it, do not make a new key"
    log "the key already exists; kept"
  else
    key="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -outform DER 2>/dev/null | base64 | tr -d '\n')"
    openssl req -x509 -new -key <(printf '%s' "$key" | base64 -d | openssl pkey -inform DER) \
      -days 36500 -subj "/CN=taktic-offsite-backup" -out "$copy_dir/recipient.pem"
    # Through stdin: an argument would be visible in the process list.
    printf 'add-generic-password -a taktic -s %s -w %s\n' "$key_item" "$key" | security -i >/dev/null
    [ "$(read_key)" = "$key" ] || die "the keychain did not keep the key"
    unset key
  fi
  ssh -o BatchMode=yes "$source_host" "umask 077; mkdir -p '$source_dir' && cat > '$source_dir/recipient.pem'" <"$copy_dir/recipient.pem"
  {
    echo "host=$source_host"
    echo "dir=$source_dir"
    echo "recipient_sha256=$(openssl x509 -in "$copy_dir/recipient.pem" -noout -fingerprint -sha256 | sed 's/.*=//; s/://g')"
  } >"$config"
  log "ready; keep a second copy of the key (see --help)"
}

fetch_new() {
  local names name part
  names="$(remote "ls '$source_dir'")" || { warn "the host cannot be reached"; return 1; }
  for name in $(printf '%s\n' "$names" | grep -E "$bundle_pattern" | sort -r | head -n "$keep_newest"); do
    [ ! -f "$copy_dir/$name" ] || continue
    for part in .manifest .sha256 ''; do
      remote "cat '$source_dir/$name$part'" >"$copy_dir/.incoming$part" || { warn "$name: transfer failed"; return 1; }
    done
    if [ "$(awk '{print $1}' "$copy_dir/.incoming.sha256")" != "$(sha256_of "$copy_dir/.incoming")" ]; then
      warn "$name: checksum mismatch, not kept"
      return 1
    fi
    if ! grep -qx "recipient_sha256=$expected_recipient" "$copy_dir/.incoming.manifest"; then
      warn "$name: encrypted for another key, not kept"
      return 1
    fi
    mv "$copy_dir/.incoming.manifest" "$copy_dir/$name.manifest"
    mv "$copy_dir/.incoming.sha256" "$copy_dir/$name.sha256"
    mv "$copy_dir/.incoming" "$copy_dir/$name"
    log "fetched: $name ($(file_size "$copy_dir/$name") bytes, sha256 OK)"
  done
}

# Names newest first on stdin, the ones to delete on stdout.
beyond_retention() {
  awk -v newest="$keep_newest" -v months="$keep_months" '
    { name[NR] = $0; month = substr($0, 16, 6); if (!(month in first)) order[++count] = month; first[month] = NR }
    END {
      for (i = 1; i <= count && i <= months; i++) keep[first[order[i]]] = 1
      for (i = newest + 1; i <= NR; i++) if (!(i in keep)) print name[i]
    }'
}

prune() {
  local name
  local_bundles | beyond_retention | while IFS= read -r name; do
    rm -f "${copy_dir:?}/${name:?}" "${copy_dir:?}/${name:?}.sha256" "${copy_dir:?}/${name:?}.manifest"
    log "pruned: $name"
  done
}

# Hours since the UTC stamp in a bundle's name.
bundle_age_hours() {
  local stamp="${1#taktic-offsite-}" taken
  stamp="${stamp%%Z*}"
  taken="$(TZ=UTC0 date -j -f %Y%m%dT%H%M%S "$stamp" +%s 2>/dev/null \
    || date -u -d "${stamp:0:8} ${stamp:9:2}:${stamp:11:2}:${stamp:13:2}" +%s)"
  echo $((($(date +%s) - taken) / 3600))
}

complain() {
  local today
  warn "$1"
  today="$(date +%Y-%m-%d)"
  if [ "$(cat "$copy_dir/.last-alert" 2>/dev/null || true)" != "$today" ] && command -v osascript >/dev/null 2>&1; then
    osascript -e "display notification \"$1\" with title \"TakTick yedek\"" >/dev/null 2>&1 || true
    echo "$today" >"$copy_dir/.last-alert"
  fi
}

pull() {
  local failed=0 newest age
  read_config
  require_cmd ssh awk
  trap 'rm -f "${copy_dir:?}/.incoming" "${copy_dir:?}/.incoming.sha256" "${copy_dir:?}/.incoming.manifest"' EXIT
  fetch_new || failed=1
  newest="$(local_bundles | head -n 1)"
  if [ -z "$newest" ]; then
    complain "Bu Mac'te hiç yedek yok."
    exit 1
  fi
  age="$(bundle_age_hours "$newest")"
  if [ "$age" -ge "$max_age_hours" ]; then
    complain "Son yedek $age saat önce alındı; beklenen en fazla $max_age_hours."
    exit 1
  fi
  # Only with a fresh bundle here: a broken chain never deletes a copy.
  prune
  rm -f "${copy_dir:?}/.last-alert"
  log "newest: $newest ($age h old); $(local_bundles | grep -c .) bundle(s) here"
  return "$failed"
}

rehearse() {
  local image=""
  bundle="" result=FAIL
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --bundle) bundle="${2:?--bundle needs a file}"; shift 2 ;;
      --migrate-image) image="${2:?--migrate-image needs an image}"; shift 2 ;;
      *) die "unknown argument: $1" ;;
    esac
  done
  require_cmd docker openssl security tar
  if [ -z "$bundle" ]; then bundle="$copy_dir/$(local_bundles | head -n 1)"; fi
  [ -f "$bundle" ] || die "no bundle to rehearse"
  started="$(_ts)"
  work="$(mktemp -d "${TMPDIR:-/tmp}/taktic-rehearse.XXXXXX")"
  trap 'rm -rf "${work:?}"; printf "%s  %s  %s\n" "$started" "$result" "$(basename "$bundle")" >>"$copy_dir/rehearsals.log"' EXIT

  step "Decrypting $(basename "$bundle")"
  [ "$(awk '{print $1}' "$bundle.sha256")" = "$(sha256_of "$bundle")" ] || die "the bundle does not match its checksum"
  mkdir "$work/bundle"
  openssl cms -decrypt -binary -inform DER -in "$bundle" -inkey <(read_key | base64 -d | openssl pkey -inform DER) \
    | tar -xf - -C "$work/bundle" || die "the bundle cannot be decrypted with the key in this keychain"
  grep -q '^[A-Z]' "$work/bundle/config/env" || die "the bundle carries no configuration"
  log "configuration: $(grep -c '^[A-Z][A-Z0-9_]*=' "$work/bundle/config/env") keys (not shown)"

  set -- --db-dump "$(find "$work/bundle/db" -name '*.dump')" --uploads-archive "$(find "$work/bundle/uploads" -name '*.tar.gz')"
  if [ -n "$image" ]; then set -- "$@" --migrate-image "$image"; fi
  bash "$OPS_DIR/restore-rehearsal.sh" "$@"
  result=PASS
  log "rehearsal passed; recorded in $copy_dir/rehearsals.log"
}

case "$command" in
  init) init "$@" ;;
  pull) pull ;;
  rehearse) rehearse "$@" ;;
  install)
    read_config
    install_launch_agent "$agent_label" "$agent_plist" "$copy_dir/agent.log" \
      "<key>StartInterval</key><integer>3600</integer><key>RunAtLoad</key><true/>" \
      "$OPS_DIR/offsite-copy.sh" pull
    ;;
  uninstall) uninstall_launch_agent "$agent_label" "$agent_plist" ;;
  -h | --help) sed -n '2,28p' "$0" ;;
  *) die "usage: offsite-copy.sh init --source USER@HOST | pull | rehearse | install | uninstall" ;;
esac
