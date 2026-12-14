# Repository hosts and workspaces

Vibe reads the checkout's configured Git origin. GitHub delivery uses `gh`.
Bitbucket Cloud uses `bitbucket.org` for HTTPS and `ssh.bitbucket.org` for SSH.
For SSH, use `git@ssh.bitbucket.org:example-workspace/service-a.git` or
`ssh://git@ssh.bitbucket.org:22/example-workspace/service-a.git`.
Bitbucket Cloud delivery uses `bkt`. Install it with `brew install bitbucket-cli`
and sign in with `bkt auth login https://bitbucket.org --kind cloud --web`.
When sign-in leaves you without a Cloud context, run
`bkt context create cloud --host api.bitbucket.org --set-active`.
For an installation with several contexts, use `bkt context use <name>` to select
the account. Repository and workspace flags come from Git.

## Bitbucket pull requests

Run `scripts/code-host-cli.mjs` with `node` from the source checkout. Use
`--worktree <checkout>` from another directory.

- `detect` reports the selected host path. `setup` verifies repository access.
- `ci` shows the committed CI definition and results for HEAD. Add `--pr <number>`
  to inspect that pull request's source commit.
- Use `env-ctl.mjs pr --worktree <checkout> --branch <branch> --commit <sha>
  --base <fetched-base> --title <title> --body-file <file>` to publish. It checks
  the final handoff witness and verifies the pushed source.
- `threads --pr <number>` lists review threads. `reply --pr <number> --comment
  <comment-id> --body-file <file>` responds to the parent comment. Run the
  handoff review-thread resolver with `--worktree <checkout> --pr <number>`
  after the thread verification passes.
- `merge --pr <number> --head <verified-sha>` applies the author, visual QA
  and CI checks, then asks Bitbucket to merge. Run it from the source branch's
  checkout. Bitbucket Cloud applies its repository merge checks. `PENDING`
  (exit 3) means Bitbucket still reports an open PR. On GitHub use `gh pr merge`.

A passing branch or default pipeline for the exact pushed commit supplies
pre-PR evidence. Applicable pull-request pipelines run when the PR opens and
supply additional evidence before merge. A repository with only PR pipelines
needs a branch or default pipeline to supply pre-PR evidence. For a checkout's
readiness summary, run `full-ci-check.mjs report --worktree <checkout>`.

## Workspaces

Put `vibe-workspace.json` in the project checkout root, or pass
`--workspace <file>` to preflight or the workspace command. A bound local
provider can supply a default path in `data.memory.repository.workspace`.
It is resolved from the selected project checkout after provider binding.
Paths in the manifest are relative to the manifest's directory.

```json
{
  "version": 1,
  "repositories": [
    { "id": "service-a", "checkout": "../service-a", "base": "origin/main" },
    { "id": "service-b", "checkout": "../service-b", "base": "origin/main", "dependsOn": ["service-a"] }
  ]
}
```

Run `node scripts/code-host-cli.mjs workspace --workspace <file>` to see which
checkouts changed and which checks are selected. A change in service-a selects
checks for service-a, then service-b. Compare each HEAD with its merge base
against the declared ref, including staged, unstaged and untracked files in
the change selection. Run the selected checkouts' checks in the reported
dependency order and use each checkout's own evidence for its PR.

`vibe-sessions.mjs list --workspace <file>` lists sessions across the workspace.
When starting a session with `--workspace`, pass `--repo <checkout>` to select a
member explicitly. With exactly one changed member, Vibe selects it automatically.
