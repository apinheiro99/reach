#!/usr/bin/env bash
# Tags the commit that passed staging with the build id of its release (vYYYY.MM.NNNNNN). Safe to retry.
set -euo pipefail
[ -z "${CI_SERVER_TLS_CA_FILE:-}" ] || export GIT_SSL_CAINFO="$CI_SERVER_TLS_CA_FILE"
url="https://gitlab-ci-token:${CI_JOB_TOKEN}@${CI_SERVER_HOST}/${CI_PROJECT_PATH}.git"
tag="v$(date -u -d "$CI_PIPELINE_CREATED_AT" +%Y.%m).$(printf '%06d' "$CI_PIPELINE_IID")"
current=$(git ls-remote --tags --refs "$url" "$tag" | cut -f1)
if [ "$current" = "$CI_COMMIT_SHA" ]; then echo "RELEASE_TAG=$tag" > release.env; echo "already tagged $tag"; exit 0; fi
git push "$url" "$CI_COMMIT_SHA:refs/tags/$tag"
echo "RELEASE_TAG=$tag" > release.env; echo "released $tag"
