#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  gnome) session=GNOME; packages=(gnome-shell gnome-keyring xdg-desktop-portal-gnome) ;;
  kde) session=KDE; packages=(kwin-wayland libpam-kwallet5 kwalletmanager xdg-desktop-portal-kde qtwayland5) ;;
  *) exit 2 ;;
esac
export session desktop="$1"
export ROOT
ROOT=$(mktemp -d)
trap 'rm -rf -- "$ROOT"' EXIT
mapfile -t debs < <(find "$2" -type f -name '*.deb')
[[ ${#debs[@]} == 1 ]]
dpkg-deb -f "${debs[0]}" Package Version
[[ $(dpkg-deb -f "${debs[0]}" Version) == 0.1.7* ]]
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends "${debs[0]}" dbus-x11 xvfb xwayland wayland-utils libsecret-tools xdg-desktop-portal "${packages[@]}"
mkdir -m 700 "$ROOT/home" "$ROOT/runtime"
env HOME="$ROOT/home" XDG_RUNTIME_DIR="$ROOT/runtime" XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP="$session" XDG_SESSION_DESKTOP="$desktop" LIBGL_ALWAYS_SOFTWARE=1 xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- bash -s <<'SESSION'
set -euo pipefail
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_DATA_HOME"
pids=()
trap 'for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done' EXIT
case "$desktop" in
  gnome) gnome-shell --nested --wayland >"$ROOT/compositor.log" 2>&1 & pids+=("$!") ;;
  kde) kwin_wayland --x11-display "$DISPLAY" --width 1280 --height 800 >"$ROOT/compositor.log" 2>&1 & pids+=("$!") ;;
esac
socket=''
for _ in $(seq 1 50); do
  for candidate in "$XDG_RUNTIME_DIR"/wayland-*; do
    if [[ -S "$candidate" ]]; then socket=$(basename "$candidate"); break; fi
  done
  [[ -n "$socket" ]] && break
  kill -0 "${pids[0]}" 2>/dev/null || break
  sleep 0.4
done
if [[ -z "$socket" ]]; then echo "No native Wayland socket"; tail -n 25 "$ROOT/compositor.log"; exit 1; fi
export WAYLAND_DISPLAY="$socket"
env -u DISPLAY timeout 8s wayland-info >"$ROOT/wayland-info.log"
echo "NATIVE_WAYLAND_SOCKET=verified"
dbus-update-activation-environment WAYLAND_DISPLAY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE XDG_SESSION_DESKTOP XDG_CONFIG_HOME XDG_DATA_HOME HOME
# Probe actual currently available portal, without binding a shortcut or granting user permissions.
if timeout 10s gdbus call --session --dest org.freedesktop.portal.Desktop --object-path /org/freedesktop/portal/desktop --method org.freedesktop.DBus.Properties.Get org.freedesktop.portal.GlobalShortcuts version; then
  echo "GLOBAL_SHORTCUT_PORTAL=advertised_not_activated"
else
  echo "GLOBAL_SHORTCUT_PORTAL=not_advertised"
fi
# Start app from the exact release-candidate artifact with no DISPLAY.
set +e
env -u DISPLAY -u XAUTHORITY GDK_BACKEND=wayland WAYLAND_DEBUG=client timeout --kill-after=3s 18s tessera-desktop >"$ROOT/tessera.log" 2>&1
rc=$?
set -e
echo "APP_EXIT=$rc"
if [[ "$rc" == 124 ]] && grep -q 'set_title("Tessera")' "$ROOT/tessera.log"; then
  echo "APP_WINDOW=verified"
else
  echo "APP_WINDOW=unverified"
  tail -n 20 "$ROOT/tessera.log"
fi
if grep -Fq 'The global shortcut requires X11 or XWayland' "$ROOT/tessera.log"; then echo "NATIVE_SHORTCUT_WARNING=observed"; else echo "NATIVE_SHORTCUT_WARNING=not_observed"; fi
# Credential probes are disposable; never read or write a real user's credentials.
if [[ "$desktop" == gnome ]]; then
  printf '%s' 'tessera-ci-disposable-password' | timeout 10s gnome-keyring-daemon --unlock --components=secrets >"$ROOT/keyring.log" 2>&1 || true
else
  export QT_QPA_PLATFORM=wayland
  if command -v kwalletd5 >/dev/null; then env -u DISPLAY kwalletd5 >"$ROOT/keyring.log" 2>&1 & pids+=("$!"); fi
fi
if timeout 10s gdbus introspect --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets >/dev/null 2>&1; then
  provider=$(gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.GetConnectionUnixProcessID org.freedesktop.secrets | sed -nE 's/.*uint32 ([0-9]+).*/\1/p')
  provider_name=$(cat "/proc/$provider/comm" 2>/dev/null || echo unknown)
  echo "SECRET_SERVICE_PROVIDER=$provider_name"
  case "$desktop:$provider_name" in
    gnome:gnome-keyring*|kde:kwalletd*|kde:ksecretd*) ;;
    *) echo "SECRET_SERVICE_ROUNDTRIP=wrong_provider"; exit 0 ;;
  esac
  value='tessera-ci-only-token'
  if printf '%s' "$value" | timeout 10s secret-tool store --label='Tessera CI disposable item' application tessera-batch17 &&
     [[ $(timeout 10s secret-tool lookup application tessera-batch17) == "$value" ]] &&
     timeout 10s secret-tool clear application tessera-batch17; then
    echo "SECRET_SERVICE_ROUNDTRIP=pass"
  else
    echo "SECRET_SERVICE_ROUNDTRIP=unverified"
  fi
else
  echo "SECRET_SERVICE_PROVIDER=unavailable"
fi
# This is a platform diagnostic, not a proof of native shortcut activation or Tessera sign-in.
[[ "$rc" == 124 ]] && grep -q 'set_title("Tessera")' "$ROOT/tessera.log"
SESSION
