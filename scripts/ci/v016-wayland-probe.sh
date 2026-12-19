#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  gnome) session=GNOME; packages=(gnome-shell gnome-keyring) ;;
  kde) session=KDE; packages=(kwin-wayland libpam-kwallet5) ;;
  *) exit 2 ;;
esac
export session desktop="$1"
export ROOT
ROOT=$(mktemp -d)
trap 'rm -rf -- "$ROOT"' EXIT
base=https://github.com/femboypuppy/Tessera-Notes/releases/download/v0.1.5
curl -fsSL --retry 2 -o "$ROOT/tessera.deb" "$base/Tessera_0.1.5_amd64.deb"
printf 'e025f25f2cec1084eacb34bec82de4a6052846878f8ae18b6872816da3054af2  %s\n' "$ROOT/tessera.deb" | sha256sum --check
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends "$ROOT/tessera.deb"   dbus-x11 xvfb xwayland wayland-utils libsecret-tools "${packages[@]}"

mkdir -m 700 "$ROOT/home" "$ROOT/runtime"
env HOME="$ROOT/home" XDG_RUNTIME_DIR="$ROOT/runtime" XDG_SESSION_TYPE=wayland   XDG_CURRENT_DESKTOP="$session" XDG_SESSION_DESKTOP="$desktop" LIBGL_ALWAYS_SOFTWARE=1   xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- bash -s <<'SESSION'
set -euo pipefail
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
compositor_pid=''
trap 'if [[ -n "$compositor_pid" ]]; then kill "$compositor_pid" 2>/dev/null || true; fi' EXIT
case "$desktop" in
  gnome) gnome-shell --nested --wayland >"$ROOT/compositor.log" 2>&1 & compositor_pid=$! ;;
  kde) kwin_wayland --x11-display "$DISPLAY" --width 1280 --height 800 >"$ROOT/compositor.log" 2>&1 & compositor_pid=$! ;;
esac
socket=''
for _ in $(seq 1 50); do
  for candidate in "$XDG_RUNTIME_DIR"/wayland-*; do
    if [[ -S "$candidate" ]]; then socket=$(basename "$candidate"); break; fi
  done
  [[ -n "$socket" ]] && break
  kill -0 "$compositor_pid" 2>/dev/null || break
  sleep 0.4
done
if [[ -z "$socket" ]]; then
  echo "$session did not start a Wayland socket"
  tail -n 32 "$ROOT/compositor.log"
  exit 1
fi
export WAYLAND_DISPLAY="$socket"
env -u DISPLAY timeout 8s wayland-info >"$ROOT/wayland-info.log"
echo "Verified $session Wayland socket with a native client."
set +e
env -u DISPLAY -u XAUTHORITY GDK_BACKEND=wayland WAYLAND_DEBUG=client   timeout --kill-after=3s 18s tessera-desktop >"$ROOT/tessera.log" 2>&1
rc=$?
set -e
echo "Tessera native Wayland, no DISPLAY: exit=${rc}"
if [[ "$rc" != 124 ]]; then tail -n 25 "$ROOT/tessera.log"; fi
grep -Ei 'global.hotkey|global.shortcut|error while building|panic|set_title' "$ROOT/tessera.log" | tail -n 20 || true
# This is a separate, isolated Secret Service smoke, not an app sign-in test.
if [[ "$desktop" == gnome ]]; then
  printf '%s' 'disposable-keyring-password' |
    timeout 6s gnome-keyring-daemon --unlock --components=secrets >"$ROOT/keyring.log" 2>&1 || true
fi
if timeout 6s gdbus introspect --session --dest org.freedesktop.secrets   --object-path /org/freedesktop/secrets >/dev/null 2>&1; then
  value='disposable-tessera-keyring-test'
  if printf '%s' "$value" | timeout 6s secret-tool store --label='Tessera CI test' application tessera-ci &&
    [[ $(timeout 6s secret-tool lookup application tessera-ci) == "$value" ]] &&
    timeout 6s secret-tool clear application tessera-ci; then
      echo "Separate Secret Service set/read/delete passed using disposable data."
  else
      echo "Secret Service is available, but unlocked set/read/delete was not verified."
  fi
else
  echo "No Secret Service provider available in this nested test session."
fi
if [[ "$rc" == 124 ]] && grep -q 'set_title("Tessera")' "$ROOT/tessera.log"; then
  echo "Tessera created its main window and stayed running."
else
  echo "App startup was not verified."
  exit 1
fi
SESSION
