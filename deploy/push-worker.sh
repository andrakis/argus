#!/bin/sh
# deploy/push-worker.sh SSH-TARGET -- install the agent and argus-remote-run on
# another machine, from this checkout, over ssh: ~/opt/argus there, and the
# agent's user unit (restarted). Its ~/.config/argus/client.json must be
# written first (docs/setup.md, "Adding a worker").
set -e
[ -n "$1" ] || { echo "usage: $0 SSH-TARGET" >&2; exit 2; }
src=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' 0
tar -C "$src" -czf "$tmp/argus.tgz" bin lib deploy package.json
scp -q "$tmp/argus.tgz" "$1:/tmp/argus-worker.tgz"
# shellcheck disable=SC2016
ssh -T "$1" 'set -e
  d=$HOME/opt/argus
  rm -rf "$d.new" && mkdir -p "$d.new" && tar -C "$d.new" -xzf /tmp/argus-worker.tgz && rm -f /tmp/argus-worker.tgz
  chmod +x "$d.new"/bin/*
  rm -rf "$d.old"; [ -d "$d" ] && mv "$d" "$d.old"; mv "$d.new" "$d"; rm -rf "$d.old"
  mkdir -p "$HOME/.config/systemd/user" "$HOME/.config/argus"
  cp "$d/deploy/argus-agent.service" "$HOME/.config/systemd/user/"
  systemctl --user daemon-reload
  systemctl --user enable argus-agent >/dev/null 2>&1
  systemctl --user restart argus-agent
  echo "$(hostname): installed in $d; argus-agent $(systemctl --user is-active argus-agent)"' </dev/null
