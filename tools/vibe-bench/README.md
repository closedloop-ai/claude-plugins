# Local vibe benchmark and nightly evals

This package owns two local-only measurement paths:

- An on-demand Claude Code start-to-PR benchmark. It is a diagnostic, never a pull request requirement.
- A scheduled change-day eval baseline across Claude Code and Codex. It is the only routine model-driven eval.

No model-calling command runs in CI. CI runs only T0 contract tests, type checking, plugin validation, and the deterministic Codex runner tests. Pull requests do not need a benchmark section, eval evidence, an approval label, or a bypass.

## Behavior scope

`vibe-change-scope.ts` is the shared change-day classifier. Claude Code and Codex load the plugin manifests, skills, agents, hooks, and files those runtime components read or execute. Semantic manifest changes and runtime paths are behavior; a required manifest edit that changes only `version` is not. A behavior change to a closedloop-core skill is also in scope when any non-test, non-documentation vibe runtime source references that skill; reference discovery scans those sources from both repository trees, including future paths that fail closed as runtime behavior, so a new reference needs no allowlist edit. Unreferenced core skills, READMEs, changelogs, docs, evals, tests, fixture helpers, and benchmark infrastructure are non-behavior, except the shared Codex model policy at `plugins/vibe/evals/codex/model-policy.json`, which forces a new nightly lineage. A Markdown reference read by a loaded skill is behavior even when it looks like documentation. An unknown new path under `plugins/vibe` fails closed and triggers the nightly. A path-only classifier cannot prove that a runtime source edit changes comments only, so runtime source remains behavior.

Inspect a diff without making a model call:

```sh
node --experimental-strip-types tools/vibe-bench/src/cli.ts eval-scope <claude-plugins-checkout> <base-ref>
```

## Nightly T2 baseline

The nightly starts from a dedicated clean `main` checkout at fetched `origin/main`. If no behavior path changed since the latest accepted baseline, it prints `SKIPPED` and makes no model call. Otherwise it runs the full corpus once on both runtimes, then reruns only failures at most twice. Claude pins the agent to `claude-sonnet-5-5` and the judge to `claude-opus-5-5`. Ordinary and stateful Codex cells use `gpt-5.6-sol` from `plugins/vibe/evals/codex/model-policy.json`, read by `eval-policy.ts`, the Python runner, and the stateful App Server harness. Ordinary cases remain at low effort, while stateful cells retain their existing effort behavior. The wording grader remains `gpt-6-luna`.

