#!/usr/bin/env bash
# Keep the keeper running: restart it 5 s after any exit, append everything to keeper/state/keeper.log.
# Start detached:  setsid nohup scripts/keeper-forever.sh >/dev/null 2>&1 &
# Stop:            kill $(cat keeper/state/forever.pid)      (stops the loop and the keeper)
# A second start while one loop is alive exits at once, so an autostart entry and a manual start cannot double up.
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"
mkdir -p keeper/state
pidf=keeper/state/forever.pid
if [ -f $pidf ] && grep -q keeper-forever "/proc/$(cat $pidf)/cmdline" 2>/dev/null; then
  echo "keeper loop already running as PID $(cat $pidf)"
  exit 0
fi
echo $$ > $pidf
trap 'kill $child 2>/dev/null; exit 0' TERM INT
while true; do
  node keeper/keeper.ts >> keeper/state/keeper.log 2>&1 &
  child=$!
  wait $child
  echo "$(date -u +%FT%TZ) keeper exited with $?, restarting in 5 s" >> keeper/state/keeper.log
  sleep 5
done
