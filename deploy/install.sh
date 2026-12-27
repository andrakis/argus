#!/bin/sh
# deploy/install.sh [--server] [--agent] -- install this checkout into ~/opt/argus
# (a copy, so editing the checkout does not change what runs), and the systemd
# user units asked for. Run it from the checkout, on the machine it is for.
#   --server   argusd too, with its optional database drivers (pg, mysql2, redis: only a
#              postgres:, mysql: or redis: store uses one; SQLite, the default, is Node's own)
#   --agent    the agent's unit
# The settings (~/.config/argus/) are left alone: see docs/setup.md.
set -e
src=$(cd "$(dirname "$0")/.." && pwd)
dst=$HOME/opt/argus
server=0 agent=0
for a in "$@"; do
  case "$a" in
    --server) server=1 ;;
    --agent) agent=1 ;;
    *) echo "usage: $0 [--server] [--agent]" >&2; exit 2 ;;
  esac
done
mkdir -p "$dst.new"
for d in bin lib server web migrations deploy; do cp -R "$src/$d" "$dst.new/"; done
cp "$src/package.json" "$dst.new/"
[ -f "$src/pnpm-lock.yaml" ] && cp "$src/pnpm-lock.yaml" "$dst.new/"
# (an install without --server keeps what the last one with it installed)
if [ -d "$dst/node_modules" ]; then cp -R "$dst/node_modules" "$dst.new/"; fi
if [ "$server" = 1 ]; then
  (cd "$dst.new" && if command -v pnpm >/dev/null; then pnpm install --prod --frozen-lockfile >/dev/null; else npm install --omit=dev >/dev/null; fi)
fi
chmod +x "$dst.new"/bin/*
# swap in one step: a running agent or remote job keeps the files it opened
rm -rf "$dst.old"
[ -d "$dst" ] && mv "$dst" "$dst.old"
mv "$dst.new" "$dst"
rm -rf "$dst.old"
mkdir -p "$HOME/.config/argus" "$HOME/.config/systemd/user"
chmod 700 "$HOME/.config/argus"
units=
[ "$server" = 1 ] && units="$units argusd"
[ "$agent" = 1 ] && units="$units argus-agent"
for u in $units; do cp "$dst/deploy/$u.service" "$HOME/.config/systemd/user/"; done
# a login through sudo -iu or su has no XDG_RUNTIME_DIR, which systemctl --user
# needs: the user's own, when systemd keeps one (linger, or a login elsewhere)
if [ -n "$units" ] && [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
  XDG_RUNTIME_DIR="/run/user/$(id -u)"
  export XDG_RUNTIME_DIR
fi
if [ -n "$units" ]; then
  systemctl --user daemon-reload
  # shellcheck disable=SC2086
  systemctl --user enable $units >/dev/null 2>&1
  # shellcheck disable=SC2086
  systemctl --user restart $units
fi
echo "installed in $dst${units:+; restarted:$units}"
