#!/usr/bin/env bash
# Keep the keeper running: restart it 5 s after any exit, append everything to keeper/state/keeper.log.
# Start detached:  setsid nohup scripts/keeper-forever.sh >/dev/null 2>&1 &
# Stop:            kill <pid printed in keeper/state/forever.pid>
cd "$(dirname "$0")/.."
mkdir -p keeper/state
echo $$ > keeper/state/forever.pid
while true; do
  node keeper/keeper.ts >> keeper/state/keeper.log 2>&1
  echo "$(date -u +%FT%TZ) keeper exited with $?, restarting in 5 s" >> keeper/state/keeper.log
  sleep 5
done
