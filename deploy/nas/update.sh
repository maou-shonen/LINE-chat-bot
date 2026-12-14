#!/bin/sh
# Pull the newest image and recreate the bot only when it changed.
# DSM Task Scheduler: user root, every 10 min,
#   sh /volume2/docker/stacks/line-chat-bot/update.sh
set -eu
PATH=/usr/local/bin:/usr/bin:/bin
cd "$(dirname "$0")"

if docker compose version >/dev/null 2>&1; then
  dc="docker compose"
else
  dc="docker-compose"
fi

$dc pull -q line-chat-bot
$dc up -d line-chat-bot
docker image prune -f >/dev/null
