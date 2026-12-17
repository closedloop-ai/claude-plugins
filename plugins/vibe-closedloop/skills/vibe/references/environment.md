# The vibe environment

Steps in this file written for symphony-alpha apply only in a repository that commits `.closedloop-ai/vibe-recipes.json`.

Each vibe session runs on its own Vercel environment: the web
app, the API, and Storybook deployed from the session's `vibe/<slug>` branch
as production builds, backed by the session's own throwaway data in the stage
database (its own preview schema, which nothing removes automatically: it
stays until the session is thrown away). Nothing
of the web app runs on this Mac. `just vibe-up` stays in the repository for
the team's local checks; the vibe skill never uses it.

## Seeded or blank

Asked once when the session starts, recorded as the session's `mode`. When
the person asks to switch it, record the new mode with `vibe-sessions.mjs
touch --worktree "<wt>" --mode <seeded|blank>` and request the environment
again; the request carries the recorded mode.

- **Seeded**: the vibe seed fills the environment with realistic data under an
  org named `<email> Co` using the signed-in person's Clerk primary email,
  with its owner and teammates; sample-data names stay unchanged. The stage
  API finds the person's Clerk user from their email and binds the seeded org to their stage org,
  with them as an admin (the run reports `personOrgAdmin`). If they are an
  admin of more than one stage org, the API binds the org their Clerk session
  last had active; only when it cannot tell does the run fail, the person
  picks by name, `touch --clerk-org-id` records it, and the environment is
  requested again. The person signs in through Clerk as themselves and lands
  in `<email> Co`. Local `pnpm vibe up` keeps Acme Co.
- **Blank**: no data. The person signs in through Clerk as themselves and
  creates their own org.

## Starting it (`vibe-environment-worker`, create mode)

1. Take the production flag snapshot (below) and save it with
   `vibe-sessions.mjs flag-snapshot`.
2. Complete "Main-sync before publication" below, then push only its exact
   validated commit through `vibe-sessions.mjs main-sync-push`, with the
   granted operation context on stdin. Never use a direct branch push.
3. Write the request inputs with `vibe-sessions.mjs dispatch-inputs` and
   start the request workflow it names from main:
   `gh workflow run vibe-environment-dispatch.yml --ref main --json < <file>`.
   `dispatch-inputs` also consumes the same granted transaction context on
   stdin; it refuses missing/stale proof before writing a request.
   Inputs: `branch`, `mode`, `flag_snapshot`, `request_id` (a fresh id per
   request), and for seeded `person_email` (from ClosedLoop `get-me`) plus
   `clerk_org_id` only when the person picked one;
   `desktop_auth` once the session has a local Desktop profile, always with
   `person_email` so the Desktop session belongs to the person (a blank
   session sends `person_email` only then, and never `clerk_org_id`), and
   `keep_flag_snapshot` (`false` only for a flag refresh) when the workflow
   declares it. Never start
   `vibe-environment.yml` directly: it holds the cloud credential and runs
   after the request workflow on its own.
