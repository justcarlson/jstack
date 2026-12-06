#!/bin/sh
# Thin wrapper: install jstack (native plugin for Claude Code and Antigravity, skill links for Codex and OpenCode). See scripts/install.py --help; `--check` exits 0 only with no conflicts or duplicates.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
exec python3 "$here/scripts/install.py" "$@"