Claude Code 2.1.311's embedded model catalog names the judge model `claude-opus-5-5`. Anthropic's current [models overview](https://platform.claude.com/docs/en/models/overview) lists the same exact Claude API ID, so the runtime catalog and public model catalog agree on the local `claude plugin eval` pin.

The stored artifact contains content-keyed case results, reliability history, the quarantine owner and deadline, separate Claude agent and judge costs, and an atomic latest pointer. For stateful cases, the Claude agent cost is the root-process cost only. The persistent writer is a separate Claude subprocess whose cost is not exposed or included. Added or changed cases run and are reported but are not compared with older content. A case becomes must-pass after at least three observations at a 95 percent pass rate. The quarantine in `eval-quarantine.json` is empty: every case it once held now passes at or above the bar, so no case is excused from gating. The file keeps its owner and deadline and loads with no entries. If a case is added again, an expired entry never stops the job. Its case runs as gating evidence, and the nightly Slack alert names the expired case and owner.

Two promptless deterministic cases exercise a real vibe session across a plugin upgrade. Claude resumes one root session while switching explicit released plugin roots, and tests the root's own unchanged-definition resume or changed-definition migration decision. Codex installs the old and target releases from one run-owned local marketplace into one private home, restarts App Server, and resumes the exact root thread after the target install. The old Codex cache copy is expected to be removed by the target install, while the old release archive remains available for evidence. The Codex adapter supplies the migration payload and tests the real CLI install, cache, thread-resume, and released `writer-state.mjs` register, finish, migrate, and claim contracts across releases. It does not test whether the Codex skill independently chooses migration. The Codex path currently needs four or five root turns per case; reducing those turns requires a change to vibe skill turn behavior and is outside this evaluator. Both runtimes require two exact writer edits, coherent session and writer records, and their expected identities. Ordinary prompt cases continue through the native Claude and Codex runners. Stateful case regressions use the same two failure-only retries. `AUTH_UNAVAILABLE`, `INSTALL_INVALID`, `TIMEOUT`, and `SANDBOX_REFUSAL` invalidate the complete runtime instead, receive no paid failure retry, create no regression journal, and enter the existing nightly infrastructure reporting path.

Stateful Claude roots use the CLI's default effort while the writer agent keeps its released model and effort behavior. This is the only measurement-variable change from the accepted 1.1.25 observation. A new combined observation must be recorded before comparing root-process cost or wall time.

Claude deliberately leaves `CLAUDE_CONFIG_DIR` unset to reuse the existing signed-in credential store. Each case writes only exact random-session startup and hook-scope records under `.codex/vibe/plugin-version` and `.vibe-hook-scope` in the normal home, plus root transcripts under `.claude`. Startup and hook-scope records are removed on success, thrown failure, ordinary exit, `SIGINT`, and `SIGTERM`; unrelated records are preserved. Root transcripts remain. `SIGKILL` cannot be caught. No credential is written or copied. Codex symlinks the existing `auth.json` into its private run-owned home and removes that home after every outcome.

Deterministic upgrade-resume failures alert on their first final failing night, after retries. Ordinary cases retain their reliability and quarantine gates. A first-night deterministic alert uses the existing regression fields, publication journal, formatter, tool gate, and Slack reporter without new user-visible copy.

The accepted lineage is keyed by every agent and judge model ID. A model-policy change runs the corpus even when no other behavior path changed, prints `NEW_LINEAGE` with the old and new model IDs, stores a fresh one-entry history, and sends no regression Slack message for the lineage reset. Reliability requires three successful observations, so the first confirmed regression alert in a new lineage can occur on its fourth change-day nightly. The Haiku 4.5 result from 2026-10-30 remains historical evidence for the initial quarantine only; it is never compared with the Opus 5.5 lineage.

Run one nightly manually through the machine heavy slot:

```sh
<heavy-slot> vibe-eval-nightly <node> --experimental-strip-types tools/vibe-bench/src/eval-nightly.ts <clean-main-checkout> <run-root-parent> <results-store> <claude> <codex> <uv> <gh>
```

On a confirmed regression, the nightly writes a regression artifact and posts one message to `#vibe` through the Slack MCP connection already authenticated in Claude Code on the nightly Mac. The message names the case and runtime, the pull requests merged since the last green nightly with their authors, any direct commits on `main` with their authors, the quarantine owner, and the result artifact. An expired quarantine entry is included in the same alert and names its owner. Clean and skipped nights with no expiry send no message.

Slack delivery uses a short, non-persistent headless Claude Code call pinned to `claude-haiku-5-5`. It discovers the enabled Slack plugin path, disables built-in tools and ordinary user/project/local settings for the relay process, and permission-allows only `mcp__plugin_slack_slack__slack_send_message`. The formatter supplies the verified public `#vibe` channel ID `C0CC9G7V01G` and pre-rendered text. A run-owned `PreToolUse` gate permits exactly one call only when its `channel_id` and `message` byte-match those values, before the MCP write occurs; transcript verification remains a second check. Tests stub both Claude processes and never contact Slack. The Slack MCP connection acts on behalf of its authenticated user, so messages are expected to appear as that user rather than the team bot.

Missing executables, attribution failures, unavailable Claude or Slack MCP auth, timeouts, altered tool inputs, and failed delivery produce a `VIBE_NIGHTLY_INFRA_FAILURE` or `VIBE_NIGHTLY_SLACK_FAILURE` job-log line. Slack failure never blocks the eval run. Version 1 `pending` and `sent` delivery records remain readable and are upgraded to version 2 on their next transition. A failure proven to occur before the relay starts remains `pending` and can retry before later paid work. Once a relay attempt begins, its journal stays `attempting` unless an exact successful tool result is observed; it is not replayed automatically because the Slack MCP schema has no idempotency key. This at-most-once policy prevents an acknowledged-but-interrupted post from being duplicated. To reconcile, first check `#vibe`: set the version 2 record to `sent` with `deliveredAt` when the exact message exists, or set it to `pending` with `attemptedAt: null` only after confirming it was not posted. The machine-wide heavy slot is the single delivery owner, so no sidecar lock participates in reconciliation.

## Cloud nightly cutover

The cloud coordinator uses one daily schedule, `0 2 * * *` in `America/Chicago`. The `eval-cloud-schedule` command prints that definition. Neither runtime gets its own schedule. Both runtime dispatches use the same pinned `main` commit and Central run date. Keep the cloud schedule disabled during rollout. After an operator-approved first successful cloud night, the operator retires the local scheduled task before enabling the recurring cloud trigger.

Use a dedicated Git results checkout to retain accepted baseline artifacts and their latest pointer. Seed it from a read-only export of the legacy store with `eval-cloud-stage-store <legacy-export> <results-checkout>`. It verifies the available baseline history, preserves its quarantine and last-green records, and installs the latest pointer after the artifacts it references. Run `eval-cloud-publish-store <results-checkout> <results-branch>` from a checkout on the designated results branch to commit the verified history and pointer and push normally. Use a freshly fetched copy of that checkout as `<nightly-results-store>` for the benchmark and nightly baseline readers. Keep raw traces in the private run artifacts.

Prepare the Claude worker request with `eval-cloud-claude-request <tooling-checkout> <source-branch> <sha> <result-branch> <case>`. Pass its JSON to the pinned cloud worker's `validate --request` command. The Claude half runs as the cloud session's signed-in user, so the cloud host accepts it only for a commit on `main`, unchanged and as the request's only lane, and refuses it with the reason otherwise. Prepare the Codex lane with `eval-cloud-codex-command <sha> <vibe-nightly-half-name.json> <case>` and run it in the pinned Codex cloud environment. Pass `--all` in place of case names for a complete half when its measured duration fits the provider limit. The runtime command uses the provider's own signed-in CLI and writes the normalized case and grader results to its result file. Pass the verified files back through the runtime-specific adapters for `eval-cloud-run`.

`eval-cloud-run` holds a lock in the results checkout, so a second run for it stops with `eval-cloud-run-already-running` until the first ends. A lock left by an ended process is taken over. A provider worker may set `CI`; named CI services stay refused.

### Resume a stopped nightly

Run the same nightly command again with the same results store. Completed results are saved under `<results-store>/.nightly-checkpoints/<plugin-sha>/<baseline-hash or first>/<wave>/`, so a new commit or a new accepted baseline starts over. A local group matches on commit, runtime, exact case list and CLI version; a cloud half matches on its Central date and runtime. A saved group's verdicts are reused and never run again. A group that stopped before finishing has no checkpoint, so all its cases rerun.

After both dispatches settle, use `eval-cloud-combine <clean-main-checkout> <sha> <scheduled-at-utc> <wall-ms> <claude-result> <codex-result> <results-checkout>`. Pass the UTC schedule time including milliseconds, such as `2026-12-01T08:00:00.000Z`. A provider result is the existing full `eval-local` JSON for that runtime and commit. A missing file or an explicit `timed-out` or `failed` argument gives that runtime a failed row and preserves the other runtime's result. The combined JSON uses the Central date and commit in its filename. Only complete runtime results can enter the accepted baseline; a failed transport still leaves a combined diagnostic result for publication.

## Local scheduled task installation

The nightly is launched by a visible ChatGPT scheduled task rather than a hidden launch agent. On the configured Mac, the task has **Run on this computer** enabled, starts a new chat every day at 2:00 AM Central, and runs exactly one command:

```sh
<home>/.config/vibe-eval-nightly/run-nightly.sh
```

The private entry script is mode `0700` and lives outside every checkout. It supplies the explicit scheduler `PATH` and absolute Node, Claude, Codex, uv, gh, heavy-slot, clean-main, run-root, result-store, and log paths. It calls `schedule/run-nightly.sh` from the dedicated clean-main checkout, so future merges take effect without changing the scheduled task. The repository wrapper remains the owner of heavy-slot acquisition.

The entry script captures each run in `~/Library/Logs/vibe-eval-nightly/task-<UTC timestamp>.log` and prints exactly one final `VIBE_NIGHTLY_SUMMARY` JSON line. The line reports `result` (`SKIPPED`, `RAN`, or `FAILED`), `passed`, `failed`, and `unavailable` counts, whether Slack was posted, the artifact or log path, and the last `VIBE_NIGHTLY_*_FAILURE` line when present. The task reports those fields in its chat.

`unavailable` counts case and runtime outcomes whose latest availability is `unavailable`; they add to neither `passed` nor `failed`. Today the only source is `NO_VALID_PRIOR`. Before any model launch, the nightly checks each stateful upgrade case's stored `nightlyPrior.writerDigestSha256` against the archived release and records the check under `premises/<case>/evidence.json`; a mismatch is a harness error. When the stored prior is valid but an unchanged-definition case's current `vibe-change-worker.md` no longer matches it, no released prior can test that premise, so the case is not launched. It is recorded as unavailable on both runtimes with the reason `NO_VALID_PRIOR case=<id> released=<version>@<ref> priorDigest=<sha256> currentDigest=<sha256>`, written to `<runtime>/<case>/evidence.json`, and printed as a `VIBE_NIGHTLY_CASE_UNAVAILABLE runtime=<runtime> case=<id> reason=<reason>` job-log line. The baseline keeps earlier observations and reliability history, sets `latestAvailability` on the outcome, and skips the case in failure reruns and alerts. A night with any unavailable case is not green. Update the case's `nightlyPrior` to a release whose writer definition matches to make it available again.

Keep the dedicated clone on `main`; do not point the task at a worker worktree. Before relying on alerts, run `claude mcp list` in the same macOS user account and require `plugin:slack:slack: https://mcp.slack.com/mcp ... Connected`. Complete Claude Code and Slack OAuth interactively if unavailable. The task reads the normal per-user credential stores; do not create a Slack token file.

Any equivalent visible local scheduler may call the same stable entry script. Do not add a second scheduler for the same nightly, and do not force a paid first run: execute the entry once manually and accept `SKIPPED` or a clear `FAILED` summary from preflight.

## On-demand start-to-PR benchmark

The benchmark measures the real Claude Code task-to-draft-PR path against a local seeded web stack and local MCP server. It pins `claude-sonnet-5-5` at effort `high`, records frontmatter model exceptions, and rejects root or subagent model drift. It uses the normal Claude credential store while isolating run-owned settings.

The benchmark baseline must use the claude-plugins SHA in the latest accepted nightly. The CLI checks that relationship before setup or model work:

```sh
<heavy-slot> vibe-benchmark <node> --experimental-strip-types tools/vibe-bench/src/cli.ts baseline <symphony-checkout> <claude-plugins-checkout> <latest-nightly-sha> <empty-run-root> <output-dir> <claude> <gh> <nightly-results-store>
```

One isolated seeded stack and one local MCP process are reused across the balanced samples. Setup time is recorded separately and does not consume the model execution budget. Full wall time still includes preflight, setup, model work, cleanup, and teardown. The target is less than ten minutes; a miss remains a measured miss.

Every proof pull request is a draft whose title contains `DO NOT MERGE` and whose body says it belongs to the benchmark. Each proof pull request is closed and every owned proof ref is removed on success, failure, timeout, or interrupt. Artifacts report every run, wall time, cost, tokens, calls, model and effort, and component, skill, worker, and phase attribution.

Use `compare` for a local trend comparison between immutable benchmark artifacts. Pass either `vibe` or `fleet-one-writer` explicitly so a balanced six-run artifact is partitioned into comparable three-run samples. Yellow or red values require a concrete local explanation. There is no publication command, PR body mutation, label, bypass, regression acceptance, release mode, or promotion mode.

## Focused diagnosis

`eval-local` remains available for an explicitly requested focused local investigation. It is not a gate:

```sh
<heavy-slot> vibe-eval-diagnosis <node> --experimental-strip-types tools/vibe-bench/src/cli.ts eval-local <claude-plugins-checkout> <full-sha> <empty-run-root> <output-dir> <claude> <codex> <uv> <full-or-deterministic> [--runtime=claude|codex|both] [--result-file=<repo-relative.json>] [case ...]
```

Omit case names for the full snapshot corpus. The command writes native result trees plus one hashed JSON and Markdown summary. Deterministic mode skips only the paid Codex wording grader and records every skip.
`--runtime=claude --result-file=<path>` is the Claude-cloud form: it runs no Codex process and copies the complete hashed JSON to the exact result-only branch path that cloud validation returns.

Run one upgrade-resume observation in distinct run and output roots through the diagnosis heavy slot:

```sh
<heavy-slot> vibe-eval-diagnosis <node> --experimental-strip-types tools/vibe-bench/src/cli.ts eval-upgrade-resume <claude-plugins-checkout> <worktree-head-sha> <empty-run-root> <output-dir> <claude> <codex> <target-ref> [claude|codex|both] [upgrade-resume-changed-definition|upgrade-resume-unchanged-definition]
```

Use target 1.1.25 for the first measured current proof. Run the 1.1.23 historical control and the changed-only 1.1.24 control afterward in separate roots. Each output is one observation, not a benchmark comparison. The result retains existing wall time, Claude root-process cost with zero judge cost, Codex tokens, case outcomes, model and CLI identity, and cleanup evidence. Persistent writer Claude subprocess cost is not exposed or included.
The optional case selector accepts only one of the two exact stateful ids and only when that case contains the selected target ref. It supports a focused failure-only proof rerun without an arbitrary glob or list.
