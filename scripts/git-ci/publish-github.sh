#!/usr/bin/env bash
# Publishes the tested commit and its release tag to GitHub. The key and the repository address come from
# protected CI/CD variables; nothing secret is tracked here.
set -euo pipefail
[ -z "${CI_SERVER_TLS_CA_FILE:-}" ] || export GIT_SSL_CAINFO="$CI_SERVER_TLS_CA_FILE"
: "${GITHUB_SSH_KEY_B64:?}" "${REACH_GITHUB_REPOSITORY:?}"
tag="v$(date -u -d "$CI_PIPELINE_CREATED_AT" +%Y.%m).$(printf '%06d' "$CI_PIPELINE_IID")"
key=$(mktemp)
trap 'rm -f "$key"' EXIT
echo "$GITHUB_SSH_KEY_B64" | base64 -d > "$key"
chmod 600 "$key"
git fetch --no-tags origin "refs/tags/$tag:refs/tags/$tag"
test "$(git rev-parse "refs/tags/$tag^{commit}")" = "$CI_COMMIT_SHA" || { echo "$tag is not the tested commit" >&2; exit 1; }
export GIT_SSH_COMMAND="ssh -i '$key' -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$(dirname "$0")/github-known-hosts -o GlobalKnownHostsFile=/dev/null"
# A plain push: GitHub refuses it when its main is not an ancestor.
git push "$REACH_GITHUB_REPOSITORY" "$CI_COMMIT_SHA:refs/heads/main"
git push "$REACH_GITHUB_REPOSITORY" "refs/tags/$tag:refs/tags/$tag"
echo "published $tag to GitHub"
