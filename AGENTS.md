# Repository Guidelines

## Project Structure & Module Organization
This repository is a plugin monorepo under `plugins/`.

- `plugins/code`, `plugins/code-review`, `plugins/bootstrap`, `plugins/platform`, `plugins/self-learning`
- Each plugin typically contains `.claude-plugin/` (manifest), `agents/`, `commands/`, `skills/`, `tools/`, `prompts/`, `scripts/`, `schemas/`, and plugin-specific docs or resources.
- Shared docs are in `docs/` (glossary, dependency map), and repository-wide guidance is in `README.md`, `CONTRIBUTING.md`, and `CHANGELOG.md`.
- Plugin Python code/tests live under plugin subdirectories, e.g. `plugins/code/tools/python/` and `plugins/code-review/tools/python/`.
- Where a vibe change goes: generic behavior goes in `plugins/vibe` (published as `vibe-generic`) and carries no ClosedLoop or symphony-alpha words, which `plugins/vibe/tools/python/vibe_generic_scan.py check` (`test_vibe_generic_scan.py`) enforces. ClosedLoop text and data go in `plugins/vibe-closedloop-provider` (provider blocks, `provider.json`, `build.json`). `plugins/vibe-closedloop` (published as `vibe`) is the output of `npm run build` in `tools/vibe-closedloop-build`: never edit it by hand; rebuild and commit it, and CI's `TypeScript (vibe-closedloop-build)` job fails when it differs from the build.
- Running vibe evals off the laptop (operator ruling, 2026-11-16): use `codex exec --cloud --env <full published environment config ID> --json -o <result file> "<brief>" </dev/null`. In the brief, pin the pushed commit and run `plugins/vibe/evals/codex/run.py` in the task.
  Push a fresh result branch containing only `results.json` and failed-run rollouts, excluding `auth.json`. Verify the result branch against the pinned commit before importing.
  Everything inside that task is Codex; Claude evals run in a Claude cloud session (`eval-cloud-claude-request`, `tools/vibe-bench/README.md`). Never mix runtimes. The environment must allow `chatgpt.com` and `api.openai.com`.
  Repo memory: **Run Codex vibe evals as a Codex cloud task**.

## Build, Test, and Development Commands
- `python3.13 -m venv .venv && source .venv/bin/activate`  
  Create an isolated environment for local development.
- `pip install ruff pyright pytest`  
  Install core developer tooling.
- `pip install -r plugins/code/tools/python/requirements.txt -r plugins/self-learning/tools/python/requirements.txt`  
  Install runtime dependencies used by Python tools.
- `git config core.hooksPath .githooks`  
  Enable repo hooks (required for contributor checks). The pre-push hook also runs CI's `uv run ruff check .` and `uv run pyright` on the pushed commit when it changes a Python file or Python config (needs `uv`); `SKIP_PYTHON_CHECKS=1 git push` bypasses them for one push.
- `./plugins/code/scripts/install-dependencies.sh`  
  Install system/Python dependencies used by the `code` and `self-learning` toolchain.
- `ruff check .`  
  Lint repository Python-style issues.
- `pyright`  
  Run static type checks.
- `pytest plugins/`  
  Run all test modules (e.g., `test_amend_state.py`, `test_code_review_helpers.py`).

## Coding Style & Naming Conventions
- Python: 4-space indentation, explicit type annotations for public APIs.
- Test files use `test_<name>.py`; functions use `snake_case`.
- Plugin artifacts are explicit and frontmatter-driven (`agents`, `commands`, `skills` definitions in Markdown).
- Use existing conventions in each plugin; avoid changing naming style in adjacent files (for example, slash command names and agent IDs remain kebab-case, e.g. `code-review`).
- A plugin registers one hook script per event, routing to its guards inside that script; `tools/plugin-manifests/src/hook-registrations.ts` fails CI on a second command for any event in any plugin's hook config.

## Testing Guidelines
- Framework: `pytest`.
- Test files should live with their implementation area and follow `test_*.py`.
- Command examples:  
  - `pytest plugins/self-learning/tools/python/`  
  - `pytest plugins/code/tools/python/`  
  - `pytest plugins/code-review/tools/python/`
- Keep PRs focused and include targeted test runs for changed plugin paths.

## Commit & Pull Request Guidelines
- Follow conventional commits (`feat(code): ...`, `fix(platform): ...`) and preserve repo scope style (`AI-####:` style tags are present in history).
- Use the repository `.gitmessage` template for all new commits and amended commit messages.
- Recommended branches: `feat/*`, `fix/*`, `docs/*`, `refactor/*`.
- PR workflow: fork, create topic branch from `main`, rebase onto upstream, then open PR from your fork.
- PR description should include purpose, affected plugins/files, and exact commands run.
- The vibe release smoke is optional. An author may run `node tools/vibe-release-smoke/smoke.mjs` on a Mac signed in to ChatGPT when a startup, setup, sign-in, or sandbox change warrants a real Codex check (ISS-13315). It is not a release step, PR requirement, or CI gate, and no PR description needs its result (ISS-13321, Daniel's 2026-10-28 ruling).
- Do not manually edit `CHANGELOG.md` or `README.md` for plugin changes; after code changes are final, run the repo's `/update-documentation` workflow so generated documentation satisfies the changelog requirement enforced by `.githooks/pre-push`.

## Security & Configuration Tips
- Keep secrets and keys out of version control (`.env`, tokens, credentials).
- The stack expects Python 3.11+ (3.13 recommended) and `jq`; `CLOSEDLOOP_*` environment/config values are used by agent workflows.
- Prefer absolute plugin paths when invoking scripts in docs or debug sessions to avoid workspace ambiguity.
