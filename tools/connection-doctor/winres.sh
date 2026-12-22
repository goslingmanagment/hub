#!/usr/bin/env bash
# Builds cmd/doctor/rsrc_windows_amd64.syso: icon, manifest and version metadata.
# go build links the file by itself. Usage: ./winres.sh 0.1.0
set -euo pipefail
cd "$(dirname "$0")"
version=${1:?version, e.g. 0.1.0}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bad version: $version" >&2; exit 1; }
go run github.com/tc-hib/go-winres@v0.3.3 make --arch amd64 --in cmd/doctor/winres/winres.json \
  --out cmd/doctor/rsrc --file-version "$version.0" --product-version "$version.0"
