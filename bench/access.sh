#!/usr/bin/env bash
# Lets a cloud sandbox run stage.sh with a key that reaches only the test stage. An AWS
# administrator runs it in CloudShell: bash access.sh, and bash access.sh remove afterwards.
set -euo pipefail

NAME=claude-rusttest
REGION=us-east-1
STAGE=cheapkb-rusttest
export AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION AWS_PAGER=""

die() {
  echo "$1" >&2
  exit 1
}

# Ids of everything that exists today, as JSON resource names, so the policy can refuse them.
existing() {
  local prefix=$1
  shift
  "$@" --output json | jq -c --arg prefix "$prefix" '[.[]? | $prefix + .]'
}

remove() {
  local key
  if aws iam get-user --user-name "$NAME" >/dev/null 2>&1; then
    for key in $(aws iam list-access-keys --user-name "$NAME" --query 'AccessKeyMetadata[].AccessKeyId' --output text); do
      aws iam delete-access-key --user-name "$NAME" --access-key-id "$key"
    done
    aws iam delete-user-policy --user-name "$NAME" --policy-name assume 2>/dev/null || true
    aws iam delete-user --user-name "$NAME"
  fi
  if aws iam get-role --role-name "$NAME" >/dev/null 2>&1; then
    for key in $(aws iam list-role-policies --role-name "$NAME" --query 'PolicyNames[]' --output text); do
      aws iam delete-role-policy --role-name "$NAME" --policy-name "$key"
    done
    aws iam delete-role --role-name "$NAME"
  fi
  if aws iam get-policy --policy-arn "$boundary" >/dev/null 2>&1; then
    aws iam delete-policy --policy-arn "$boundary" ||
      die "The test stage still exists, so its limit stays. Delete the stage first, then run this again."
  fi
}

account=$(aws sts get-caller-identity --query Account --output text)
boundary=arn:aws:iam::$account:policy/$NAME-boundary
if [ "${1:-}" = remove ]; then
  remove
  echo "The key and its permissions are gone."
  exit 0
fi
aws lambda get-function --function-name "cheapkb-ingest-adapter-$account-$REGION" >/dev/null 2>&1 ||
  die "Production cheapkb is not in this AWS account, so nothing was created."
if aws iam get-user --user-name "$NAME" >/dev/null 2>&1; then
  die "The $NAME user exists already. Run this with remove first."
fi

apis=$(aws apigatewayv2 get-apis --query 'Items[].ApiId' --output json |
  jq -c --arg region "$REGION" '[.[]? | "arn:aws:apigateway:\($region)::/apis/\(.)", "arn:aws:apigateway:\($region)::/apis/\(.)/*", "arn:aws:apigateway:\($region)::/tags/*\(.)*"]')
cdns=$(existing "arn:aws:cloudfront::$account:distribution/" aws cloudfront list-distributions --query 'DistributionList.Items[].Id')
stores=$(existing "" aws cloudfront list-key-value-stores --query 'KeyValueStoreList.Items[].ARN')
controls=$(existing "arn:aws:cloudfront::$account:origin-access-control/" aws cloudfront list-origin-access-controls --query 'OriginAccessControlList.Items[].Id')
headers=$(existing "arn:aws:cloudfront::$account:response-headers-policy/" aws cloudfront list-response-headers-policies --type custom --query 'ResponseHeadersPolicyList.Items[].ResponseHeadersPolicy.Id')
kept=$(jq -cn --argjson a "$apis" --argjson b "$cdns" --argjson c "$stores" --argjson d "$controls" --argjson e "$headers" '$a + $b + $c + $d + $e')
[ "$(jq length <<<"$kept")" -gt 0 ] || die "Production's API and web address were not found, so nothing was created."

# What the stage's own functions may ever do, whatever policy they are given.
limits=$(jq -cn --arg account "$account" --arg region "$REGION" --arg stage "$STAGE" '{
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Action: ["dynamodb:*", "lambda:InvokeFunction", "logs:*", "s3:*", "s3vectors:*", "sqs:*"],
      Resource: [
        "arn:aws:dynamodb:\($region):\($account):table/\($stage)-*",
        "arn:aws:lambda:\($region):\($account):function:\($stage)-*",
        "arn:aws:logs:\($region):\($account):log-group:/aws/lambda/\($stage)-*",
        "arn:aws:s3:::\($stage)-*",
        "arn:aws:s3vectors:\($region):\($account):bucket/\($stage)-*",
        "arn:aws:sqs:\($region):\($account):\($stage)-*"
      ]
    },
    {
      Effect: "Allow",
      Action: "bedrock:InvokeModel",
      Resource: ["arn:aws:bedrock:\($region):\($account):inference-profile/us.cohere.embed-v4:0", "arn:aws:bedrock:*::foundation-model/cohere.embed-v4:0"]
    }
  ]
}')

