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
mkdir -p /tmp/ownbot /tmp/fluxbox-home/.fluxbox
mkdir -m 1777 /tmp/.X11-unix 2>/dev/null || [[ -d /tmp/.X11-unix ]]
# Keep GTK, the bus and desktop configuration writable under a read-only rootfs.
export XDG_RUNTIME_DIR=/tmp/ownbot/runtime XDG_CONFIG_HOME=/tmp/ownbot/config XDG_CURRENT_DESKTOP=fluxbox
export XAUTHORITY=/tmp/ownbot/Xauthority
mkdir -p "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME"
exec 9>>/tmp/ownbot/desktop.lock
flock -n 9 || { echo 'The desktop is already running' >&2; exit 1; }
cd "$HOME"

children=()
shutdown() {
  if ((${#children[@]})); then
    kill -TERM "${children[@]}" 2>/dev/null || true
    wait "${children[@]}" 2>/dev/null || true
  fi
  rm -f /tmp/ownbot/dbus-session
}
trap shutdown EXIT
trap 'exit 0' TERM INT

# Keep the cookie in the private desktop directory and out of argv and environ.
touch "$XAUTHORITY"
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
printf 'add %s MIT-MAGIC-COOKIE-1 %s\n' "$DISPLAY" "$cookie" | xauth -q -f "$XAUTHORITY" source -
unset cookie
export DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/ownbot/session.bus
dbus-daemon --session --nofork --address="$DBUS_SESSION_BUS_ADDRESS" 9>&- </dev/null &
dbus_pid=$!
children+=("$dbus_pid")
printf '%s\n' "$DBUS_SESSION_BUS_ADDRESS" > /tmp/ownbot/dbus-session

# Closing the lock fd in children lets a replacement launcher recover after a crash.
Xvfb "$DISPLAY" -screen 0 1280x800x24 -auth "$XAUTHORITY" +extension RANDR +render -noreset -nolisten tcp 9>&- </dev/null &
xvfb_pid=$!
children+=("$xvfb_pid")
if ! timeout 10 bash -c 'until xdpyinfo >/dev/null 2>&1; do sleep 0.1; done' 9>&-; then
  echo 'Xvfb did not become ready' >&2
  exit 1
fi
chmod 0600 /tmp/.X11-unix/X1

/usr/libexec/xdg-desktop-portal 9>&- &
children+=("$!")
/usr/libexec/xdg-desktop-portal-gtk 9>&- &
children+=("$!")
xsetroot -solid '#111113'
cp /etc/ownbot/fluxbox/{init,apps,menu,keys} /tmp/fluxbox-home/.fluxbox/
HOME=/tmp/fluxbox-home fluxbox -rc /tmp/fluxbox-home/.fluxbox/init 9>&- &
fluxbox_pid=$!
children+=("$fluxbox_pid")

# Only the authenticated computer API receives these local routing keys.
read -r view_key < /proc/sys/kernel/random/uuid
read -r control_key < /proc/sys/kernel/random/uuid
printf '%s: unix_socket:/tmp/ownbot/view.rfb\n%s: unix_socket:/tmp/ownbot/control.rfb\n' \
  "$view_key" "$control_key" > /tmp/ownbot/screen-targets
x11vnc -display "$DISPLAY" -forever -shared -viewonly -nopw -rfbport 0 -no6 -unixsock /tmp/ownbot/view.rfb -xkb -ncache 0 9>&- &
vnc_pid=$!
children+=("$vnc_pid")
x11vnc -display "$DISPLAY" -forever -shared -nopw -rfbport 0 -no6 -unixsock /tmp/ownbot/control.rfb -xkb -ncache 0 9>&- &
control_pid=$!
children+=("$control_pid")
env -u PYTHONPATH -u PYTHONHOME PYTHONNOUSERSITE=1 /usr/bin/websockify --heartbeat=30 --web=/usr/share/novnc \
  --token-plugin=TokenFile --token-source=/tmp/ownbot/screen-targets 127.0.0.1:6080 9>&- &
websockify_pid=$!
children+=("$websockify_pid")

# Explicit duplication preserves the Docker exec stdin for the bootstrap key in this async job.
node --disable-warning=ExperimentalWarning /opt/ownbot/apps/agent-computer/src/desktop-broker.ts 9>&- <&0 &
broker_pid=$!
children+=("$broker_pid")

# Tear down the stack when a required process dies. The portal processes can be
# activated again by D-Bus, so their lifetime is independent of screen readiness.
critical=("$dbus_pid" "$xvfb_pid" "$fluxbox_pid" "$vnc_pid" "$control_pid" "$websockify_pid" "$broker_pid")
if kill -0 "${critical[@]}" 2>/dev/null; then wait -n "${critical[@]}" || true; fi
echo 'A desktop process exited' >&2
exit 1
