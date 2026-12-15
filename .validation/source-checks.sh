#!/usr/bin/env bash
# What every run proves about the snapshot itself, before its result counts:
#   1. the tree is the one its manifest (.validation/source.json) describes;
#   2. pull requests: the merge commit under test has exactly the head's tree, which is the
#      tree the merge gate compares with the source;
#   3. new commits carry GitHub noreply identities only;
#   4. gitleaks finds nothing in any commit on any branch.
set -euo pipefail
GITLEAKS_IMAGE=ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f

python3 -I .validation/export.py check-manifest

case "${EVENT:?}" in
  pull_request)
    tested="$(git rev-parse 'HEAD^{tree}')" head="$(git rev-parse "${HEAD_SHA:?}^{tree}")"
    if [ "$tested" != "$head" ]; then
      echo "::error::this run tests tree $tested, the pull request head has $head: update the branch"
      exit 1
    fi
    range=("${BASE_SHA:?}..$HEAD_SHA")
    ;;
  push) range=(-1 HEAD) ;;
  *) echo "::error::no rule for event $EVENT"; exit 1 ;;
esac

bad="$(git log --format='%h %ae %ce' "${range[@]}" |
  awk '{for (i = 2; i <= 3; i++) if ($i !~ /@users\.noreply\.github\.com$/ && $i != "noreply@github.com") print $1}' |
  sort -u)"
if [ -n "$bad" ]; then
  echo "::error::commits with a non-noreply author or committer e-mail: $(tr '\n' ' ' <<<"$bad")"
  exit 1
fi
echo "commit identities: noreply only"

# gitleaks exits 0 even when git failed under it, so its error lines and commit count decide too.
log="$(mktemp)"
docker run --rm --network none -v "$PWD:/repo:ro" "$GITLEAKS_IMAGE" \
  git /repo --config /repo/.validation/gitleaks.toml --no-banner --no-color --redact --verbose --exit-code 1 --log-opts="--all -m" 2>&1 | tee "$log"
scanned="$(sed -n 's/.* \([0-9][0-9]*\) commits scanned.*/\1/p' "$log")"
if [ "${scanned:-0}" -lt 1 ] || grep -q ' ERR ' "$log"; then
  echo "::error::gitleaks did not read the whole history (${scanned:-0} commits)"
  exit 1
fi