# The stage's named resources, the roles above, and the few things AWS cannot limit by name.
access=$(jq -cn --arg account "$account" --arg region "$REGION" --arg stage "$STAGE" --arg boundary "$boundary" --argjson kept "$kept" '
  "arn:aws:iam::\($account):role/\($stage)-*" as $roles |
  {
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Action: ["cloudformation:*", "dynamodb:*", "lambda:*", "logs:*", "s3:*", "s3vectors:*", "scheduler:*", "sqs:*"],
      Resource: [
        "arn:aws:cloudformation:\($region):\($account):stack/\($stage)-*",
        "arn:aws:dynamodb:\($region):\($account):table/\($stage)-*",
        "arn:aws:lambda:\($region):\($account):function:\($stage)-*",
        "arn:aws:logs:\($region):\($account):log-group:/aws/lambda/\($stage)-*",
        "arn:aws:logs:\($region):\($account):log-group:/aws/vendedlogs/apis/\($stage)-*",
        "arn:aws:s3:::\($stage)-*",
        "arn:aws:s3vectors:\($region):\($account):bucket/\($stage)-*",
        "arn:aws:scheduler:\($region):\($account):schedule/default/\($stage)-*",
        "arn:aws:sqs:\($region):\($account):\($stage)-*"
      ]
    },
    {
      Effect: "Allow",
      Action: ["iam:AttachRolePolicy", "iam:CreateRole", "iam:PutRolePolicy"],
      Resource: $roles,
      Condition: { StringEquals: { "iam:PermissionsBoundary": $boundary } }
    },
    {
      Effect: "Allow",
      Action: ["iam:DeleteRole", "iam:DeleteRolePolicy", "iam:DetachRolePolicy", "iam:GetRole", "iam:GetRolePolicy", "iam:ListAttachedRolePolicies", "iam:ListInstanceProfilesForRole", "iam:ListRolePolicies", "iam:ListRoleTags", "iam:TagRole", "iam:UntagRole"],
      Resource: $roles
    },
    {
      Effect: "Allow",
      Action: "iam:PassRole",
      Resource: $roles,
      Condition: { StringEquals: { "iam:PassedToService": ["lambda.amazonaws.com", "scheduler.amazonaws.com"] } }
    },
    {
      Effect: "Allow",
      Action: ["lambda:CreateEventSourceMapping", "lambda:DeleteEventSourceMapping", "lambda:UpdateEventSourceMapping"],
      Resource: "*",
      Condition: { ArnLike: { "lambda:FunctionArn": "arn:aws:lambda:\($region):\($account):function:\($stage)-*" } }
    },
    {
      Effect: "Allow",
      Action: ["lambda:ListTags", "lambda:TagResource"],
      Resource: "arn:aws:lambda:\($region):\($account):event-source-mapping:*"
    },
    {
      Effect: "Allow",
      Action: ["cloudfront:Get*", "cloudfront:List*", "lambda:GetEventSourceMapping", "lambda:ListEventSourceMappings", "logs:CreateLogDelivery", "logs:DeleteLogDelivery", "logs:DescribeLogGroups", "logs:DescribeResourcePolicies", "logs:GetLogDelivery", "logs:ListLogDeliveries", "logs:PutResourcePolicy", "logs:UpdateLogDelivery"],
      Resource: "*"
    },
    {
      Effect: "Allow",
      Action: "cloudfront:*",
      Resource: [
        "arn:aws:cloudfront::\($account):distribution/*",
        "arn:aws:cloudfront::\($account):function/\($stage)-*",
        "arn:aws:cloudfront::\($account):key-value-store/*",
        "arn:aws:cloudfront::\($account):origin-access-control/*",
        "arn:aws:cloudfront::\($account):response-headers-policy/*"
      ]
    },
    {
      Effect: "Allow",
      Action: "cloudfront-keyvaluestore:*",
      Resource: "arn:aws:cloudfront::\($account):key-value-store/*"
    },
    {
      Effect: "Allow",
      Action: "apigateway:*",
      Resource: ["arn:aws:apigateway:\($region)::/apis", "arn:aws:apigateway:\($region)::/apis/*", "arn:aws:apigateway:\($region)::/tags/*"]
    },
    { Effect: "Deny", Action: ["apigateway:*", "cloudfront-keyvaluestore:*", "cloudfront:*"], Resource: $kept },
    { Effect: "Allow", Action: ["s3:GetBucketLocation", "s3:ListBucket", "s3:ListBucketVersions"], Resource: ["arn:aws:s3:::sst-asset-*", "arn:aws:s3:::sst-state-*"] },
    { Effect: "Allow", Action: ["s3:GetObject*", "s3:PutObject*"], Resource: "arn:aws:s3:::sst-asset-*/assets/*" },
    { Effect: "Allow", Action: ["s3:DeleteObject*", "s3:GetObject*", "s3:PutObject*"], Resource: "arn:aws:s3:::sst-state-*/*/cheapkb/rusttest*" },
    { Effect: "Allow", Action: "ssm:GetParameter", Resource: "arn:aws:ssm:\($region):\($account):parameter/sst/bootstrap" },
    { Effect: "Allow", Action: ["ssm:DeleteParameter", "ssm:GetParameter", "ssm:PutParameter"], Resource: "arn:aws:ssm:\($region):\($account):parameter/sst/passphrase/cheapkb/rusttest" }
  ]
}')
[ "${#access}" -le 10240 ] || die "The policy is too long for AWS, so nothing was created."
trust=$(jq -cn --arg user "arn:aws:iam::$account:user/$NAME" '{ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { AWS: $user }, Action: "sts:AssumeRole" }] }')
assume=$(jq -cn --arg role "arn:aws:iam::$account:role/$NAME" '{ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Resource: $role }] }')

aws iam create-policy --policy-name "$NAME-boundary" --policy-document "$limits" >/dev/null
aws iam create-user --user-name "$NAME" >/dev/null
aws iam put-user-policy --user-name "$NAME" --policy-name assume --policy-document "$assume"
# A new user takes a few seconds to be known everywhere in AWS.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  sleep 5
  aws iam create-role --role-name "$NAME" --max-session-duration 7200 --assume-role-policy-document "$trust" >/dev/null 2>&1 && break
done
aws iam put-role-policy --role-name "$NAME" --policy-name stage --policy-document "$access"
aws iam create-access-key --user-name "$NAME" --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text |
  { read -r id secret && printf '\nAccess key ID:     %s\nSecret access key: %s\n\nSave both as a network secret, never in a chat.\n' "$id" "$secret"; }
