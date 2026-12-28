# Deploy

Copy `.env.example` to `.env`, set `AWS_ACCOUNT_ID` to the deployment account, and review the optional model and pricing values.

The deploy compiles the Rust backend for arm64, so it needs [Rust](https://rustup.rs) and [cargo-lambda](https://www.cargo-lambda.info), which brings its own cross-compiler. The first build takes about six minutes, and later ones reuse it.

```bash
aws sts get-caller-identity --query Account --output text
bunx sst deploy --stage production
```

The caller account must match `AWS_ACCOUNT_ID`. The deployment output includes the web address and the API base URL, `/v1` included.

The deployer owns plan configuration. Update the seeded default plan in `sst.config.ts` and deploy; existing accounts use its current price and allowance, and accounts on a removed plan fall back to it. Users cannot create or assign plans through the API.

## Custom domain

Set `DOMAIN` to serve production on it: the web app on `DOMAIN` and the API on `api.DOMAIN/v1`. SST creates the certificates and DNS records, so the deploy account needs a Route53 public hosted zone for `DOMAIN`. When the parent domain lives in another account, create the zone in the deploy account, then delegate to it with an NS record in the parent zone:

```bash
aws route53 create-hosted-zone --name cheapkb.example.com --caller-reference "$(date +%s)"
```

Leave `DOMAIN` unset to keep the CloudFront and API Gateway URLs. Other stages always use those. Shoo tokens are scoped to the web app origin, so moving to a domain signs every user out once.

## Bedrock

`BEDROCK_EMBEDDING_MODEL` defaults to `us.cohere.embed-v4:0`. Enable access to Cohere Embed v4 in Amazon Bedrock in the deployment account before deploying; the Pipeline and Query Lambdas call it directly.

`BEDROCK_SPARE_MODEL` is off by default. Set it to `global.cohere.embed-v4:0` and searches and indexing ask AWS's global profile when the usual limits refuse them. It has a limit of its own, listed in Service Quotas as "Global cross-region model inference requests per minute for Cohere Embed V4". The vectors are the same, but AWS may then process the text in any of its commercial regions, so keep it off when text must stay in one geography. In GitHub Actions it is the repository variable of the same name.

Production keeps short-lived Bedrock diagnostic logs in S3.

## Analytics

Set `POSTHOG_KEY` (a PostHog project token) to send product analytics; `POSTHOG_HOST` defaults to `https://eu.i.posthog.com`. Leave the key unset to send nothing. The web app bundles PostHog's no-external build, so no PostHog script loads at runtime; its Content Security Policy only adds the ingest host and the matching assets host, which serves the project config, to `connect-src`. Session replay and surveys need PostHog's external scripts, so they are not available.

## CI

Merges to `main` deploy through GitHub Actions in the `production` environment, only after the Check, Secrets scan, Proofs and Kani jobs pass. On a pull request the Proofs job skips its steps when nothing under `proofs/` changed; on `main` it always runs. Besides lint, knip, format, typecheck, clippy and tests, Check builds the web app, fails when its JavaScript moves past `scripts/bundle-budgets.json`, and boots the build in headless Chromium against a mocked API, failing on page errors, CSP violations, missing rows or React renders that move off `scripts/render-budgets.json`. The deploy job assumes a `github-deploy` IAM role with short-lived tokens from GitHub's OIDC provider.

The role has administrator access, so production creates it only when `DEPLOY_ROLE_REPO` names a repository (`owner/name`), and it trusts only that repository's `production` environment. Leave it unset if you do not deploy from GitHub Actions. Keep it set for every production deploy, local ones included, once CI uses the role: a deploy without it deletes the role and the GitHub OIDC provider.

Earlier versions always created this role and trusted `beeblastco/cheapkb`. If you deployed one to your own account, deploy again to remove the role or to point it at your repository.

Run the first production deploy locally with `DEPLOY_ROLE_REPO` set, since it creates that role. Then set `AWS_ACCOUNT_ID` as a repository secret and the role ARN (the `deployRoleArn` output) as the `AWS_DEPLOY_ROLE_ARN` variable.

CI does not read `.env`. Its configuration is the `env` block in `.github/workflows/deploy.yml` and the `DOMAIN` in its deploy step, plus the optional `POSTHOG_KEY` and `POSTHOG_HOST` repository variables.
