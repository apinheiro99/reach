#!/usr/bin/env bash
# Shared by every project, byte for byte.
# Tags the commit that passed staging as vYYYY.MM.NNNNNN and hands the tag to later jobs (release.env).
# Reuses an existing tag of this commit; retries when another pipeline takes the number.
set -euo pipefail
[ -z "${CI_SERVER_TLS_CA_FILE:-}" ] || export GIT_SSL_CAINFO="$CI_SERVER_TLS_CA_FILE"
url="https://gitlab-ci-token:${CI_JOB_TOKEN}@${CI_SERVER_HOST}/${CI_PROJECT_PATH}.git"
existing=$(git ls-remote --tags --refs "$url" 'v*' | sed -n "s|^$CI_COMMIT_SHA\trefs/tags/||p" | head -1)
if [ -n "$existing" ]; then echo "RELEASE_TAG=$existing" > release.env; echo "already tagged $existing"; exit 0; fi
month=$(date -u +%Y.%m)
for _ in 1 2 3; do
  last=$(git ls-remote --tags --refs "$url" "v$month.*" | sed 's|.*\.||' | sort | tail -1)
  tag=$(printf 'v%s.%06d' "$month" $((10#${last:-0} + 1)))
  if git push "$url" "$CI_COMMIT_SHA:refs/tags/$tag"; then echo "RELEASE_TAG=$tag" > release.env; echo "released $tag"; exit 0; fi
done
exit 1
