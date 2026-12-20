#!/bin/bash
# Adapted from Rakazo (infra/sandboxes/computer/start.sh), Apache-2.0. Modified by OwnBot contributors.
# Fixed supervisor entry point. Only the desktop user can start the managed stack.
set -euo pipefail
[[ $(id -u) == 1001 && $(id -g) == 1001 ]]
export PATH=/usr/local/bin:/usr/bin:/bin
export DISPLAY=:1 HOME=/var/lib/ownbot-desktop/home LANG=${LANG:-C.UTF-8}
export OWNBOT_MANAGED_DESKTOP=1 OWNBOT_BROWSER_PROFILE=/var/lib/ownbot-desktop/chromium
for directory in /var/lib/ownbot-desktop "$HOME" "$OWNBOT_BROWSER_PROFILE"; do
  [[ -d "$directory" && ! -L "$directory" && $(stat -c '%u:%g:%a' "$directory") == 1001:1001:700 ]]
done

umask 077
desktop_run=/opt/ownbot/desktop-run
[[ -d "$desktop_run" && ! -L "$desktop_run" && $(stat -c '%u:%g:%a' "$desktop_run") == 1001:1001:711 ]]
exec 9>>"$desktop_run/desktop.lock"
flock -n 9 || { echo 'The desktop is already running' >&2; exit 1; }

# The mount is writable only by the desktop user. Clear sockets and other
# session files left by a previous launcher while holding the startup lock.
session="$desktop_run/session"
rm -rf -- "$session"
rm -f -- "$desktop_run/broker.sock"
fluxbox_home="$session/fluxbox-home"
mkdir -p "$fluxbox_home/.fluxbox"
x11_directory=/tmp/.X11-unix
mkdir -m 1777 "$x11_directory" 2>/dev/null || true
[[ -d "$x11_directory" && ! -L "$x11_directory" && $(stat -c '%u:%g:%a' "$x11_directory") == 1001:1001:1777 ]]
# Keep GTK, the bus and desktop configuration writable under a read-only rootfs.
export XDG_RUNTIME_DIR="$session/runtime" XDG_CONFIG_HOME="$session/config" XDG_CURRENT_DESKTOP=fluxbox
export XAUTHORITY="$session/Xauthority"
mkdir -p "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME"
cd "$HOME"
# Documents forwarded by the broker live on the private desktop volume.
document_views=/var/lib/ownbot-desktop/document-views
rm -rf -- "$document_views"
mkdir -m 0700 -- "$document_views"

children=()
shutdown() {
  if ((${#children[@]})); then
    kill -TERM "${children[@]}" 2>/dev/null || true
    wait "${children[@]}" 2>/dev/null || true
  fi
  rm -f "$session/dbus-session"
}
trap shutdown EXIT
trap 'exit 0' TERM INT

# Keep the cookie in the private desktop directory and out of argv and environ.
touch "$XAUTHORITY"
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
printf 'add %s MIT-MAGIC-COOKIE-1 %s\n' "$DISPLAY" "$cookie" | xauth -q -f "$XAUTHORITY" source -
unset cookie
export DBUS_SESSION_BUS_ADDRESS="unix:path=$session/session.bus"
dbus-daemon --session --nofork --address="$DBUS_SESSION_BUS_ADDRESS" 9>&- </dev/null &
dbus_pid=$!
children+=("$dbus_pid")
printf '%s\n' "$DBUS_SESSION_BUS_ADDRESS" > "$session/dbus-session"

# Closing the lock fd in children lets a replacement launcher recover after a crash.
Xvfb "$DISPLAY" -screen 0 1280x800x24 -auth "$XAUTHORITY" +extension RANDR +render -noreset -nolisten tcp 9>&- </dev/null &
xvfb_pid=$!
children+=("$xvfb_pid")
if ! timeout 10 bash -c 'until xdpyinfo >/dev/null 2>&1; do sleep 0.1; done' 9>&-; then
  echo 'Xvfb did not become ready' >&2
  exit 1
fi
x11_socket="$x11_directory/X1"
[[ -S "$x11_socket" && ! -L "$x11_socket" && $(stat -c '%u:%g' "$x11_socket") == 1001:1001 ]]
chmod 0600 "$x11_socket"

/usr/libexec/xdg-desktop-portal 9>&- &
children+=("$!")
/usr/libexec/xdg-desktop-portal-gtk 9>&- &
children+=("$!")
xsetroot -solid '#111113'
cp /etc/ownbot/fluxbox/{init,apps,menu,keys} "$fluxbox_home/.fluxbox/"
HOME="$fluxbox_home" fluxbox -rc "$fluxbox_home/.fluxbox/init" 9>&- &
fluxbox_pid=$!
children+=("$fluxbox_pid")

# Only the authenticated computer API receives these local routing keys.
read -r view_key < /proc/sys/kernel/random/uuid
read -r control_key < /proc/sys/kernel/random/uuid
printf '%s: unix_socket:%s/view.rfb\n%s: unix_socket:%s/control.rfb\n' \
  "$view_key" "$session" "$control_key" "$session" > "$session/screen-targets"
x11vnc -display "$DISPLAY" -forever -shared -viewonly -nopw -rfbport 0 -no6 -unixsock "$session/view.rfb" -xkb -ncache 0 9>&- &
vnc_pid=$!
children+=("$vnc_pid")
x11vnc -display "$DISPLAY" -forever -shared -nopw -rfbport 0 -no6 -unixsock "$session/control.rfb" -xkb -ncache 0 9>&- &
control_pid=$!
children+=("$control_pid")
/usr/bin/python3 -I /usr/bin/websockify --heartbeat=30 --web=/usr/share/novnc \
  --token-plugin=TokenFile --token-source="$session/screen-targets" 127.0.0.1:6080 9>&- &
websockify_pid=$!
children+=("$websockify_pid")

# Explicit duplication preserves the Docker exec stdin for the bootstrap key in this async job.
/usr/local/bin/node --no-global-search-paths --disable-warning=ExperimentalWarning /opt/ownbot/apps/agent-computer/src/desktop-broker.ts 9>&- <&0 &
broker_pid=$!
children+=("$broker_pid")

# Tear down the stack when a required process dies. The portal processes can be
# activated again by D-Bus, so their lifetime is independent of screen readiness.
critical=("$dbus_pid" "$xvfb_pid" "$fluxbox_pid" "$vnc_pid" "$control_pid" "$websockify_pid" "$broker_pid")
if kill -0 "${critical[@]}" 2>/dev/null; then wait -n "${critical[@]}" || true; fi
echo 'A desktop process exited' >&2
exit 1
