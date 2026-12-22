#!/usr/bin/env bash
# Shared by every project, byte for byte.
# Publishes the tested commit and its release tag to GitHub. The deploy key and the repository
# address come from protected CI/CD variables; nothing secret is tracked here.
set -euo pipefail
[ -z "${CI_SERVER_TLS_CA_FILE:-}" ] || export GIT_SSL_CAINFO="$CI_SERVER_TLS_CA_FILE"
: "${GITHUB_SSH_KEY_B64:?}" "${GITHUB_REPOSITORY:?}"
tag=${RELEASE_TAG:?release tag required}
repository=$GITHUB_REPOSITORY
key=$(mktemp)
trap 'rm -f "$key"' EXIT
echo "$GITHUB_SSH_KEY_B64" | base64 -d > "$key"
git fetch --no-tags origin "refs/tags/$tag:refs/tags/$tag"
test "$(git rev-parse "refs/tags/$tag^{commit}")" = "$CI_COMMIT_SHA" || { echo "$tag is not the tested commit" >&2; exit 1; }
chmod 600 "$key"
export GIT_SSH_COMMAND="ssh -i '$key' -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$(dirname "$0")/github-known-hosts -o GlobalKnownHostsFile=/dev/null"
# A plain push: GitHub refuses it when its main is not an ancestor, so one project never overwrites another.
git push "$repository" "$CI_COMMIT_SHA:refs/heads/main"
git push "$repository" "refs/tags/$tag:refs/tags/$tag"
echo "published $tag to GitHub"
