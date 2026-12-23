#!/usr/bin/env bash
# Puts the built files of an image's Workboard on the server's disk, where nginx gives them out itself
# (agency-site/deploy/server-nginx.sh, /workboard/assets/): a restart of Hub is not seen by them, and a tab opened
# before a deploy finds the files of its own build for a week after that build was replaced.
#
#   bash publish-workboard-assets.sh <image> [<directory>]
#
# Runs on the server, before the containers are switched (scripts/deploy-production.sh). A file's name carries its hash,
# so one that is there is never written again; each comes by a rename, so a cut-off copy never stands under its name.
# `current.txt` lists the build published last; the week of a file starts when it leaves that list.
set -Eeuo pipefail
umask 022

image="${1:?image}"
dir="${2:-/opt/agency-hub/static/workboard}"
keep_days=7
container=""
new=""

cleanup() {
  [[ -z "$container" ]] || docker rm -f "$container" >/dev/null 2>&1 || true
  [[ -z "$new" ]] || rm -rf "$new"
}
trap cleanup EXIT

mkdir -p "$dir/assets"
# On the same disk as the files' place: the rename below is atomic only there.
new="$(mktemp -d "$dir/.new.XXXXXX")"
container="$(docker create "$image")"
docker cp "$container:/app/apps/workboard/dist/." "$new/" >/dev/null
[[ -f "$new/restarting.html" ]] || { echo "publish-workboard-assets: no restarting.html in $image" >&2; exit 1; }
(cd "$new/assets" && find . -type f | sed 's#^\./##' | LC_ALL=C sort) >"$new/current.txt"
[[ -s "$new/current.txt" ]] || { echo "publish-workboard-assets: no built files in $image" >&2; exit 1; }
chmod -R a+rX "$new"

touch "$dir/current.txt"
# The files this build replaces: their week starts now.
LC_ALL=C comm -23 "$dir/current.txt" "$new/current.txt" | while IFS= read -r file; do
  [[ ! -f "$dir/assets/$file" ]] || touch "$dir/assets/$file"
done

added=0
while IFS= read -r file; do
  [[ ! -e "$dir/assets/$file" ]] || continue
  mkdir -p "$(dirname "$dir/assets/$file")"
  mv "$new/assets/$file" "$dir/assets/$file"
  added=$((added + 1))
done <"$new/current.txt"
mv -f "$new/restarting.html" "$dir/restarting.html"
mv -f "$new/current.txt" "$dir/current.txt"

removed=0
while IFS= read -r file; do
  rm -f "$dir/assets/$file"
  removed=$((removed + 1))
done < <(cd "$dir/assets" && find . -type f -mtime "+$keep_days" | sed 's#^\./##' | LC_ALL=C sort | LC_ALL=C comm -23 - "$dir/current.txt")

echo "Workboard's files on the disk: $(wc -l <"$dir/current.txt" | tr -d ' ') of this build, $added new, $removed older than a week removed"
