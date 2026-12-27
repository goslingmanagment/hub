#!/usr/bin/env bash
# Node 22, the pinned pnpm and the workspace's packages for a CI job, in 3-6 s:
#
#   - name: Node, pnpm and the packages
#     run: bash scripts/ci-setup.sh
#
# The steps after it find `node` and `pnpm` on the PATH. It replaced
# pnpm/action-setup, setup-node with its store cache and the install, 9-16 s
# together (27.12): the first installs a newest pnpm only to put ours in its
# place, the second starts npm and yarn to print their versions. The packages
# come from the registry, each checked against the lockfile's integrity: that
# is no slower than unpacking a cached store, and there is no cache to trust
# or to fill the repository's 10 GB with.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
major=22

# GitHub's images keep every supported Node.js in the tool cache.
if [[ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)" != "$major" ]]; then
  kept="$(ls -d "${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}/node/$major".*/*/bin 2>/dev/null | sort -V | tail -1 || true)"
  if [[ -z "$kept" ]]; then
    arch="$(uname -m)"; arch="${arch/x86_64/x64}"; arch="${arch/aarch64/arm64}"
    echo "No Node.js $major on this runner: taking the latest from nodejs.org"
    release="https://nodejs.org/dist/latest-v$major.x"
    file="$(curl -fsSL --retry 3 "$release/SHASUMS256.txt" | grep -E " node-v[0-9.]+-linux-$arch\.tar\.gz$")"
    kept="$RUNNER_TEMP/node/bin"
    mkdir -p "$RUNNER_TEMP/node"
    curl -fsSL --retry 3 -o "$RUNNER_TEMP/node.tar.gz" "$release/${file##* }"
    echo "${file%% *}  $RUNNER_TEMP/node.tar.gz" | sha256sum --check --quiet
    tar -xzf "$RUNNER_TEMP/node.tar.gz" -C "$RUNNER_TEMP/node" --strip-components=1
  fi
  export PATH="$kept:$PATH"
  echo "$kept" >> "$GITHUB_PATH"
fi

# Corepack comes with Node.js 22, takes the version from package.json's
# "packageManager" and checks the registry's signature of what it downloads.
bin="$RUNNER_TEMP/pnpm-bin"
mkdir -p "$bin"
corepack enable --install-directory "$bin" pnpm
export PATH="$bin:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0
echo "$bin" >> "$GITHUB_PATH"
echo "COREPACK_ENABLE_DOWNLOAD_PROMPT=0" >> "$GITHUB_ENV"
# --global: also what a script gets outside the workspace (a temporary directory).
pinned="$(node -p 'require("./package.json").packageManager')"
for attempt in 1 2 3; do
  corepack install --global "$pinned" && break
  [[ "$attempt" != 3 ]] || exit 1
  sleep "$attempt"
done

pnpm install --frozen-lockfile
