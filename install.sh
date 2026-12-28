#!/bin/sh
set -eu
if ! command -v node >/dev/null 2>&1 || ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || major === 24 && minor >= 22 ? 0 : 1)'; then
  echo 'jstack needs Node.js 24.22 or newer on PATH.' >&2
  exit 2
fi
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
exec node "$here/scripts/install.mjs" "$@"
