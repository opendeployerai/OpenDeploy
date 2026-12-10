#!/usr/bin/env bash
# Gathers the release state that `node scripts/release/cli.mjs preflight` decides
# on (R13.5, R13.6, R16.8). Used by the preflight and publish jobs of
# .github/workflows/release.yml.
#
#   bash scripts/release/release-state.sh <version>
#
# Environment: GH_TOKEN (must be able to see draft releases), GITHUB_REPOSITORY,
# GITHUB_SHA, DRY_RUN, PUBLISH_NPM, PRERELEASE (each `true` or `false`).
#
# Prints one JSON object: the ReleaseState fields from release.mjs plus
# `draftIds`, the IDs of every draft release for the tag (on any commit).
set -euo pipefail

version="${1:?usage: release-state.sh <version>}"
node scripts/release/cli.mjs validate-version "$version" >/dev/null
tag="v${version}"
pkg="$(node --input-type=module -e "import { NPM_PACKAGE_NAME } from './scripts/release/release.mjs'; process.stdout.write(NPM_PACKAGE_NAME)")"

for flag in DRY_RUN PUBLISH_NPM PRERELEASE; do
  case "${!flag:-}" in
    true | false) ;;
    *) echo "${flag} must be true or false, got '${!flag:-}'." >&2; exit 1 ;;
  esac
done

# The tag is a validated semantic version, so it is safe inside the jq filter.
# Drafts are listed only for tokens with push access; there is no by-tag lookup for drafts.
releases="$(gh api --paginate "repos/${GITHUB_REPOSITORY}/releases?per_page=100" \
  --jq ".[] | select(.tag_name == \"${tag}\") | {id, draft, target_commitish}" | jq -s '.')"

# `npm view` prints the version when it exists, nothing when the package exists
# without it, and fails with E404 when the package does not exist yet.
err="$(mktemp)"
if out="$(npm view "${pkg}@${version}" version 2>"$err")"; then
  if [ "$out" = "$version" ]; then npm_published=true; else npm_published=false; fi
elif grep -q 'E404' "$err"; then
  npm_published=false
else
  cat "$err" >&2
  echo "Could not check whether ${pkg}@${version} is on npm." >&2
  exit 1
fi
rm -f "$err"

jq -cn \
  --arg version "$version" \
  --arg sha "$GITHUB_SHA" \
  --argjson prereleaseInput "$PRERELEASE" \
  --argjson dryRun "$DRY_RUN" \
  --argjson publishNpm "$PUBLISH_NPM" \
  --argjson npmPublished "$npm_published" \
  --argjson releases "$releases" \
  '{
    version: $version,
    prereleaseInput: $prereleaseInput,
    dryRun: $dryRun,
    publishNpm: $publishNpm,
    npmPublished: $npmPublished,
    releaseExists: any($releases[]; .draft == false),
    draftExists: any($releases[]; .draft and .target_commitish == $sha),
    draftIds: [$releases[] | select(.draft) | .id]
  }'
