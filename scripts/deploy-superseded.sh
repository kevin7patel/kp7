#!/usr/bin/env bash
# Prints "true" when gh-pages already holds an app build from a newer commit than this one.
# Every waiting deploy runs, and GitHub does not guarantee their order, so an older build could
# otherwise land last. Any doubt (no gh-pages, unknown commit) prints "false": publish as usual.
set -euo pipefail
sha="${1:?usage: deploy-superseded.sh <commit>}"
git fetch --quiet origin gh-pages 2>/dev/null || { echo false; exit 0; }
live="$(git log -1 --grep='^deploy app ' --format=%s FETCH_HEAD | awk '{print $3}')"
if [ -n "$live" ] && live="$(git rev-parse --quiet --verify "$live^{commit}")" \
  && [ "$live" != "$(git rev-parse "$sha")" ] && git merge-base --is-ancestor "$sha" "$live"; then
  echo true
else
  echo false
fi
