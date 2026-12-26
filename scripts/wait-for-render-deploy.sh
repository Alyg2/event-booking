#!/usr/bin/env bash
# Wait for one Render deploy to finish, and fail if it didn't go live.
#
# Usage: scripts/wait-for-render-deploy.sh <deploy-id>
# Needs: RENDER_API_KEY and RENDER_SERVICE_ID in the environment.
# Optional: POLL_INTERVAL_SECONDS (default 10), TIMEOUT_SECONDS (default 900),
#           RENDER_API_BASE (default https://api.render.com/v1; tests point it
#           at a fake server).
#
# Why: Render's deploy hook only *starts* a deploy and answers straight away.
# Without polling, CI would go green even when the new version never starts.
# If a deploy fails, Render keeps the old version serving; this script makes
# the workflow fail loudly so we notice.
#
# Never prints the API key: it only goes into the Authorization header.

set -euo pipefail

deploy_id="${1:?usage: wait-for-render-deploy.sh <deploy-id>}"
: "${RENDER_API_KEY:?RENDER_API_KEY is not set}"
: "${RENDER_SERVICE_ID:?RENDER_SERVICE_ID is not set}"
api_base="${RENDER_API_BASE:-https://api.render.com/v1}"
interval="${POLL_INTERVAL_SECONDS:-10}"
timeout="${TIMEOUT_SECONDS:-900}"

url="$api_base/services/$RENDER_SERVICE_ID/deploys/$deploy_id"
deadline=$(( $(date +%s) + timeout ))

while true; do
  # A failed request (network blip, Render 5xx) is not a failed deploy:
  # report it and try again on the next round.
  if body=$(curl -sS --fail -H "Authorization: Bearer $RENDER_API_KEY" \
      -H "Accept: application/json" "$url"); then
    status=$(jq -r '.status // empty' <<<"$body")
    echo "deploy $deploy_id: ${status:-<no status field>}"

    case "$status" in
      live)
        echo "deploy is live"
        exit 0
        ;;
      build_failed | update_failed | canceled | deactivated | pre_deploy_failed)
        echo "::error::Render deploy $deploy_id ended with status '$status'. The previous version keeps serving."
        exit 1
        ;;
      # Anything else (created, queued, build_in_progress, update_in_progress,
      # pre_deploy_in_progress, ...) means it's still going.
    esac
  else
    echo "could not read deploy status, will retry"
  fi

  if (( $(date +%s) >= deadline )); then
    echo "::error::Render deploy $deploy_id did not finish within ${timeout}s"
    exit 1
  fi
  sleep "$interval"
done
