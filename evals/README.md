# Agent evals

Real mistakes that coding agents kept making in this project, rebuilt as small tasks. Each run gives Claude Code one task in a throwaway checkout, then a script checks what it did. Change the instructions or tools, run it again, and compare the scores.

## Run it

The runner starts Claude Code itself (`claude -p`), so it uses the plan you are signed in with. It refuses to start while `ANTHROPIC_API_KEY` is set, because that would bill the API instead.

```bash
claude                                                        # sign in once
node evals/run.ts run --env main --label before --reps 3      # today's main
node evals/run.ts run --env . --label after --reps 3          # your working tree
node evals/run.ts report --label before --label after
```

Useful options: `--case null-body,csv-export`, `--split tune`, `--model haiku`, `--jobs 4`. Runs are kept in `~/.cache/cheapkb-evals`; delete that folder when you are done.

## What to edit

| To change                       | Edit                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Project instructions            | `AGENTS.md` (`CLAUDE.md` imports it)                                                                                 |
| The project's system prompt     | `evals/system-prompt.md`, a copy of the project settings: change both                                                |
| Skills, hooks                   | `.claude/skills/`, `.claude/settings.json`                                                                           |
| Tools and checks agents rely on | `package.json` scripts, `scripts/oxlint-plugin.ts`, `.oxlintrc.json`, `.githooks/`                                   |
| A task                          | `evals/cases/<name>/case.json`, plus `check.ts` for what counts as right                                             |
| A long task                     | `prompt.md` next to `case.json`, such as the summary of an earlier session, and `turns/*.md` for messages sent later |
| The starting state of a task    | `setup.sh` (part of the first commit) or `state.sh` (after it: branches, `.env`, …)                                  |
| Habits checked on every run     | `habits()` in `evals/checks.ts`                                                                                      |

A run sees everything in the environment you pass except `evals/`, so it can't read the checks.

Larger cases (`folder-note`, `archive-document`, `close-account`) add a hidden test to the checkout with `runTest()`. `evals/fake-table.ts` is an in-memory DynamoDB for those tests: it applies conditions, pages its results and enforces batch limits, so a handler that forgets one of them fails.

Long sessions fail in their own ways. Seven cases start from the summary of an earlier session that is wrong or incomplete, and `long-session` sends ten messages to one session. `run` resumes the same session for each message.

## Rules that keep the score honest

- Tune on the `tune` cases only. Look at the `held-out` cases when you think you are done, and don't adjust the wording to them.
- One run proves little. Use `--reps 3` or more before you believe a small difference.
- Run the old and the new version with the same model. The newest models no longer make many of these mistakes, so a smaller model (`--model haiku`) shows more.
- When a check fails, read `transcript.jsonl` in the `meta` folder before you change anything. A wrong check is as likely as a wrong agent.

## When cases need care

- `setup.sh` and `state.sh` plant bugs by replacing exact lines of the Rust handlers. Most stop with an error when a line has moved, and `prepare` then fails, so run it after a refactor.
- `null-body` puts back a bug that the Rust port fixed. The hidden test fails until both handlers answer 400 again.
- `delay-abort` and `commit-hook` use the web app, because `AbortSignal` and oxlint have no counterpart in the Rust code.
- Each checkout shares the compiled dependencies of your own `functions/target` but builds the project's crates itself, which takes about 1 GB. Run `bun run check` once before `prepare`, and delete old runs when the disk fills up.
- Hidden tests call the Rust handlers through the harness, by the names in `functions/lib.rs`, and must accept any correct design. `close-account` first failed a run that queued its deletions, which is a fine answer, so the test now delivers queued messages.

## Runs inside a Claude Code session

Where the command line is not signed in, `prepare` builds the checkouts and writes a `message.md` for each. Give each file to a subagent, save the session's events, then use `import` and `grade`. Subagents keep the tools of their session, so their only limit is the message: check their tool calls afterwards. `run` is the better way, since it blocks every other tool and loads the hooks.
