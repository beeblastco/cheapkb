The current project name is `cheapkb`: a dirt-cheap, production-grade RAG knowledge base.

## Core principles

Weigh every feature, suggestion, dependency and AWS service against these five. When they conflict, pick price, then search quality, then processing speed. Never trade away security or drop search below principle 2.

1. **Dirt cheap.** Serverless and pay-per-use only (S3 Vectors, Lambda, SQS, DynamoDB, API Gateway), with no idle compute cost, so a quiet month pays only for stored data and aims to fit the free tier. A new feature reuses what we already pay for before it adds a service.
2. **Production-quality search.** Not best-in-class, but good enough for businesses under real, high traffic, never an MVP or a proof of concept. Results stay correct and complete under load, retries, duplicates and concurrent requests.
3. **Fast for the user, cheap to scale.** Setup, the web app and uploads respond fast, through lean handlers, few round trips, batching and fast cold starts. Parsing, chunking, indexing and querying may run slower when that buys better results or a lower price. Large uploads of many files still process in parallel, and everything scales out with no capacity planning.
4. **One-prompt setup.** A new user deploys and searches from a single prompt or command, with no manual console steps and safe defaults. Connecting from the web app, the API or an agent works immediately.
5. **Secure and private per customer.** Every customer's documents, vectors and metadata are scoped to that customer on every read and write, and encrypted at rest. No request, filter or log can show one customer another's data. This is a hard constraint: never trade it for cost, speed or convenience.

IaC using sst. Configure the target AWS account with the `AWS_ACCOUNT_ID` env var and your AWS credentials (a named profile or access keys). When `AWS_ACCOUNT_ID` is set, `sst.config.ts` refuses to deploy to any other account.

Before every AWS CLI or SST interaction, verify with `aws sts get-caller-identity` that the caller matches your configured `AWS_ACCOUNT_ID`, and abort on any mismatch. Resource names embed the account id, so a wrong caller silently provisions a parallel copy of the stack. If resources are accidentally created in another account, inventory and remove them immediately rather than retaining stale stages or endpoints.

The .env file is used to store the environment variables. The sst.config.ts will load the env variables from the .env file.

README.md is the entry point. Architecture lives in docs/ARCHITECTURE.md, billing in docs/BILLING.md, deploy in docs/DEPLOY.md, the API in docs/openapi.yaml and the proofs in proofs/README.md. Update the matching doc on any behaviour change, so none goes stale.

Do not use dash comments, banner comments, separate comments in the code.

Write simple code, priority duplicate code for readability, no abstraction, no custom type, interface when can use library, dependancy.

functions folder hold all the lambda functions logic, written in Rust. Each folder inside represent a separate function, and all of them ship in one binary that picks its handler from `CHEAPKB_FUNCTION`. Do not create a config file for share configuration, use the sst.config.ts file as a configuration file. Use utils.rs for shared small logics between functions, aws.rs for the AWS clients, `functions/logic` for the pure rules the proofs model and `functions/documents` for file parsing. The web app, the tests and the scripts stay in TypeScript.

Naming convention AWS Services: <project>-<service_name>-<account_id>-<region>. If we deployed with staging then it will be: <project>-<staging>-<service_name>-<account_id>-<region>

Put all defined const, types, interface at the beginning of the scripts. Next should be the export or main logic of the script. At the bottom of the scripts should be private, internal functions that use inisde the file. All the functions types should be group together or place next together, for example: all async functions should be placed in a rows, next will be all function, etc... Follow strictly this structure behaviour when writing, edit or delete code. Only add comments into key sections, keep comments max 2 lines with clear explaination. All the group function should be in alphabet order to better finding and lookup.

Always check for lint, typescript errors and warnings. Use prettier to format the code.

No sonner or other toast libraries. Errors go through `notify()` in App.tsx, which shows the shadcn Alert in `Notices.tsx` at the top center of the screen. Everything else should be visible and interactive through the main components.

Don't try to add custom gap an stuff as the current shadcn/ui already include the theme and style itself. Try to use default first, only add custom gap, margin, padding when specifically asked.

## Key features

These make cheapkb different from its alternatives, so a change to one is long-term and its owner reviews it.

- Cheap pay-per-use search: serverless only, no idle cost, aims for the free tier.
- One-prompt setup: deploy and search from a single prompt or command.
- Per-customer isolation: every read and write scoped to its owner, encrypted at rest.
- MCP access: agents do what the web app does at `/mcp`, each through its own key with a folder and permissions.
- Folders: S3-style paths on documents that limit search, listing and agent keys.

## Working in the shell

Agents keep losing time to these. `evals/` measures them, so change this list and rerun it there.

- One Bash call returns about 30 KB in total and drops the rest without failing. Print one file per call, never a glob or a list of files, and check `wc -c` before a `cat` or a wide `grep`. `functions/utils.rs`, `functions/mcp/tools.json`, `sst.config.ts`, `docs/openapi.yaml`, `DocumentsCard.tsx` and several tests are too big for one call: search them, or read them in ranges with `sed -n '1,400p'`.
- `docs/ARCHITECTURE.md` has lines of up to 3 KB, so a range of 40 lines already overflows. Find the lines with `grep -n <word> docs/ARCHITECTURE.md | cut -c1-200`, then print at most 8 of them, in a call of their own. The Markdown files have long lines too, so pipe any `grep` over `docs/` through `cut -c1-300`.
- A pipe hides the exit status, so `bun run check | tail` always looks green, and so does `$?` after it. Run `bun run check > check.log 2>&1; echo $?`, then read the log (git ignores it, and `/tmp` is shared with other checkouts). Commit or push only after you saw a 0: `; echo $?` does not stop what follows it, so to do both in one command, join them with `&&` (`bun run check > check.log 2>&1 && git commit -m "..."`), also on the tenth commit of a session. Save one full test run the same way and search the log, instead of running the suite again to see more of it.
- Never print a secret. For `.env`, compare names only (`grep -oE '^[A-Z_0-9]+=' .env`), and pass `--redact` to gitleaks, whose report files hold the values too.
- Before you delete a remote branch, run `git fetch --prune` and `git ls-remote --heads origin`, and delete only what is still there. Merged branches are usually gone already.
- Give a command that can pass 2 minutes a longer timeout, or run it in the background.
- Run tests with `bun run test <file>`, never `bun test`, which skips vitest. Never get past a hook with `--no-verify` or `core.hooksPath`.

