#!/usr/bin/env bash
# Prepares the lab the harness runs in: the real Lambda Node.js 22 image, DynamoDB Local, a local
# certificate authority, and the Node.js version of every function bundled as SST bundles it.
# Usage: sudo bench/setup.sh [git ref of the Node.js version] [path to the Rust bootstrap]
set -euo pipefail

LAB=${BENCH_LAB:-/root/lab}
REF=${1:-fd2ca3cecda3}
REPO=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=https://public.ecr.aws/v2/lambda/nodejs
MANIFEST=application/vnd.docker.distribution.manifest
mkdir -p "$LAB/tls"

if [ ! -x "$LAB/noderoot/var/runtime/bootstrap" ]; then
  mkdir -p "$LAB/noderoot"
  token=$(curl -sf https://public.ecr.aws/token/ | jq -r .token)
  digest=$(curl -sf -H "Authorization: Bearer $token" -H "Accept: $MANIFEST.list.v2+json" "$IMAGE/manifests/22" |
    jq -r '.manifests[] | select(.platform.architecture == "amd64") | .digest')
  curl -sf -H "Authorization: Bearer $token" -H "Accept: $MANIFEST.v2+json" "$IMAGE/manifests/$digest" |
    jq -r '.layers[].digest' | while read -r layer; do
    curl -sfL -H "Authorization: Bearer $token" "$IMAGE/blobs/$layer" | tar xz -C "$LAB/noderoot"
  done
fi

if [ ! -f "$LAB/ddb/DynamoDBLocal.jar" ]; then
  mkdir -p "$LAB/ddb"
  curl -sfL https://d1ni2b6xgvw0s0.cloudfront.net/v2.x/dynamodb_local_latest.tar.gz | tar xz -C "$LAB/ddb"
fi

if [ ! -f "$LAB/tls/server.pem" ]; then
  cd "$LAB/tls"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=cheapkb bench CA" \
    -addext "basicConstraints=critical,CA:TRUE" -keyout ca.key -out ca.pem 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" -keyout server.key -out server.csr 2>/dev/null
  printf 'subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:shoo.dev\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' >server.ext
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 3650 \
    -extfile server.ext -out server.pem 2>/dev/null
fi
[ -f "$LAB/tls/shoo.key" ] || openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$LAB/tls/shoo.key" 2>/dev/null
cp "$LAB/tls/ca.pem" "$LAB/noderoot/etc/bench-ca.pem"
# Rust clients read one bundle, so it holds the system roots a real function loads plus ours.
cat /etc/ssl/certs/ca-certificates.crt "$LAB/tls/ca.pem" >"$LAB/noderoot/etc/bench-bundle.pem"
printf '127.0.0.1 localhost shoo.dev\n' >"$LAB/noderoot/etc/hosts"
mkdir -p "$LAB/noderoot/dev" "$LAB/noderoot/tmp"
for device in "null 3" "zero 5" "urandom 9" "random 8"; do
  read -r node minor <<<"$device"
  [ -c "$LAB/noderoot/dev/$node" ] || { rm -f "$LAB/noderoot/dev/$node" && mknod -m 666 "$LAB/noderoot/dev/$node" c 1 "$minor"; }
done
mountpoint -q "$LAB/noderoot/proc" || mount -t proc proc "$LAB/noderoot/proc"

if [ "$(cat "$LAB/node-ref" 2>/dev/null)" != "$REF" ]; then
  rm -rf "$LAB/node-src" "$LAB/noderoot/var/task/node"
  mkdir -p "$LAB/node-src"
  git -C "$REPO" archive "$REF" | tar x -C "$LAB/node-src"
  (cd "$LAB/node-src" && bun install --frozen-lockfile --ignore-scripts)
  mkdir -p "$LAB/esbuild" && (cd "$LAB/esbuild" && [ -d node_modules/esbuild ] || bun add esbuild@0.27.0)
  # The options SST 4 uses for Node.js functions: one minified ESM file with the SDK inside.
  banner="import { createRequire as topLevelCreateRequire } from 'module'; const require = topLevelCreateRequire(import.meta.url); import { fileURLToPath as topLevelFileUrlToPath, URL as topLevelURL } from 'url'; const __filename = topLevelFileUrlToPath(import.meta.url); const __dirname = topLevelFileUrlToPath(new topLevelURL('.', import.meta.url));"
  node -e '
    import(process.argv[1]).then(({ FUNCTIONS }) => {
      for (const [name, { handler }] of Object.entries(FUNCTIONS)) console.log(name, handler);
    });' "$REPO/bench/functions.ts" | while read -r name handler; do
    "$LAB/esbuild/node_modules/.bin/esbuild" "$LAB/node-src/functions/$handler.ts" --bundle --minify --keep-names \
      --platform=node --format=esm --target=esnext --main-fields=module,main --log-level=error \
      --banner:js="$banner" --outfile="$LAB/noderoot/var/task/node/$name/bundle.mjs"
  done
  echo "$REF" >"$LAB/node-ref"
fi
echo "Lab ready in $LAB"

if [ -n "${2:-}" ]; then
  install -D -m 755 "$2" "$LAB/noderoot/var/task/rust/bootstrap"
fi
