#!/usr/bin/env bash
# Keeps the JobPilot/JobFill server alive: restarts it 5s after any exit or crash. Used by autostart.
cd "$(dirname "$0")/.." || exit 1
export PATH="$HOME/.pyenv/shims:$HOME/.local/bin:$PATH"
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
command -v claude >/dev/null || PATH="$(ls -d $NVM_DIR/versions/node/*/bin 2>/dev/null | tail -1):$PATH"
mkdir -p data/logs
while true; do
  fuser -k 8765/tcp >/dev/null 2>&1
  python3 src/autofill_server.py >> data/logs/server.out 2>&1
  echo "$(date '+%F %T') server exited ($?), restarting in 5s" >> data/logs/server.out
  sleep 5
done
