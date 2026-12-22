#!/usr/bin/env bash
# Publishes a finished ChatGoose Doctor release from the owner's Mac to the server
# that serves https://diag.gosling-agency.com/d/.
#
#   DOCTOR_SSH=root@SERVER scripts/doctor-publish.sh 0.1.0
#   scripts/doctor-publish.sh 0.1.0 --dry-run      # everything except the upload
#
# The server address is not kept in this repository (it is public). The files come
# from the doctor-release.yml run of the tag doctor-v0.1.0. A published version is
# never overwritten; latest.json changes last, and only for the platforms found in
# this release. Roll back: put the previous index.html and latest.json back, both
# are kept next to the new ones as *.previous.
set -euo pipefail
cd "$(dirname "$0")/.."

version=${1:?version, e.g. 0.1.0}
dry=${2:-}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "STOP: bad version $version" >&2; exit 1; }
[[ -z $dry || $dry == --dry-run ]] || { echo "STOP: unknown option $dry" >&2; exit 1; }
[[ -n $dry || -n ${DOCTOR_SSH:-} ]] || { echo "STOP: set DOCTOR_SSH=root@SERVER" >&2; exit 1; }

tag=doctor-v$version
web=/var/www/cg-doctor
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
remote() { ssh -o BatchMode=yes -o ConnectTimeout=15 "$DOCTOR_SSH" "$@"; }

# DOCTOR_ARTIFACTS points at a local folder instead of a CI run (for a rehearsal).
if [[ -n ${DOCTOR_ARTIFACTS:-} ]]; then
  [[ -n $dry ]] || { echo "STOP: local files can only be rehearsed with --dry-run" >&2; exit 1; }
  mkdir "$work/files" && cp "$DOCTOR_ARTIFACTS"/* "$work/files/"
else
  run=$(gh run list --workflow doctor-release.yml --branch "$tag" --status success --limit 1 --json databaseId --jq '.[0].databaseId')
  [[ -n $run ]] || { echo "STOP: no successful doctor-release run for $tag" >&2; exit 1; }
  gh run download "$run" --dir "$work/files" --name "doctor-$version"
fi

echo "== check SHA-256"
(cd "$work/files" && shasum -a 256 -c SHA256SUMS)

mkdir "$work/tools"
for f in "$work/files/ChatGoose-Doctor-v$version"{.exe,-basic.exe,-mac.zip}; do
  [[ -f $f ]] || continue
  name=$(basename "$f")
  # Only files that were actually verified above may go out.
  grep -q "  $name\$" "$work/files/SHA256SUMS" || { echo "STOP: $name is not in SHA256SUMS" >&2; exit 1; }
  cp "$f" "$work/tools/"
  (cd "$work/files" && shasum -a 256 "$name") >"$work/tools/$name.sha256"
done
[[ -n $(ls "$work/tools") ]] || { echo "STOP: nothing to publish" >&2; exit 1; }

echo "== page and latest.json"
if [[ -n $dry ]]; then
  echo '{}' >"$work/latest.old.json"
else
  remote "cat $web/latest.json 2>/dev/null || echo '{}'" >"$work/latest.old.json"
fi
VERSION=$version WORK=$work node --input-type=module <<'JS'
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
const { VERSION, WORK } = process.env;
const latest = JSON.parse(readFileSync(`${WORK}/latest.old.json`, 'utf8'));
for (const [platform, suffix] of [['windows', '.exe'], ['macos', '-mac.zip']]) {
  const name = `ChatGoose-Doctor-v${VERSION}${suffix}`;
  const file = `${WORK}/tools/${name}`;
  if (!existsSync(file)) continue;
  latest[platform] = {
    version: VERSION,
    url: `/tools/${name}`,
    sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
    size: statSync(file).size,
  };
}
// The plain window, for a computer where the usual one does not open. It belongs to
// the version it was built with, so a release without it takes the link away.
const basic = `/tools/ChatGoose-Doctor-v${VERSION}-basic.exe`;
if (latest.windows?.version === VERSION && existsSync(WORK + basic)) latest.windows.basic = basic;
const mb = (entry) => (entry ? (entry.size / 1e6).toFixed(0) : '');
const values = {
  __WIN_VERSION__: latest.windows?.version, __WIN_SHA256__: latest.windows?.sha256, __WIN_SIZE__: mb(latest.windows),
  __WIN_BASIC__: latest.windows?.basic ?? '',
  __MAC_VERSION__: latest.macos?.version ?? '', __MAC_SHA256__: latest.macos?.sha256 ?? '', __MAC_SIZE__: mb(latest.macos),
};
let page = readFileSync('tools/connection-doctor/web/d/index.html', 'utf8');
for (const [key, value] of Object.entries(values)) {
  if (value === undefined) throw new Error(`no value for ${key}`);
  page = page.replaceAll(key, value);
}
const script = /<script>([\s\S]*?)<\/script>/.exec(page)[1];
const hash = createHash('sha256').update(script).digest('base64');
const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`;
page = page.replace(/<!-- CSP:.*?-->/, `<meta http-equiv="Content-Security-Policy" content="${policy}">`);
if (/__[A-Z0-9_]+__|<!-- CSP/.test(page)) throw new Error('a placeholder is left in the page');
writeFileSync(`${WORK}/index.html`, page);
writeFileSync(`${WORK}/latest.json`, `${JSON.stringify(latest, null, 2)}\n`);
JS
cat "$work/latest.json"

if [[ -n $dry ]]; then
  out=${DOCTOR_DRY_OUT:-}
  [[ -z $out ]] || { mkdir -p "$out" && cp "$work/index.html" "$work/latest.json" "$out/" && cp -R "$work/tools" "$out/"; }
  echo "dry run: nothing was uploaded"
  exit 0
fi

echo "== upload"
if remote "test -e $web/tools/$version"; then
  echo "STOP: $version is already published; released files are never replaced" >&2
  exit 1
fi
remote "mkdir -p $web/tools $web/d"
stage=$web/tools/.$version.partial
remote "rm -rf $stage && mkdir $stage"
scp -q "$work"/tools/* "$DOCTOR_SSH:$stage/"
remote "cd $stage && sha256sum -c ./*.sha256 && chown -R root:root $stage && chmod -R u=rwX,go=rX $stage && mv $stage $web/tools/$version"
for pair in "index.html d/index.html" "latest.json latest.json"; do
  read -r from to <<<"$pair"
  scp -q "$work/$from" "$DOCTOR_SSH:$web/$to.new"
  remote "chown root:root $web/$to.new && chmod 644 $web/$to.new && { test ! -e $web/$to || cp -p $web/$to $web/$to.previous; } && mv $web/$to.new $web/$to"
done

echo "== live"
for path in /d/ /cg-diag/v1/latest $(cd "$work/tools" && printf '/tools/%s\n' *.exe *.zip | grep -v '\*'); do
  printf '%-52s %s\n' "$path" "$(curl -sI -o /dev/null -m 20 -w '%{http_code}' "https://diag.gosling-agency.com$path" || true)"
done
