#!/usr/bin/env bash
# JobFill autofill server launcher (Linux)
cd "$(dirname "$0")/.." || exit 1
export PATH="$HOME/.pyenv/shims:$HOME/.local/bin:$PATH"
# desktop launches skip the shell profile, so load nvm (where `claude` lives)
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
command -v claude >/dev/null || PATH="$(ls -d $NVM_DIR/versions/node/*/bin 2>/dev/null | tail -1):$PATH"
# free the port if an old server is still running
fuser -k 8765/tcp >/dev/null 2>&1
sleep 1
python3 src/autofill_server.py
echo
read -n 1 -s -r -p "Server stopped. Press any key to close."
