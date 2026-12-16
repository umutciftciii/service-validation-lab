#!/usr/bin/env bash
# Rollback images on an external disk, so the host's internal disk only has to
# hold the running image set and the newest rollback set.
#
#   scripts/ops/archive-images.sh list    --dir <archive dir>
#   scripts/ops/archive-images.sh save    --dir <archive dir> <commit>
#   scripts/ops/archive-images.sh verify  --dir <archive dir> <commit>
#   scripts/ops/archive-images.sh restore --dir <archive dir> <commit>
#   scripts/ops/archive-images.sh rotate  --dir <archive dir> [--keep N] [--apply]
#
#   save     the four taktic-*:<commit> images as one `docker save` archive;
#            kept only once it has been read back and verified
#   verify   reads the archive back from the disk: every blob must hash to its
#            own name, every blob the four images name must be there, and the
#            image ids must be the recorded ones. Docker is not involved.
#   restore  verify, then `docker load`; each image must come back with the
#            id it was saved with
#   rotate   the plan: which sets stay in Docker and which go. With --apply
#            every set not yet archived is archived, then each set that no
#            container uses and that is not among the newest N (default 1) is
#            removed from Docker, after its archive has been verified again
#
# What it never does: touch an image that is not taktic-{api,web,admin,migrate}
# at a full 40-character commit, force a removal, remove an image a container
# (running or stopped) uses, delete an archive, write outside --dir, or store
# database dumps or .env. The images carry compiled code and public build
# values only, but an unencrypted disk is still readable by whoever holds it.
#
# --dir must already exist: a path under an unmounted disk stops here instead
# of filling the internal disk. Routine and recovery: docs/ops/deploy-runtime.md,
# "İmaj arşivi".

# shellcheck source=scripts/ops/lib.sh
source "$(dirname "$0")/lib.sh"

TARGETS="api web admin migrate"

command="${1:-}"
[ "$#" -eq 0 ] || shift
dir=""
commit=""
keep=1
apply=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir) dir="${2:?--dir needs a directory}"; shift 2 ;;
    --keep) keep="${2:?--keep needs a number}"; shift 2 ;;
    --apply) apply=1; shift ;;
    -*) die "unknown argument: $1" ;;
    *) [ -z "$commit" ] || die "only one commit expected"; commit="$1"; shift ;;
  esac
done
case "$command" in
  list | rotate) [ -z "$commit" ] || die "$command takes no commit" ;;
  save | verify | restore)
    # The full id, not a revision: an archive outlives the host's checkout.
    printf '%s' "$commit" | grep -qE '^[0-9a-f]{40}$' || die "$command needs a full 40-character commit"
    ;;
  -h | --help) sed -n '2,36p' "$0"; exit 0 ;;
  *) die "usage: archive-images.sh <list|save|verify|restore|rotate> --dir <archive dir> [...]" ;;
esac
# At least one rollback set stays loadable without the external disk.
printf '%s' "$keep" | grep -qE '^[1-9][0-9]?$' || die "--keep needs a number from 1 to 99"
[ -n "$dir" ] || die "--dir is required"
[ -d "$dir" ] || die "archive directory not found (is the disk mounted?): $dir"
[ -w "$dir" ] || die "archive directory is not writable: $dir"
dir="$(cd "$dir" && pwd)"
require_cmd tar awk grep

work=""
cleanup() { [ -z "$work" ] || rm -rf "$work"; }
trap cleanup EXIT

free_kb() { df -Pk "$1" | awk 'NR == 2 { print $4 }'; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true; }

# Commits with at least one taktic image in Docker.
docker_sets() {
  docker images --no-trunc --format '{{.Repository}}:{{.Tag}}' \
    | sed -nE 's/^taktic-(api|web|admin|migrate):([0-9a-f]{40})$/\2/p' | sort -u
}

# Commits whose images a container uses, running or stopped.
used_sets() {
  docker ps -a --no-trunc --format '{{.Image}}' \
    | sed -nE 's/^taktic-(api|web|admin|migrate):([0-9a-f]{40})$/\2/p' | sort -u
}

# Unpack set $1 from the archive disk next to it and check every byte of it.
verify_set() {
  local sha="$1" base="$dir/$1" target id path name count=0
  [ -f "$base/images.tar" ] && [ -f "$base/images.txt" ] || die "no archive of $sha in $dir"
  work="$(mktemp -d "$dir/.verify.XXXXXX")"
  tar -xf "$base/images.tar" -C "$work" || die "archive of $sha cannot be read"
  for path in "$work"/blobs/sha256/*; do
    name="${path##*/}"
    [ "$(sha256_of "$path")" = "$name" ] || die "archive of $sha is damaged: blob $name"
    count=$((count + 1))
  done
  # manifest.json names each image's config and layers by path.
  for path in $(grep -oE 'blobs/sha256/[0-9a-f]{64}' "$work/manifest.json" | sort -u); do
    [ -f "$work/$path" ] || die "archive of $sha is incomplete: $path"
  done
  for target in $TARGETS; do
    id="$(awk -v image="taktic-$target:$sha" '$1 == image { print $2 }' "$base/images.txt")"
    [ -n "$id" ] || die "archive of $sha does not record taktic-$target"
    grep -qF "\"taktic-$target:$sha\"" "$work/manifest.json" || die "archive of $sha does not carry taktic-$target"
    [ -f "$work/blobs/sha256/${id#sha256:}" ] || die "archive of $sha: taktic-$target is not the recorded image"
  done
  rm -rf "$work"
  work=""
  log "verified: $sha ($count blobs, $(file_size "$base/images.tar") bytes)"
}

