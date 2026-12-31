#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")" || exit 1
if ! command -v node >/dev/null || ! node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)'; then
  echo '需要 Node.js 22 或更新版本。请先安装并运行 node -v。' >&2
  exit 1
fi
exec node scripts/install.mjs "$@"
