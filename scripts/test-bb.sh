#!/bin/bash
# Linux integration suite in a fresh BB, never targets a configured user instance.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
runtime=$(mktemp -d)
trap 'rm -rf -- "$runtime"' EXIT
if test -n "${BB_TEST_PREFIX:-}"; then
  prefix=$(realpath "$BB_TEST_PREFIX")
else
  prefix="$runtime/npm"
  version=${BB_TEST_VERSION:-0.52.0}
  case "$version" in
    0.52.0|0.52.1) ;;
    *) echo "Unsupported BB test version" >&2; exit 2 ;;
  esac
  npm install --prefix "$prefix" --no-fund --no-audit --ignore-scripts "bb-app@$version"
fi
test -x "$prefix/node_modules/.bin/bb"
mkdir -p "$runtime/run/plugin" "$runtime/run/project/compute-input"
cp -R package.json src "$runtime/run/plugin/"
cp test/integration.mjs "$runtime/run/"
bwrap --die-with-parent --unshare-pid --unshare-ipc --ro-bind /usr /usr \
  --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc /etc --ro-bind-try /run/systemd/resolve /run/systemd/resolve \
  --proc /proc --dev /dev --tmpfs /tmp --dir "$(getent passwd "$(id -u)" | cut -d: -f6)" \
  --ro-bind "$prefix/node_modules" /opt/bb/node_modules \
  --bind "$runtime/run" /lab --ro-bind "$PWD/node_modules" /lab/plugin/node_modules --chdir /lab \
  /usr/bin/env -i PATH=/opt/bb/node_modules/.bin:/usr/bin:/bin \
  HOME=/lab/home BB_TEST_GIT_REF="${BB_TEST_GIT_REF:-}" BB_TELEMETRY=false SHELL=/bin/bash LANG=C.UTF-8 BB_TEST_BROWSER="${BB_TEST_BROWSER:-0}" npm_config_fund=false npm_config_audit=false npm_config_fetch_retries=1 \
  node /lab/integration.mjs
