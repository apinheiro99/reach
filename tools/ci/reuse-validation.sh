#!/usr/bin/env bash
# Exit 0 only when validation of this main merge commit can be safely reused:
# its tree is identical to the source parent's tree and that SHA's latest push
# pipeline outside main succeeded. Any doubt exits non-zero => run everything.
# Shared by every project, byte for byte.
set -euo pipefail
export GIT_NO_REPLACE_OBJECTS=1
rm -f ci-reuse.env

full() {
  echo "Full validation required: $*" >&2
  exit 1
}

[ "${CI_PIPELINE_SOURCE:-}" = push ] && [ "${CI_COMMIT_BRANCH:-}" = main ] || full "not a push pipeline on main"
for name in CI_COMMIT_SHA CI_COMMIT_BEFORE_SHA CI_API_V4_URL CI_PROJECT_ID CI_JOB_TOKEN; do
  [ -n "${!name:-}" ] || full "$name is empty"
done

# Read parents from the commit object: rev-list hides them in shallow clones.
commit=$(git cat-file commit "$CI_COMMIT_SHA") || full "commit not available"
parents=$(sed -n '/^$/q; s/^parent //p' <<<"$commit")
mapfile -t parent <<<"$parents"
[ "${#parent[@]}" -eq 2 ] || full "not a two-parent merge commit"
[ "${parent[0]}" = "$CI_COMMIT_BEFORE_SHA" ] || full "first parent is not the previous main head"
source_sha=${parent[1]}

if ! git cat-file -e "${source_sha}^{commit}" 2>/dev/null; then
  git fetch --quiet --no-tags --depth=1 origin "$source_sha" || full "cannot fetch source parent"
fi
merge_tree=$(git rev-parse --verify "${CI_COMMIT_SHA}^{tree}") || full "merge tree not available"
source_tree=$(git rev-parse --verify "${source_sha}^{tree}") || full "source tree not available"
[ "$merge_tree" = "$source_tree" ] || full "merge tree differs from source parent"

curl_ca=()
if [ -n "${CI_SERVER_TLS_CA_FILE:-}" ]; then
  [ -r "$CI_SERVER_TLS_CA_FILE" ] || full "CI_SERVER_TLS_CA_FILE is not readable"
  curl_ca=(--cacert "$CI_SERVER_TLS_CA_FILE")
fi
# -q must stay first: it ignores any curlrc that could weaken TLS.
json=$(curl -q --fail --silent --show-error --max-time 30 "${curl_ca[@]}" \
  --header "JOB-TOKEN: ${CI_JOB_TOKEN}" \
  "${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/pipelines?sha=${source_sha}&source=push&order_by=id&sort=desc&per_page=100") ||
  full "pipeline API request failed"

pipeline_id=$(node -e '
  const [json, sha] = process.argv.slice(1);
  const list = JSON.parse(json);
  if (!Array.isArray(list)) process.exit(1);
  const [latest] = list
    .filter((p) => p.sha === sha && p.source === "push" && p.ref && p.ref !== "main" && Number.isInteger(p.id))
    .sort((a, b) => b.id - a.id);
  if (latest?.status !== "success") process.exit(1);
  process.stdout.write(String(latest.id));
' "$json" "$source_sha" 2>/dev/null) || full "no successful push pipeline for $source_sha outside main"

printf 'REUSE_VALIDATION=true\nREUSE_SOURCE_PIPELINE_ID=%s\n' "$pipeline_id" >ci-reuse.env
echo "Reusing validation of pipeline $pipeline_id: tree identical to $source_sha."
