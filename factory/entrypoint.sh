#!/bin/sh
set -eu
: "${FACTORY_THERIX_KEY:?set it in factory/.env}" "${FACTORY_GH_TOKEN:?set it in factory/.env}" "${TARGET_REPO:?set it in factory/.env}"

# token_burners strips GitHub token variables from the agent, so git gets a credential file.
(umask 077; printf 'https://x-access-token:%s@github.com\n' "$FACTORY_GH_TOKEN" > "$HOME/.git-credentials")
git config --global credential.helper store
git config --global user.name "token-burner factory"
git config --global user.email "factory@localhost"
export GITHUB_TOKEN="$FACTORY_GH_TOKEN"
unset FACTORY_GH_TOKEN

# Status snapshot every 180s.
(while sleep 180; do
  printf '%s %s\n' "$(date -Is)" "$(curl -sS http://127.0.0.1:4000/api/v1/state 2>&1)"
done >> /data/log/status.log) &

exec /opt/token_burners/bin/token_burners \
  --i-understand-that-this-will-be-running-without-the-usual-guardrails \
  --logs-root /data --port 4000 /etc/factory/WORKFLOW.md
