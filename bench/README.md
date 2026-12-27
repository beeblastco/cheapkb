# Backend benchmark and old-vs-new end-to-end tests

Runs the TypeScript and the Rust backend side by side against local fakes. Only the test stage at the end reaches AWS.

## Run it

Needs Linux with root, Java and cgroup v1. Docker is not used.

```bash
sudo bench/setup.sh [git ref of the TypeScript version] [path to the Rust bootstrap]
node bench/e2e.ts node rust
node bench/measure.ts node --out /tmp/node.json
node bench/measure.ts rust --out /tmp/rust.json
```

- `e2e.ts` runs every flow in `flows.ts` on both versions and prints each response, table row, stored object or queue message that differs. `BENCH_FLOWS=auth,search` runs only some flows.
- `measure.ts` takes `--only "query,query image"`, `--only journeys` or `--only heavy`, `--skip-journeys`, `--cold N`, `--warm N`, `--memory pipeline=512` and `--scale N` for the assumed service latency.
- `BENCH_SLOT=1` moves every port, so a second run can work beside the first.

`setup.sh` prepares `/root/lab` (or `BENCH_LAB`): the Lambda Node.js 22 image, DynamoDB Local, a local certificate authority and the bundled TypeScript functions.

## What is real and what is assumed

- **Measured:** wall time, CPU time, init time and peak memory of each function. The TypeScript version runs in the real Lambda image, and both get the CPU share Lambda gives their memory size (one vCPU at 1,769 MB), with at least one vCPU during init.
- **Assumed:** service response times, set in `aws.ts`. DynamoDB 4 to 14 ms, S3 20 to 40 ms plus transfer at 100 MB/s, S3 Vectors 60 to 100 ms, Bedrock 120 ms plus 8 ms per extra input, SQS 6 to 10 ms.
- **Calculated:** cost, from the us-east-1 prices in `cost.ts`, without the free tier or CloudWatch Logs.

Compare the two versions with these numbers. Do not read them as a promise of production latency. The benchmark runs on x86_64, so it cannot show a speed difference between x86_64 and arm64.

## How the fakes stay honest

The fake AWS checks SigV4 on every request, presigned link and POST policy, and rejects an unknown filter operator or operation instead of guessing. DynamoDB is AWS's own DynamoDB Local.
Ids, tokens, timestamps and the order of lists AWS leaves unordered differ between two correct runs, so `normalize.ts` evens them out before the comparison.

## Rehearse on a real test stage

```bash
bash bench/stage.sh
bash bench/stage.sh remove
```

A person runs this with their own AWS sign-in. It deploys a stage called `rusttest` with its own tables, files, vectors, queues and address, so production data is never touched. Lambda concurrency and the Bedrock quota are limits of the whole AWS account, so the stage shares those with production.

It deploys the old backend, switches to Rust, back and forward again. After each switch `stage.ts` tests upload, search, tags, folders, reindexing, MCP, delete and that another customer sees nothing, and that files stored by the other backend still work. During each switch it keeps calling the API and counts every failed request. A file whose queue message was in flight when the pipeline function was replaced is indexed about 15 minutes later, so that check can take a while. Signing in needs a person, so try that by hand at the web address it prints.

It can also run from a cloud sandbox. An AWS administrator first runs `access.sh` in CloudShell, which makes a key that can only take on the `claude-rusttest` role for two hours at a time. Save that key as a network secret of type AWS SigV4 for `sts.us-west-2.amazonaws.com`. The role reaches the test stage by name, the stage's own functions get the same limit, and every API and web address that existed at setup is refused. AWS cannot limit everything by stage: the role can read and add shared code files, add rules for log delivery, and use up account-wide limits. After `stage.sh remove`, run `access.sh remove` and delete the secret.
