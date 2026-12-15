#!/usr/bin/env bash
set -euo pipefail

resolver="$(dirname "$0")/resolve.mjs"
case "${GITHUB_EVENT_NAME}" in
  workflow_run)
    [[ "${UPSTREAM_PATH}" == .github/workflows/ci.yml &&
       "${UPSTREAM_CONCLUSION}" == success &&
       "${UPSTREAM_EVENT}" == push &&
       "${UPSTREAM_BRANCH}" == main &&
       "${UPSTREAM_REPOSITORY}" == "${GITHUB_REPOSITORY}" &&
       "${STAGING_DEPLOY}" == on ]] || exit 0
    head="$(node "$resolver" --head)"
    [[ "${UPSTREAM_SHA}" == "$head" ]] || exit 0
    output=$'mode=auto\nbootstrap=false'
    ;;
  workflow_dispatch)
    [[ "${GITHUB_REF}" == refs/heads/main &&
       "${DISPATCH_SHA}" =~ ^[0-9a-f]{40}$ ]] || exit 0
    bootstrap=false
    if [[ "${DISPATCH_BOOTSTRAP}" == true ]]; then
      [[ "${STAGING_BOOTSTRAP}" == open ]] || exit 0
      bootstrap=true
    fi
    identity="$(node "$resolver" --approval "$DISPATCH_SHA")"
    [[ -n "$identity" ]] || exit 0
    output="$(printf 'mode=manual\nbootstrap=%s\n%s' "$bootstrap" "$identity")"
    ;;
  *) exit 0 ;;
esac

printf '%s\n' "$output" >> "$GITHUB_OUTPUT"
