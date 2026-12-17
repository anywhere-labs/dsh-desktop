#!/bin/sh
set -eu
umask 077
bundle=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
install=${DSH_DESKTOP_ROOT:-/opt/DSH Desktop}
app=$install/resources/app
if [ ! -x "$install/dsh-desktop" ] || [ ! -f "$app/lib/desktop-cli.js" ]; then
  echo 'DSH Desktop 2.0.19 installation not found.' >&2; exit 1
fi
port=${1:-43121}
case $port in ''|*[!0-9]*) echo 'Pass a port between 1 and 65535.' >&2; exit 1;; esac
if ! [ "$port" -ge 1 ] || ! [ "$port" -le 65535 ]; then
  echo 'Pass a port between 1 and 65535.' >&2; exit 1
fi
DSH_HOME=${DSH_HOME:-$HOME/.dsh}
profile=$DSH_HOME/profiles/web-workhub
DSH_PROFILE_DIR=$profile
export DSH_HOME DSH_PROFILE_DIR

link() {
  target=$1 dest=$2
  if [ ! -e "$target" ]; then printf 'Missing dependency: %s\n' "$target" >&2; exit 1; fi
  mkdir -p -- "$(dirname -- "$dest")"
  if [ -L "$dest" ] && [ "$(readlink -- "$dest")" = "$target" ]; then return; fi
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    printf 'Refusing to replace %s\n' "$dest" >&2; exit 1
  fi
  ln -s -- "$target" "$dest"
}

for dep in '@deepseek-ai/dsh-credentials' '@deepseek-ai/schemastery' '@earendil-works/pi-ai' qrcode; do
  link "$app/node_modules/$dep" "$bundle/node_modules/$dep"
done
mkdir -p -- "$profile"
if [ -e "$profile/package.json" ] || [ -L "$profile/package.json" ]; then
  # The Profile manifest is user-owned after installation. Check compatibility
  # without requiring identical formatting or discarding added dependencies.
  ELECTRON_RUN_AS_NODE=1 "$install/dsh-desktop" - "$profile/package.json" "$bundle/profile.json" <<'JS'
const { lstatSync, readFileSync } = require('node:fs')
const [file, template] = process.argv.slice(2)
try {
  if (!lstatSync(file).isFile()) throw new Error('expected a regular manifest file')
  const current = JSON.parse(readFileSync(file, 'utf8'))
  const expected = JSON.parse(readFileSync(template, 'utf8'))
  const bundles = current.dsh?.profile?.bundles
  const required = expected.dsh.profile.bundles
  if (current.name !== expected.name || !Array.isArray(bundles)
    || !required.every((value, index) => bundles[index] === value)) {
    throw new Error('unexpected Profile name or base bundle order')
  }
  for (const name of Object.keys(expected.dependencies)) {
    if (typeof current.dependencies?.[name] !== 'string' || !current.dependencies[name].trim()) {
      throw new Error(`missing Profile dependency: ${name}`)
    }
  }
} catch (error) {
  console.error(`Incompatible Web Companion Profile (${error.message}); kept unchanged: ${file}`)
  process.exitCode = 1
}
JS
else
  (set -C; cp -- "$bundle/profile.json" "$profile/.web-companion-profile.tmp" && ln -- "$profile/.web-companion-profile.tmp" "$profile/package.json")
  unlink -- "$profile/.web-companion-profile.tmp"
fi
link "$bundle/plugins/dsh-web-copilot" "$profile/node_modules/dsh-web-copilot"
link "$bundle/plugins/workhub" "$profile/node_modules/@ahao430/dsh-workhub"

ELECTRON_RUN_AS_NODE=1 exec "$install/dsh-desktop" "$app/lib/desktop-cli.js" \
  --profile web-workhub --patch "$bundle/cordis.patch.yml" \
  --no-open --host 127.0.0.1 --port "$port"
