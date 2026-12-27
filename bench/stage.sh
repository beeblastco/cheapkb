#!/usr/bin/env bash
# Rehearses the move to Rust on a test stage with its own data and address. A person runs it with
# their own AWS sign-in, from the repository: bash bench/stage.sh, then bash bench/stage.sh remove
set -euo pipefail

STAGE=rusttest
BRANCH=claude/project-thread-jt1m4w
REPO=$(git rev-parse --show-toplevel)
WORK=${STAGE_WORK:-$HOME/.cheapkb-$STAGE}
RUST_VERSION=1.100.1

die() {
  echo "$1" >&2
  exit 1
}

deploy_watched() {
  step "Switching to $2 while calling the API"
  (cd "$WORK/$1" && bun "$WORK/new/bench/stage.ts" watch "$3" -- bunx sst deploy --stage "$STAGE") || failed=1
}

prepare() {
  git -C "$REPO" fetch -q origin main "$BRANCH"
  [ -d "$WORK/$1" ] || git -C "$REPO" worktree add -q --detach "$WORK/$1" "origin/$2"
  git -C "$WORK/$1" checkout -qf --detach "origin/$2"
  # Code files are shared by content with production, so removing this stage must keep them.
  extra='$transform(aws.s3.BucketObjectv2, (_, options) => { options.retainOnDelete = true; });'
  # SST would store source maps under a path the limited key can't write, so they stay in the bundle.
  extra+=' $transform(sst.aws.Function, (fn) => { if (fn.runtime !== "rust") fn.nodejs = { ...fn.nodejs, sourcemap: true }; });'
  # SST shortens one long log group name to cheap-, which the limited key can't create.
  extra+=' $transform(aws.cloudwatch.LogGroup, (group) => { group.name = $util.output(group.name).apply((name) => name?.replace("/cheap-", "/cheapkb-")); });'
  [ -z "${ROLE_BOUNDARY:-}" ] || extra+=' $transform(aws.iam.Role, (role) => { role.permissionsBoundary = process.env.ROLE_BOUNDARY; });'
  EXTRA=$extra perl -i -pe 's/^  run: async function \(\) \{$/$& $ENV{EXTRA}/' "$WORK/$1/sst.config.ts"
  grep -q retainOnDelete "$WORK/$1/sst.config.ts" || die "sst.config.ts changed, so this script must too."
  (cd "$WORK/$1" && bun install --frozen-lockfile --ignore-scripts)
}

round() {
  step "Testing $1"
  (cd "$WORK/new" && bun bench/stage.ts round "$2") || failed=1
}

step() {
  printf '\n%s %s\n' "$(date +%H:%M:%S)" "$1"
}

# Only these are read from .env, so the test stage sends no analytics and touches no domain.
for name in AWS_ACCOUNT_ID AWS_PROFILE AWS_REGION; do
  if [ -z "${!name:-}" ] && [ -f "$REPO/.env" ]; then
    value=$(sed -n "s/^$name=//p" "$REPO/.env" | tail -1 | tr -d "\"'\r")
    [ -z "$value" ] || export "$name=$value"
  fi
done
unset DOMAIN DEPLOY_ROLE_REPO POSTHOG_KEY
# The deploy job's settings, since the worktrees have no .env.
eval "$(sed -nE 's/^  ((BEDROCK|CHUNK|EMBED|MAX|VECTOR)[A-Z_0-9]*): "?([^"]*)"?$/export \1=\3/p' "$REPO/.github/workflows/deploy.yml")"
export AWS_REGION=${AWS_REGION:-us-east-1}
export AWS_DEFAULT_REGION=$AWS_REGION
for tool in git bun aws jq; do
  command -v "$tool" >/dev/null || die "Install $tool first."
done
# In a cloud sandbox the proxy signs only this one call, with the key access.sh made.
if [ "${AWS_ACCESS_KEY_ID:-}" = proxy-injected ]; then
  sts=(aws sts --region us-west-2 --endpoint-url https://sts.us-west-2.amazonaws.com)
  AWS_ACCOUNT_ID=$("${sts[@]}" get-caller-identity --query Account --output text) || die "The AWS key is not saved yet, or not in the right way."
  export AWS_ACCOUNT_ID ROLE_BOUNDARY=arn:aws:iam::$AWS_ACCOUNT_ID:policy/claude-rusttest-boundary
  keys=$("${sts[@]}" assume-role --role-arn "arn:aws:iam::$AWS_ACCOUNT_ID:role/claude-rusttest" --role-session-name stage --duration-seconds 7200 --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text)
  read -r AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN <<<"$keys"
  export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
fi
[ -n "${AWS_ACCOUNT_ID:-}" ] || die "Set AWS_ACCOUNT_ID in .env first."
caller=$(aws sts get-caller-identity --query Account --output text) || die "Sign in to AWS first."
[ "$caller" = "$AWS_ACCOUNT_ID" ] || die "You are signed in to another AWS account than AWS_ACCOUNT_ID."
mkdir -p "$WORK"

if [ "${1:-}" = remove ]; then
  prepare new "$BRANCH"
  (cd "$WORK/new" && bunx sst remove --stage "$STAGE")
  # Lambda's log groups can outlive the stage.
  for group in $(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/cheapkb-$STAGE-" --query 'logGroups[].logGroupName' --output text); do
    aws logs delete-log-group --log-group-name "$group"
  done
  echo "The test stage is gone. You can delete $WORK too."
  exit 0
fi

command -v rustup >/dev/null && command -v cargo-lambda >/dev/null || die "Install Rust from https://rustup.rs and cargo-lambda first. On a Mac: brew install cargo-lambda/tap/cargo-lambda"
export RUSTUP_TOOLCHAIN=$RUST_VERSION
rustup toolchain install "$RUST_VERSION" --profile minimal --target aarch64-unknown-linux-gnu
export STATE=$WORK/state-$(date +%s).json NAME_PREFIX=cheapkb-$STAGE
failed=0
prepare old main
prepare new "$BRANCH"
step "Building the Rust backend"
(cd "$WORK/new/functions" && cargo lambda build --release --arm64 --locked)
step "Creating the test stage with the old backend"
(cd "$WORK/old" && bunx sst deploy --stage "$STAGE")
API_URL=$(jq -r .apiEndpoint "$WORK/old/.sst/outputs.json")
web=$(jq -r .webEndpoint "$WORK/old/.sst/outputs.json")
export API_URL NAME_SUFFIX=$AWS_ACCOUNT_ID-$AWS_REGION

round "the old backend" oldfirst
deploy_watched new Rust torust
round "Rust" rustfirst
deploy_watched old "the old backend" toold
round "the old backend on what Rust stored" oldsecond
deploy_watched new "Rust again" again
round "Rust again" rustsecond

# A function can swallow a refused AWS call, so the logs are searched too.
step "Looking for refused AWS calls and crashes in the logs"
for group in $(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/cheapkb-$STAGE-" --query 'logGroups[].logGroupName' --output text); do
  for pattern in AccessDenied "not authorized" panicked "Runtime exited" "Task timed out"; do
    lines=$(aws logs filter-log-events --log-group-name "$group" --filter-pattern "\"$pattern\"" --query 'events[].message' --output text)
    if [ -n "$lines" ] && [ "$lines" != None ]; then
      failed=1
      echo "$group: $pattern: ${lines:0:1000}"
    fi
  done
done

if [ "$failed" = 0 ]; then echo "Everything passed."; else echo "Some checks failed, see above."; fi
echo "The test stage now runs Rust. Try signing in and uploading a file: $web"
echo "Then delete the stage: bash $WORK/new/bench/stage.sh remove"
exit "$failed"