save_set() {
  local sha="$1" target id need part="$dir/.partial-$1"
  if [ -d "$dir/$sha" ]; then
    verify_set "$sha"
    for target in $TARGETS; do
      id="$(image_id "taktic-$target:$sha")"
      [ -z "$id" ] || grep -qxF "taktic-$target:$sha $id" "$dir/$sha/images.txt" \
        || die "taktic-$target:$sha in Docker is not the archived image; move $dir/$sha away to archive it again"
    done
    log "already archived: $sha"
    return 0
  fi
  set --
  for target in $TARGETS; do
    [ -n "$(image_id "taktic-$target:$sha")" ] || die "taktic-$target:$sha is not in Docker; a set is archived whole"
    set -- "$@" "taktic-$target:$sha"
  done
  # The archive and the copy unpacked to verify it, with room to spare.
  need=$((6 * 1024 * 1024))
  [ "$(free_kb "$dir")" -gt "$need" ] || die "less than 6 GiB free in $dir"
  step "Archiving $sha"
  rm -rf "$part"
  mkdir "$part"
  docker save -o "$part/images.tar" "$@"
  for target in $TARGETS; do
    printf '%s %s\n' "taktic-$target:$sha" "$(image_id "taktic-$target:$sha")"
  done >"$part/images.txt"
  mv "$part" "$dir/$sha"
  # In a subshell, so a failed check can still take the set's name away again.
  if ! (trap cleanup EXIT; verify_set "$sha"); then
    mv "$dir/$sha" "$part"
    die "the new archive of $sha did not verify; left as $part, nothing was removed from Docker"
  fi
}

restore_set() {
  local sha="$1" image id
  verify_set "$sha"
  step "Loading $sha"
  docker load -i "$dir/$sha/images.tar" >&2
  while read -r image id; do
    [ "$(image_id "$image")" = "$id" ] || die "$image did not come back with id $id"
    log "restored: $image $id"
  done <"$dir/$sha/images.txt"
}

# Docker's sets no container uses, newest api image first.
spare_sets() {
  local sha used created
  used="$(used_sets)"
  for sha in $(docker_sets); do
    case " $(printf '%s' "$used" | tr '\n' ' ') " in *" $sha "*) continue ;; esac
    created="$(docker image inspect -f '{{.Created}}' "taktic-api:$sha" 2>/dev/null || echo 0)"
    printf '%s %s\n' "$created" "$sha"
  done | sort -r | awk '{ print $2 }'
}

rotate() {
  local sha target used spare go stay id
  used="$(used_sets)"
  [ -n "$used" ] || die "no container uses a taktic image; refusing to guess which set is current"
  spare="$(spare_sets)"
  stay="$(printf '%s\n' "$spare" | awk -v keep="$keep" 'NF && NR <= keep')"
  go="$(printf '%s\n' "$spare" | awk -v keep="$keep" 'NF && NR > keep')"
  for sha in $used; do log "in use, stays:      $sha"; done
  for sha in $stay; do log "rollback, stays:    $sha"; done
  for sha in $go; do log "leaves Docker:      $sha"; done
  [ -n "$go" ] || log "nothing to remove from Docker"
  if [ "$apply" -eq 0 ]; then
    log "plan only; run again with --apply"
    return 0
  fi
  # Everything is safe on the archive disk before anything is removed.
  for sha in $(docker_sets); do save_set "$sha"; done
  for sha in $go; do
    step "Removing $sha from Docker"
    for target in $TARGETS; do
      id="$(image_id "taktic-$target:$sha")"
      [ -n "$id" ] || continue
      # By name and without force: Docker itself refuses an image in use.
      docker image rm "taktic-$target:$sha" >/dev/null
    done
    log "removed from Docker; scripts/ops/archive-images.sh restore --dir '$dir' $sha brings it back"
  done
}

list_sets() {
  local path sha
  for path in "$dir"/*/images.tar; do
    [ -f "$path" ] || continue
    sha="$(basename "$(dirname "$path")")"
    printf '%s  %s bytes\n' "$sha" "$(file_size "$path")"
  done
}

case "$command" in
  list) list_sets ;;
  verify) verify_set "$commit" ;;
  save) require_cmd docker; save_set "$commit" ;;
  restore) require_cmd docker; restore_set "$commit" ;;
  rotate) require_cmd docker; rotate ;;
esac