4. Follow both runs to the end. Both are titled
   `Vibe environment <branch> (<request_id>)`. The `vibe-environment.yml` run
   makes sure the branch head has ready app, API, and Storybook deployments
   (Vercel does not build a commit it already built, so a new branch still at
   main's commit gets none on its own) and reports their URLs and the deployed
   commit. Its success is the only sign the environment is ready: GitHub
   deployments carry the commit, not the branch, as their `ref`, and
   `*.preview.closedloop-stage.ai` answers for any branch, deployed or not.
5. Download the run's `vibe-environment-result` artifact and record it with
   `vibe-sessions.mjs environment-result --request-id <request_id>`, which
   checks it against the request, the session's branch and mode, and the
   worktree's HEAD before recording the URLs, deployment ids, and deployed
   commit. Nothing else records them. Then put them on the live ticket.

The URLs are the stable per-branch Vercel aliases. The session record holds
the predicted ones from when it is created, but they are shown or opened only
once `environment-result` has recorded a verified result:

| Field | What it is |
|---|---|
| `appUrl` | The web app (`app-stage-git-vibe-<slug>`). Open it in the in-app Browser. |
| `apiUrl` | The API behind it (`api-stage-git-vibe-<slug>`); the app finds it by hostname. |
| `storybookUrl` | Storybook (`prototypes-git-vibe-<slug>`, under `/storybook`), where design reviews the components. It sits behind Vercel's sign-in: a viewer not signed in to Vercel with a team account is sent to `vercel.com` (`sso-api`) instead. |

## Storybook links

Every Storybook link given to the person or written on the live ticket opens
the full Storybook UI, with its sidebar and controls: the Storybook base
alone, or `<storybook-base>/?path=/story/<story-id>` for one story. The base
is the verified Vercel `storybookUrl` or the local `storybookUrl` in the
session's stack. Never give the bare canvas,
`<storybook-base>/iframe.html?id=<story-id>&viewMode=story`, which shows the
story without the sidebar or controls. This section is the rule's one
canonical statement; the skills, the ticket template and the workers point at
it. `scripts/vibe-sessions.mjs link --story <story-id>` builds the link from
the session record, and a link given to the person also follows
`plain-words.md`, "Links to what the person should look at".

## The production flag snapshot

Taken once, when the environment is created: every feature flag's
production value, evaluated in PostHog with the public project key (`phc_`)
as the person's real account (their Clerk user id, the PostHog distinct id)
and real ClosedLoop org. PostHog is one project for stage and production, so
no other credential is needed. The key is public (it ships in every browser
bundle); `scripts/posthog-key.mjs` reads it from the checkout's
`apps/app/.env.local`, or from the production app's page when a fresh checkout
has none, so no Vercel sign-in is needed. The environment uses these values instead of
evaluating flags live. Every redeploy keeps the same snapshot; it is taken
again only when the person asks, and applied by requesting the environment
again with the same mode (a ready environment is kept; a different mode would
rebuild it). Shape (validated by `flag-snapshot`):
`{ takenAt, distinctId, orgId?, flags }`, each flag `true`, `false`, or a
variant name.

## Redeploying (the orchestrator commits, then `vibe-environment-worker`, redeploy mode)

After each change the build loop finishes, without the person asking, and
whenever the person still says "redeploy" (or "redeploy to Vercel", "push it
up", "put it on Vercel", "let me see it live"); changes that arrive while a
deploy runs go out together in the next one (`SKILL.md`, section 6). The
orchestrator makes one commit of everything changed since the last redeploy, never a local fix, with
`scripts/commit-worktree.mjs` (the repository's commit hook runs there; no
worker ever commits). Then the worker pushes, requests the environment again
with the same mode, reads the deployed commit from that run, and tells the
orchestrator when the app and Storybook show it. A failed pre-push check may be
fixed and amended while that commit is still local. After push, each redeploy
is immutable; every required correction is a new commit, never an amend or
force push.

## What runs on this Mac

- **Storybook, between redeploys**: optional, for looking at components before
  the next redeploy. It needs no database. `vibe-setup-worker` starts it
  detached on a free port and records it with `touch --stack`.
- **Desktop, for every session**: the real Desktop app on a seeded local
  profile, signed in to the session's Vercel API as the person, shown to the
  person as a second in-app Browser tab through its browser bridge (the
  Desktop window opens too). Its database is a local file, so Docker is not
  needed. See "Desktop" below.

## Capturing a reference

How a reference reaches the writer as an image (`quality-loop.md`, "Visual
references").

- **Looking at an image.** Both harnesses can: `Read` on the path in Claude
  Code, `view_image` on the path in Codex. A reference the person attached is
  already a saved file (`scripts/reference-images.mjs`).
- **A reference link.** A prototype preview, a Storybook story, an existing
  page in our product or a public page of another product: a throwaway
  headless Playwright script kept outside the worktree and deleted
  afterwards (the acceptance check's quick-script rule), which opens the URL
  and saves a screenshot, or the control skill's `screenshot` for a screen
  in our product under its own rules (hidden, never `--allow-write`, `eval`
  or `eval-main`, `pnpm control down` for every session it started). Never
  sign in to another product or type a credential. Save the image with
  `reference-images.mjs save --file`, then read it like any other reference.

## Capturing for the reference check

Only when the session has a reference image (`quality-loop.md`, "The
reference check before ready"); with none, nothing here runs. One screenshot
of each touched screen or component in each theme it supports, hidden, from
the session worktree, leaving no tracked file behind.

- **Before the deploy.** A component with a story: the story in local
  Storybook (the `storybookUrl` on the session's stack; `vibe-setup-worker`
  starts it when none runs), which shows the worktree's code as it changes,
  captured from the story's canvas URL with the throwaway script above (a
  capture may use the canvas; a link given to the person still follows
  "Storybook links"). A screen Desktop shows: the control skill under its own
  rules (`pnpm -C apps/desktop build`, then `pnpm control up desktop --mode
  e2e`, `goto <id>`, `wait --settled`, `screenshot --locator <L>`, and
  `pnpm control down` for every session it started), never `--headed`,
  `--allow-write`, `eval` or `eval-main`. A page rendered outside both (a
  generated static page, say) is opened by the throwaway script. The local
  web app does not run on this Mac, so a web-only screen with no story is
  compared after the deploy instead.
- **Same viewport.** The control skill's browser is 1440 by 900. When the
  reference has another width, take the screenshot with the throwaway script
  at the reference image's width.
- **Light and dark.** The final state is captured in both themes wherever the
  surface supports both: it renders inside the
  app or Desktop shell, or its stylesheet has a `.dark` or
  `prefers-color-scheme: dark` block. A story: its canvas URL once with
  `&globals=theme:light` and once with `&globals=theme:dark` (the Storybook
  theme toolbar). A static or generated page: the throwaway script once with
  Playwright's `colorScheme: "light"` and once with `colorScheme: "dark"`,
  adding the `dark` class on `<html>` when the page keys on it. A Desktop
  screen control cannot switch: the story of the touched component in both
  themes. Only a surface with a single theme gets one capture, and its Checks
  line says so.
- **After the deploy.** In Claude Code, the orchestrator's own browser tab is
  signed in as the person: the Chrome extension's screenshot when it is
  connected. In Codex there is no computer use (`guardrails.md`, "Processes
  and state"): the orchestrator writes the visual-check request that section
  describes and hands it to a Claude worker, never a screenshot of the
  in-app Browser tab. A session without either has no preview screenshot, so
  the writer's local screenshot is the only comparison, and a touched screen
  it could not capture keeps its visual criteria `not met yet` with that
  reason.

## Desktop

The one place these commands live; `vibe-setup-worker` runs them from the
worktree. The profile folder is `<gitdir>/vibe-desktop-profile`, where
`<gitdir>` is `git -C "<wt>" rev-parse --absolute-git-dir` (never inside the
repo). `<api>` and `<app>` are the session's `vercel.apiUrl` and
`vercel.appUrl`.

1. Build the seeded profile, once:
   `pnpm --filter desktop vibe:profile prepare --out "<profile>" --now <ISO now>`.
2. Make its auth claim and save it on the session:
   `pnpm --filter desktop vibe:profile auth-claim --profile "<profile>"` prints
   one JSON line `{refreshTokenHash, publicKeySpki, gatewayId}` (public values;
   no secret leaves the Mac). Write it to a file and run
   `vibe-sessions.mjs desktop-auth --worktree "<wt>" --file "<file>"`.
3. `vibe-environment-worker` in desktop mode requests the environment again so
   it signs that profile in for the person's own user (blank sessions: only
   after the person has signed in and created their org).
4. Sign the profile in to the session's environment:
   `pnpm --filter desktop vibe:profile sign-in --profile "<profile>" --api-origin <api> --web-origin <app>`.
   It works once per profile: signing in rotates the profile's refresh token,
   so it refuses a profile that is already signed in. A profile that needs
   signing in again (another environment, a lost session) is prepared fresh
   from step 1.
5. Start the app detached, logging owner-only to the session's private git
   directory:
   `(umask 077; nohup pnpm --filter desktop vibe:profile launch --profile "<profile>" --api-origin <api> --web-origin <app> > "<gitdir>/vibe-desktop.log" 2>&1 & echo $!)`.
   It refuses a profile that is not signed in. The command does not return
   while Desktop is open: it runs the dev launcher with the browser bridge,
   which builds what it needs and then runs Electron, and it exits only when
   the app quits (non-zero if Desktop failed). Desktop is up once the log
   shows `Desktop window visible`; if the command exits before that line, the
   end of the log says why. Just before that line the log prints
   `Desktop browser URL: http://127.0.0.1:<port>/design-system/browser.html?closedloopBridgeToken=<token>`.
6. Record the launch (the pid `echo $!` printed) and that URL on the
   session: `vibe-sessions.mjs desktop-launched --worktree "<wt>" --pid <pid> --log "<gitdir>/vibe-desktop.log"`.
   It reads the URL from the log and keeps anything else the stack lists. A
   worktree whose `vibe:profile launch` predates the browser tab logs the
   window but no URL: the launch is
   recorded with no URL and Desktop keeps running as its own window, as it
   did before the tab existed.

To stop Desktop, send SIGTERM to the `scripts/dev-launch.mjs` process under
the recorded `desktopPid` (`ps -o pid,ppid,command` shows the tree): it
passes the signal to Electron, and the launch command then exits. Electron
can take up to a minute to finish quitting.

If any of these fails and the setup worker cannot fix it, tell the person
plainly: "Desktop isn't available for this session yet, so we'll keep going
on the web app." Then continue web-only.

### The Desktop tab

The URL is the Desktop app's screens served from this Mac by the session
worktree's own renderer, talking to the Desktop window, which stays the only
place the person's credentials live. Open it exactly as recorded, never
truncated or with the token removed, in a new in-app Browser tab; a route
can be added after it (`#/sessions`). The tab removes the token from its
address bar once it loads, so a reopen always uses the recorded URL, never
one copied from a tab. Each launch has its own port and token: a URL from an
earlier launch does not open. The token lets whoever holds it read the
session's Desktop data while that launch runs, so it never goes in chat, on
the ticket, or in a commit. The tab reads and shows data; saving changes in
it is not supported (the bridge forwards reads only).

`vibe-sessions.mjs desktop-tab --worktree "<wt>"` returns `running` and the
`url` to open. It hands out the URL only while the recorded launch is still
running; `running: false` means Desktop was never started for the session,
quit, or was stopped, and is started again with step 5 then step 6 (the
profile stays signed in, so steps 1 to 4 are not repeated). `running: true`
with no `url` is a launch that predates the tab: Desktop is open as its own
window only.

### Never swap the worktree under a running Desktop

The Desktop renderer reloads live from the worktree's source. Merging main
into the worktree, pulling, rebasing, resetting, or checking out another
commit while Desktop runs reloads it against a different tree and crashes it
(React `insertBefore` NotFoundError, "Maximum update depth exceeded", screens
stuck loading; a restart fixes it). Before any such step, stop Desktop (above);
after it, start Desktop again with step 5 then step 6, which records a new
port and token, and open the new tab. Ordinary edits to files, which is all
the SAME writer performs, are fine while it runs. The main-sync publication
gate merges fresh main when it merges (step 1) and obeys this owned-Desktop stop rule; it never
stops an unrelated Desktop or changes a running renderer's tree.

## Main-sync before publication

Before EVERY first push, later redeploy, independent flags/Desktop deployment
request, owned prototype share and final handoff, begin a fresh coherent transaction.
Git push itself can trigger Vercel, so a stale interim push is forbidden even
when no request workflow has started. The root keeps this sequence internal:

ROOT commits the checked deliverable LOCALLY through the existing commit
script and normal hooks, still unpushed, BEFORE preparation. Private plans stay
excluded; interfering protected localFix source is preserved and blocks parity,
not silently included or discarded. A clean result needs no extra local commit.

1. Stop only the session's owned Desktop through its existing operational
   owner before changing its source. The publishing helper's exact existing
   create/redeploy or prototype-share record turn receives Root’s `publicationStep: "prepare"` and
   explicit `publicationPurpose`. It returns the command response as `data.mainSyncResult` after running
   `node <plugin-root>/skills/vibe/scripts/commit-worktree.mjs --prepare-main-sync --worktree "<wt>"`
   with `{ "context": <granted operationContext> }` on stdin. It fetches
   `origin main`, captures the private FETCH_HEAD SHA once, and stages an
   ordinary noncommitting merge only in final-merge mode
   (`vibe-sessions.mjs touch --main-merge final`, set once QA passes or when
   the person asks for a main merge now). Otherwise main waits
   (`mainMerge: "deferred"`), conflicts included, and the branch's own base
   stands in as its main; a failing check is fixed on that base. It never commits or pushes. Retain the
   returned `transactionId`, `mainSha`, original base and imported-file facts.
   If the launcher cannot mint the publisher grant or pipe its owned operation
   context, stop with the named refusal and relaunch that record action. Preserve
   the source and private receipt; no plain Git merge substitutes for the grant.
2. End that helper turn using actual stopped/completed evidence before any
   source continuation. The SAME registered writer extends its existing
   session table/local canonical plan before source fixes and checks frozen
   earlier behavior/interactions against the merged result. All conflicts,
   generated source and fixes stay with that writer. A merge that conflicts
   only on the Storybook version file and Version History (main ships a
   Storybook release several times a day), or that merges cleanly after the
   session and main both bumped the Storybook version to the same number, is
   settled with
   `node <plugin-root>/skills/vibe/scripts/storybook-version-merge.mjs --worktree "<wt>"`:
   main's version bumped by the session's own level, both entries kept, the
   session's on top; the writer then updates its entry's counts to the
   merged tree. Any other conflict, or its refusal, the writer
   resolves as before. No new tests are written
   unless the person asked for a pull request, and the writer only repairs
   existing tests the merge broke (`guardrails.md`, "Tests").
3. Only the root commits the staged merge/fixes through the existing commit
   script and normal hooks. This ordinary main-sync merge is the one extra
   commit allowed after the reviewed feature commit; it brings in main and is
   not iteration. Dispatch the independent read-only reviewer on the commit
   result's `mergeResolutionReview` entries before publication. Resume the SAME writer for its exact
   source-owned record continuation (`progress`) with the captured
   `mainSyncTransactionId` and root-controlled `publicationPurpose`.
   Run `node <plugin-root>/skills/vibe/scripts/vibe-sessions.mjs main-sync-inputs --worktree "<wt>"`
   once, after this exact committed merge/fix result; no readiness pass
   precedes capture. It proves generated inputs in one pristine checkout;
   unknown or edited outputs and localFix code block, and
   retained reports are never PASS. A failing producer names its command,
   exit or timeout and private log: fix that cause rather than rerunning
   into the same bound.
   It preserves captured imports/original test history and returns
   `validationWitness`, whose `recipeSha256` binds the actual fixed recipe and
   budgets to transaction, committed HEAD/tree and input identity. Finish that
   record turn; ROOT grants the same actor's next validation continuation with
   this opaque value as `mainSyncValidation`, never a manufactured PASS.
   It runs `node <plugin-root>/skills/vibe/scripts/vibe-sessions.mjs main-sync-validate --worktree "<wt>"`
   with the granted context on stdin. The shared executor runs the existing
   scope/phase command matrix and records actual results at committed HEAD.
   Its affected test selection is pinned to the captured `mainSha`, so only the session's own HEAD or tree changing, or a
   rewritten `origin/main`, invalidates it, never `origin/main` advancing.
   At handoff a failing check is run again on the captured `mainSha` in one
   disposable bootstrapped checkout, bounded by `run-bounded.mjs`; one that
   also fails there is `main-preexisting` and does not block publication
   (`quality-loop.md`, "Failures already on main"). Its recipe binds that comparison's reserve, so the Claude
   envelope covers it.
   A check that changes source returns to this writer/root commit/recheck
   sequence; a known generated-output change gets one bounded whole-matrix
   restart, and unknown outputs or continued churn yield no receipt. FULL
   local lint-scripts has a fixed 30-minute budget; the general worker keeps
   its 15-minute default and 30-minute maximum of model time, and only the Root-owned
   witness derives a finite Claude envelope. Missing, tampered, stale or
   canceled proof blocks, never an enlarged caller timeout.
   On a host with `LOCAL_HEAVY_BARRED=1` in fleet config, push the exact committed merge to
   a fresh proof ref and check it out on the heavy host. From the owned
   validation turn run `vibe-sessions.mjs main-sync-record-remote --worktree
   <worktree> --fleet-dir <program> --fleet-owner <owner> --proof-worktree
   <heavy-checkout>`. The command starts `fleet.sh <orchDir> remote slot heavy`
   itself with the shipped exact-tree checker. It records only the report from
   that SSH call. The report must match the transaction's `validationWitness`,
   commit, tree, measured inputs, recipe and command log digests. A standalone report is refused with `NEEDS_CHANGE`. The proof host must
   reproduce the witness's validation inputs. On an unbarred host use the
   canonical `main-sync-validate` path in this checkout.
4. Validation checks every tracked/index byte/mode and scoped executable
   overlay against committed input before/between/after checks and again at
   consumption. Managed `localFixes` remain commit exclusions, NEVER check
   exclusions: preserve interfering code/records, report their tickets, and
   BLOCK through the existing same-writer workaround/exclusion/restore flow.
   Never stash, discard, copy a validation checkout, invent PASS or validate
   corrected local bytes while deploying different committed source. Private
   non-source plans/evidence/logs may remain. Preserve exact actor/lease and
   current registration metadata; a missing or upgraded definition follows
   quality-loop's recorded migration.
5. A fresh publishing turn receives the same `mainSyncTransactionId` and
   purpose in its parent-issued grant. Claude injects `operationContext` in
   the turn envelope; native Codex's parent composes it from its actual
   role/action/worker/request/record lease, runtime `codex`, exact worktree,
   and granted purpose/transaction. Never derive authority from raw task
   text, borrow another role's lease, print a lease or clear a lock because a
   short CLI PID ended. Input is `{ "context": <operationContext> }` on
   stdin, optionally with the matching `transactionId`; no caller command
   list or `passed: true` is accepted. Copy the envelope's `operationContext`
   verbatim, never a context rebuilt field by field: any field that differs
   from the launcher's record is refused, and the refusal names each one.
   A publication attempt/no-op consumes proof for this exact publisher
   runtime/worker/request/lease. Same-turn retries retain it; a later
   publishing turn must prepare fresh, not recycle an old transaction.
   If the current operation includes flags/Desktop continuation, ROOT
   predeclares at most two `mainSyncRequestContinuations` in the actual
   publisher grant: exact runtime, unique parent-assigned requestId and
   recordAction (`flags` or `desktop`). Do not infer intent from task text or
   add it in caller stdin after the grant. The first consumer binds actual
   worker/lease; replay or another helper turn is not the same continuation.
6. Create/redeploy uses `vibe-sessions.mjs main-sync-push`, which pushes the
   explicit validated SHA through normal hooks, then `dispatch-inputs` with
   that context. It refuses while a migration the branch adds sorts before
   main's newest one in the same folder (`scripts/migration-order.mjs`): the
   SAME writer renames it to a later timestamp, contents unchanged. Prototype share uses `main-sync-share` admission plus the
   same exact-SHA push gate, then only canonical readiness/immutable URL
   inspection. No helper or source writer commits. Failures stop publication;
   the root resumes the same writer, not a replacement author.
7. Flags/Desktop have separate request-only grants, but their workflows can
   newly deploy even without a push. An independent request must first route
   through canonical fresh preparation/redeploy under the publisher's own
   grant. Only a predeclared current-operation continuation may consume a
   matching current validated/pushed transaction for its requested action,
   but cannot prepare/merge/push or borrow create/redeploy/share ownership.
   Missing/stale/unreserved state returns canonical redeploy first; after that
   genuinely completed turn, resume the reserved request under its own grant. Keep its
   explicit snapshot/auth effects, same mode, seeded data and existing
   keep-snapshot behavior. Do not turn a request-only negative into a new
   publisher capability.

Capture one main SHA per coherent transaction; a later main advance starts a
new transaction next time, not an endless refresh loop or an unvalidated head.
The final handoff repeats this sequence with handoff purpose/whole-table
evidence. If the fresh merge creates no new result and the exact checked SHA
already has verified current publication, `main-sync-push` returns
`alreadyPublished: true`, `pushed: false`: issue NO synthetic environment
request/redeploy merely because handoff. Explicit flags/Desktop requests are
not that no-op. Never merge the feature branch into production main here.

Existing lane selection uses the owning reporter's structured exports through
Node/tsx, never a blind run of every lane or a guessed JSON switch. Browser
automation stays headless; Electron requires the actual documented Linux
dbus/keyring/Xvfb harness and prerequisites, not bare Playwright or PWDEBUG.
BUILD preview may carry named incomplete unsupported E2E evidence while its
existing preparation checks execute; this is not E2E PASS or final alignment.
HANDOFF separates safe publication preparation from completed required coverage:
publish its exact final snapshot for CI/live QA with limitations retained, never
substitute build PASS or call that completed coverage. No automatic Vibe-branch Electron path is established;
route any existing CI permission internally to ROOT, never dispatch it without
explicit authorization, open a feature PR or invent a new harness/env knob.
After the exact final snapshot is published, ROOT may bind
`mainSyncCiRun: {runId, attempt}` to the SAME source writer's actual handoff
progress grant and resume `main-sync-validate` for that same transaction.
The read-only consumer verifies canonical loaded-main workflow identity,
actual successful required job/steps, trusted checkout action SHA and pre-test
runner env SHA against unchanged owned HEAD/tree/input. It never dispatches,
accepts caller PASS, trusts run.head_sha as tested source, stores raw secret
logs or treats later spoofed stdout as proof. Missing evidence leaves
`requiredE2eComplete: false`; final handoff remains incomplete. Do not re-fetch
main repeatedly while CI waits. CI is per push; `qa-impact.mjs` decides local QA.
The Desktop Electron lane is the exception: no vibe machine runs
it, and since symphony-alpha's desktop-e2e job skips pull requests no run
exists for a branch before merge. The executor returns it under
`e2eLeftForCi`, and it does not hold `requiredE2eComplete`. The post-merge
desktop-e2e-validation run that publishes `desktop-e2e/validated` does not
cover it before a pull request: the lane runs in cloud validation or on the
heavy host first. The ticket's Engineering checklist carries it
(`ticket-template.md`, "E2E left for CI"). An operator-dispatched run bound
through `mainSyncCiRun` still verifies as above and replaces that entry.

### What the validation proof accepts

The shared main-sync executor (`scripts/dist/main-sync.mjs`) enforces these;
none of them is a step a worker takes by hand.

- Imported main changes stay distinct from feature scope, while original
  feature test history remains available for phase verification even after
  main absorbs identical bytes.
- The existing ignored root `.biome-noscan.jsonc` is recognized only when its
  bytes match the reviewed canonical pure producer applied to the complete
  committed config. Modified, stale or deceptive derivatives and unrelated
  executable overlays still block; the gate never invokes the writing hook.
- Ignored files under a `.codex/`, `.claude/`, `.agents/`, `.vscode/` or
  `.idea/` folder are the person's own agent and editor config, never a
  validation input, and never block main sync. The same files untracked but
  not ignored still block as uncommitted executables.
- Source-owned input readiness preserves canonical unconsumed private
  diagnostics and retained reports without accepting their contents as
  coverage. Known generated dependencies need complete pure or pristine owner
  verification before execution; unknown extras, edited bodies, producer drift
  and aliases remain blocked.
- Selected package proofs use bounded deduplicated names and full
  byte/mode/set digests in the existing private receipt.
- Report admission follows actual selected entries, tasks, configs and
  producer inputs. Selected module coverage follows the finite committed tree;
  the existing 4,096 ceiling bounds distinct cwd/argv contexts rather than
  source file count. Data imports use the same path predicate as the shared
  code/config parser; retained-report references and global private planning
  protection remain enforced.
- An unrelated capable reader is not selected consumption. Ordinary bootstrap
  health cannot mint validation proof. Meaningful retained report data,
  default verdicts and replay still block, while proven same-call test
  fixtures remain nonretained inputs and never stand in for required coverage.
- Workflow main SHA, generic log matches and caller PASS are not coverage
  proof.

## When it fails

Offload the pristine producer measurement with
`main-sync-inputs --fleet-dir <dir> --fleet-owner <writer> --proof-worktree <tree>`.
The lead verifies its installed package owner and outputs before recording readiness.

For Claude, use `main-sync-validate --cloud-request <file>` with the issued readiness witness.
The file supplies the exact head's `branch`, `model`, fresh `resultBranch` under `proof/`,
and pinned `tool.ref` and `tool.commit`. Validate checks the imported report against the saved transaction and recipe.

- A request or environment run fails: the worker reads the failed step's log
  and reports it in one or two lines.
- A Vercel build fails: the worker reads the deployment's build log; a failure
  in the session's own change resumes the SAME persistent writer, then redeploy.
- The push is refused by the repo's pre-push checks: the failing check goes to
  the SAME persistent writer in fix mode, then redeploy. Never skip the checks.
- A problem with this Mac (a missing or signed-out tool): fix it per
  `preflight.md`.
- A bug in the repository itself that stops local Storybook or Desktop
  starting: setup diagnoses and files/reuses the existing ticket, without
  editing code. The SAME persistent writer makes the smallest managed local
  workaround in this session worktree, records every changed file with
  `vibe-sessions.mjs local-fix` under that ticket, and returns the fix evidence.
  Existing exclusion and restore rules still apply: no redeploy or handoff
  commits these files. Setup retries only after the writer supplies the fix;
  the permanent correction remains with the bug's ticket owner.
- Anything else: return the exact failure and paths tried to the orchestrator.
  Use the recovery or supported handover in `guardrails.md`, "Plugins and
  tooling"; do not turn an unclassified failure into an engineering task for
  the person.
