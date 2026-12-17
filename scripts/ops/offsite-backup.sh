#!/usr/bin/env bash
# Encrypted backup bundles on the host that runs the stack (OFFSITE-BACKUP-001).
#
#   scripts/ops/offsite-backup.sh run                 one bundle, then prune
#   scripts/ops/offsite-backup.sh install [--at H:MM] nightly LaunchAgent (default 3:30)
#   scripts/ops/offsite-backup.sh uninstall
#
# A bundle is everything a restore on an empty machine needs: the database
# dump, the uploads archive (both by backup-db.sh / backup-uploads.sh, with
# their manifests) and the host's .env — without its keys parts of the restored
# database cannot be read. It is encrypted before it is given its name:
#
#   DIR/taktic-offsite-<UTC>.tar.cms            CMS, AES-256, RSA-OAEP recipient
#   DIR/taktic-offsite-<UTC>.tar.cms.sha256     "<hex>  <file>"
#   DIR/taktic-offsite-<UTC>.tar.cms.manifest   key=value, no secret
#
# DIR is $TAKTIC_BACKUP_DIR/offsite. This host holds only the recipient's
# certificate (DIR/recipient.pem, placed there by offsite-copy.sh init): it can
# write bundles and cannot read them. offsite-copy.sh, on another machine,
# fetches them, notices when they stop coming, and rehearses the restore.
#
# Only bundles are ever deleted, the newest $TAKTIC_OFFSITE_KEEP (14) stay.
# The unencrypted parts live in a 0700 work directory that is removed on exit.

# shellcheck source=scripts/ops/lib.sh
source "$(dirname "$0")/lib.sh"

out_dir="$BACKUP_ROOT/offsite"
recipient="$out_dir/recipient.pem"
keep="${TAKTIC_OFFSITE_KEEP:-14}"
agent_label=com.taktick.offsite-backup
agent_plist="$HOME/Library/LaunchAgents/$agent_label.plist"

command="${1:-}"
[ "$#" -eq 0 ] || shift

bundles() {
  find "$out_dir" -maxdepth 1 -type f | sed 's|.*/||' | grep -E '^taktic-offsite-[0-9]{8}T[0-9]{6}Z\.tar\.cms$' || true
}

run_backup() {
  require_cmd docker openssl tar awk
  case "$keep" in '' | *[!0-9]* | 0) die "TAKTIC_OFFSITE_KEEP must be a positive number" ;; esac
  [ -f "$recipient" ] || die "no recipient certificate at $recipient — run offsite-copy.sh init on the other machine"
  fingerprint="$(openssl x509 -in "$recipient" -noout -fingerprint -sha256 | sed 's/.*=//; s/://g')" \
    || die "the recipient certificate cannot be read"
  env_file="$REPO_ROOT/.env"
  [ -f "$env_file" ] || die "no $env_file: a bundle without it could not be restored"

  lock="$out_dir/.lock"
  mkdir "$lock" 2>/dev/null || die "another run holds $lock (remove it if no run is active)"
  trap 'rmdir "${lock:?}"' EXIT
  work="$(mktemp -d "$out_dir/.work.XXXXXX")"
  name="taktic-offsite-$(date -u +%Y%m%dT%H%M%SZ).tar.cms"
  final="$out_dir/$name"
  trap 'rm -rf "${work:?}"; rm -f "${final:?}.partial"; rmdir "${lock:?}"' EXIT
  [ ! -e "$final" ] || die "refusing to overwrite $final"

  dump="$(bash "$OPS_DIR/backup-db.sh" --label offsite --out "$work/bundle/db" | sed -n 's/^BACKUP_FILE=//p')"
  [ -f "$dump" ] || die "the database backup did not finish"
  archive="$(bash "$OPS_DIR/backup-uploads.sh" --label offsite --allow-empty --out "$work/bundle/uploads" | sed -n 's/^UPLOADS_ARCHIVE=//p')"
  [ -f "$archive" ] || die "the uploads backup did not finish"
  mkdir "$work/bundle/config"
  cp "$env_file" "$work/bundle/config/env"

  step "Encrypting"
  tar -cf - -C "$work/bundle" db uploads config \
    | openssl cms -encrypt -binary -stream -outform DER -aes-256-cbc \
      -recip "$recipient" -keyopt rsa_padding_mode:oaep -out "$final.partial"
  [ "$(file_size "$final.partial")" -gt "$(file_size "$dump")" ] || die "the encrypted bundle is smaller than the dump in it"

  sha="$(sha256_of "$final.partial")"
  {
    echo "kind=taktic-offsite-bundle"
    echo "file=$name"
    echo "created_at=$(_ts)"
    echo "size_bytes=$(file_size "$final.partial")"
    echo "sha256=$sha"
    echo "recipient_sha256=$fingerprint"
    grep -E '^(migrations_applied|last_migration|public_tables|repo_head)=' "$dump.manifest"
  } >"$final.manifest"
  printf '%s  %s\n' "$sha" "$name" >"$final.sha256"
  # Last: a reader that sees the bundle's name sees a finished bundle.
  mv "$final.partial" "$final"
  log "bundle: $final ($(file_size "$final") bytes)"

  bundles | sort -r | tail -n "+$((keep + 1))" | while IFS= read -r old; do
    rm -f "${out_dir:?}/${old:?}" "${out_dir:?}/${old:?}.sha256" "${out_dir:?}/${old:?}.manifest"
    log "pruned: $old"
  done
  echo "OFFSITE_BUNDLE=$final"
}

install_agent() {
  local at="3:30" hour minute
  if [ "${1:-}" = --at ]; then at="${2:?--at needs H:MM}"; fi
  [[ "$at" =~ ^([0-9]{1,2}):([0-9]{2})$ ]] || die "--at needs H:MM"
  hour="$((10#${BASH_REMATCH[1]}))" minute="$((10#${BASH_REMATCH[2]}))"
  if [ "$hour" -gt 23 ] || [ "$minute" -gt 59 ]; then die "--at needs H:MM"; fi
  [ -f "$recipient" ] || die "no recipient certificate at $recipient"
  install_launch_agent "$agent_label" "$agent_plist" "$out_dir/agent.log" \
    "<key>StartCalendarInterval</key><dict><key>Hour</key><integer>$hour</integer><key>Minute</key><integer>$minute</integer></dict>" \
    "$OPS_DIR/offsite-backup.sh" run
}

case "$command" in
  run) run_backup ;;
  install) install_agent "$@" ;;
  uninstall) uninstall_launch_agent "$agent_label" "$agent_plist" ;;
  -h | --help) sed -n '2,24p' "$0" ;;
  *) die "usage: offsite-backup.sh run | install [--at H:MM] | uninstall" ;;
esac