## Changing behaviour

- When you fix a bug, search the sibling handlers for the same mistake. Fix it there too, or name each place in your reply.
- An input limit lives in up to three places: the handler, the tool schema in `functions/mcp/tools.json` and `docs/openapi.yaml`. When you change a limit, change it everywhere it already is.
- A new field goes only where the task asks. "API only" means the handler and `docs/openapi.yaml`, so leave the MCP tools alone and say in your reply that agents can't use it yet.

## Checks and automation

- Bun is the package manager: install with `bun install` (and `bun install --cwd web`), run scripts with `bun run`, and never add npm, yarn or pnpm lockfiles.
- While iterating, run only the affected tests (`bun run test tests/query.test.ts`), then `bun run check` once at the end. If nothing changed since a run passed, use that result instead of running it again.
- Run one heavy command at a time per machine: the full tests, the web build, `perf:check`, `rust:check`, a release build or `lake build`.
- Run `bun run check` (oxlint, knip, prettier, tsc, rustfmt, clippy, cargo test, vitest) before calling work done. The backend tests in `tests/` call the Rust handlers through a harness binary, so run `bun run rust:harness` after a Rust change before running vitest alone. After `bun run web:build`, `bun run bundle:check` fails when the initial JavaScript (what `index.html` loads) or the total moves past `scripts/bundle-budgets.json` either way, and `bun run perf:check` boots the build in headless Chromium and fails on page errors or React renders that move off `scripts/render-budgets.json`. Re-record with `bun run bundle:record` or `bun run perf:record` and say why in the PR.
- `.oxlintrc.json` runs `@shadcn/lint` on `web/src`: style shadcn components through their variants and sizes, not by overriding their color, spacing or typography. `web/src/components/ui/**` is exempt.
- `.oxlintrc.json` also enforces `eqeqeq`, `radix`, `no-empty`, `no-implicit-coercion`, `no-plusplus`, `prefer-destructuring`, `import/no-duplicates`, the promise rules and longform object properties (`{ id: id }`). `no-await-in-loop` stays off: pagination, retries, ordered side effects and free-tier throttling are sequential on purpose, so parallelize only when the iterations are independent.
- In `web/src` the React Compiler rules (`set-state-in-effect`, `purity`, `refs`, `immutability` and others) are errors. `scripts/oxlint-plugin.ts` bans em dashes in copy and needs a reason on every `oxlint-disable` or `@ts-expect-error` (`-- reason` or a comment above). It also caps comments at 2 lines and checks the function order above; the files listed as exceptions in `.oxlintrc.json` predate the rules, so shrink that list and never add to it. Unused disable directives fail lint, and `bun run knip` fails on unused files, exports and dependencies.
- `.codeant/configuration.json` turns off CodeAnt's antipattern scan, since oxlint now owns those rules. Its security, secrets, dependency, IaC and docstring scans stay on.
- `bun install` sets `core.hooksPath` to `.githooks`, whose pre-commit runs gitleaks, oxlint, prettier and rustfmt on staged files. `.claude/settings.json` formats and lints every file an agent edits.
- Editing a source line a proof is anchored to fails `bun run rust:check`. Update the model in `proofs/Proofs/*.lean`, run `cd proofs && lake build && lake exe vectors`, and commit the regenerated vectors. See `proofs/README.md`.
- CI runs these jobs on every PR and push. Lint and test runs lint, knip, format, typecheck, clippy and tests, plus a `bun audit` gate on PRs whose allowed advisories expire once a fix ships. Web budgets runs the web build, the bundle budget and the render budget with its CSP check. Check passes only when both do. Secrets scan runs gitleaks. Proofs runs `lake build`, fails on banned words or warnings, and checks the vectors are unchanged. Kani proves the bounded properties in `functions/logic`. `main` deploys to production only after they all pass.

## Performance

Performance is not negotiable. Regressions come from shipping too much JavaScript or data, re-rendering whole lists, effects that copy state into state, and continuously repainting animations.

- Heavy SDKs such as PostHog and pdf.js load lazily, after first paint or on first use.
- Effects only sync with something outside React. Derive values during render, and reset state in the handler that caused the change.
- Rows are memoized and keep their object when a poll leaves them unchanged, so a quiet poll renders nothing.
- The bundle and render budgets are ratchets. When growth is intended, re-record with `bun run bundle:record` or `bun run perf:record` and say why in the PR.

## Tests

- Test behaviour that can break: owner scoping and permission guards, billing and limits, parsing, retries and races, and the logic a bug fix changed. Assert literal expected values, not the formula restated.
- Leave out tests for what types guarantee, trivial logic, copy, Tailwind classes, source strings, smoke runs, mock-call mirrors and deleted features.
- Extend an existing case before adding one, and test at the lowest layer that fails on `main`. The proof vectors cover the modelled logic, so don't repeat their examples by hand.
- A test for a race or a condition must fail without it. Have the mock apply the condition instead of scripting who loses, then remove the condition once and watch the test fail.
- A logic bug gets a failing test first. A purely visual fix gets before/after screenshots, not a test.
