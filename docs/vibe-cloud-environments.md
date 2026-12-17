# Vibe cloud environments

| Environment | Setup and network | Observed tools | Lane coverage |
| --- | --- | --- | --- |
| Claude cloud | Install the repository's cloud setup script in the environment. GitHub access must cover the pinned source and result refs. | The capability lane measures Docker startup, Chromium, a displayless Electron launch, and the host tools. | Prior runs covered containerized browser E2E, displayless Desktop E2E, and Postgres integration through the committed setup. |
| Codex cloud for symphony-alpha | Published. Use the full config ID from the environment settings URL and fetch the pinned source ref inside the turn. | The ISS-16041 probe observed Node 24, pnpm, and rootless Docker. It found neither `psql` nor `xvfb-run`. | Node checks have the basic runtime. Docker-backed E2E still needs a committed lane proof. Postgres integration and Electron require additional setup and measurement. |
| Codex cloud for claude-plugins | Unpublished at the time of ISS-16041, with no setup script or additional domains configured. The eval route needs `chatgpt.com` and `api.openai.com`. | Tool availability remains unmeasured. | Cloud evals and repository lanes depend on publication and setup. |

Codex CLI 0.175.0 removed the legacy Cloud commands. Use `codex exec --cloud --env <config-id> --json -o <file> "<brief>" </dev/null`. The JSON stream identifies the thread and records turn completion. The caller also needs the CLI exit status. Pin source in the brief since the invocation has no branch selector. Use a fresh result ref for repository changes and verify its parent against the requested commit.

The final message can carry structured evidence. It is still authored by the worker, so a live proof must check initial checkout identity, the pinned commit, and how the result returns before using it as validation evidence.

- [Codex CLI 0.175.0 release](https://github.com/openai/codex/releases/tag/rust-v0.175.0)
- [Non-interactive Cloud execution](https://github.com/openai/codex/pull/65586)
