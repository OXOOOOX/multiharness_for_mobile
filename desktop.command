#!/bin/zsh
# Launch a built checkout from Finder, including on a Mac with only Codex's bundled Node.
set -eu
cd "${0:A:h}"
supports_multiharness_node() {
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null
}
if ! supports_multiharness_node; then
  export PATH="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin:$PATH"
  if ! supports_multiharness_node; then
    print '请先安装 Node.js 24 或更高版本。'
    exit 1
  fi
fi
if [[ ! -f packages/daemon/dist/index.js || ! -f apps/mobile-pwa/dist/index.html ]]; then
  print '请先执行 npm ci 和 npm run build。'
  exit 1
fi

# Native CLIs may not inherit macOS's fixed proxies when started from Finder.
if [[ -z "${HTTPS_PROXY:-}${https_proxy:-}" ]]; then
  proxy=$(scutil --proxy | awk '/^  HTTPSEnable :/ { enabled=$3 }
    /^  HTTPSProxy :/ { host=$3 }
    /^  HTTPSPort :/ { port=$3 }
    END { if (enabled == 1 && host && port) print "http://" host ":" port }')
  if [[ -n "$proxy" ]]; then
    export HTTPS_PROXY="$proxy"
    export NO_PROXY="${NO_PROXY:-localhost,127.0.0.1,::1,.local}"
  fi
fi
if [[ "${1:-}" == "--gemini-login" ]]; then
  gemini="${GEMINI_BIN:-$(command -v gemini || true)}"
  gemini="${gemini:-$HOME/.local/share/multiharness/gemini-cli/node_modules/.bin/gemini}"
  if [[ ! -x "$gemini" ]]; then
    print '请先安装 Gemini CLI 或配置 GEMINI_BIN。'
    exit 1
  fi
  cd "$HOME"
  exec "$gemini"
fi

if (( $# == 0 )) && [[ -z "${PORT:-}" ]]; then
  # A second process must not run crash recovery against the active store.
  if curl --noproxy '*' --max-time 1 -fsS http://localhost:4310/api/health 2>/dev/null | grep -q '"hostId"'; then
    print 'MultiHarness 已在运行，请打开 http://localhost:4310。'
    exit 0
  fi
fi
exec node packages/daemon/dist/index.js --desktop --name Mac --tunnel-port 4311 "$@"
