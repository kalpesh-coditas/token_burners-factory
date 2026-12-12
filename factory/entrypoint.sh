#!/bin/sh
set -eu
: "${FACTORY_THERIX_KEY:?set it in factory/.env}" "${FACTORY_GH_TOKEN:?set it in factory/.env}" "${TARGET_REPO:?set it in factory/.env}"

# token_burners strips GitHub token variables from agents, so git gets a credential file.
(umask 077; printf 'https://x-access-token:%s@github.com\n' "$FACTORY_GH_TOKEN" > "$HOME/.git-credentials")
git config --global credential.helper store
git config --global user.name "token-burner factory"
git config --global user.email "factory@localhost"
export GITHUB_TOKEN="$FACTORY_GH_TOKEN"
unset FACTORY_GH_TOKEN

rm -rf /data/locks # model slots left by a previous container run

# One log file per session, shown on the web page.
export FACTORY_SESSION_LOG="/data/log/session-$(date +%Y%m%d-%H%M%S).log"
: >> "$FACTORY_SESSION_LOG"
tail -n 0 -F /data/log/token_burners.log.1 2>/dev/null \
  | grep --line-buffered -E ' (info|warning|error): ' | grep --line-buffered -vE 'GET /|Sent [0-9]+ in|CONNECTED TO|MOUNT |HANDLE ' >> "$FACTORY_SESSION_LOG" &

# Each helper is its own process and is restarted if it dies; none of them can stop the factory.
keep() {
  while true; do
    node "/opt/factory/$1" >> "$FACTORY_SESSION_LOG" 2>&1 || true
    echo "$(date -Is) [entrypoint] $1 exited; restarting" >> "$FACTORY_SESSION_LOG"
    sleep 5
  done
}
keep ui.js &
keep manager.js &
keep reporter.js &
unset FACTORY_FLOOR_TOKEN

exec /opt/token_burners/bin/token_burners \
  --i-understand-that-this-will-be-running-without-the-usual-guardrails \
  --logs-root /data --port 4000 /etc/factory/WORKFLOW.md
