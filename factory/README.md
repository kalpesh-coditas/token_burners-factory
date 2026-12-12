# Factory

token_burners, set up as a software factory for one private GitHub repo, on `qwen3-coder-next`.

## Start

```bash
cp factory/.env.example factory/.env   # add the model key and GitHub token
docker compose -f factory/docker-compose.yml up -d --build
```

## Give it work

Open an issue in the target repo and add the label `factory`. New issues are picked up every
30 seconds, one at a time.

For each issue the agent clones the repo, reads the problem, builds, installs, type checks, tests,
builds, checks the UI in headless Chromium, reviews its diff, pushes to `main`, waits for CI, and
closes the issue.

If it is unsure it comments its questions and removes the label. Answer in the issue and add the
label again.

## Status and logs

| What | Where |
| --- | --- |
| Dashboard | http://localhost:4000 |
| JSON status | http://localhost:4000/api/v1/state |
| token_burners log | `factory/.factory/log/token_burners.log*` |
| Status every 180s | `factory/.factory/log/status.log` |
| Agent transcripts (commands and replies) | `factory/.factory/sessions/` |
| Container output | `docker compose -f factory/docker-compose.yml logs factory` |

## Settings from the team factory file

| Factory file | Here |
| --- | --- |
| provider `therix`, model `qwen3-coder-next`, `context`, `tool_output_max_lines` (as a token limit) | `codex.toml` |
| `max_parallel_agents`, `agent_max_steps` (as turns per run) | `WORKFLOW.md` front matter |
| `task_max_builder_runs` | `WORKFLOW.md` `before_run` hook (enforced) |
| review, CI and question limits, UI start timeout | `WORKFLOW.md` prompt |
| `status.every_seconds`, `post_to_github_issue: false` | `entrypoint.sh`, prompt |

`max_concurrent` is covered by running one agent. `requests_per_minute` is not throttled: a rejected turn fails
the run, which is retried with backoff.

Not applied, because token_burners or Codex has no equivalent: `max_tokens`, run time and token budgets, the `super120`
fallback (the file does not define it), question timeout (it waits for your answer), `cache`,
`engine`, and the `github` fork and PR block (work goes straight to `main`).

An issue is paused (comment posted, label removed) after 5 runs without finishing; runs that fail on model
errors count too. The other limits in the prompt are instructions to the model, not enforced.

## Security

The agent has full access inside its container and holds the GitHub token, so scope that token to
the target repo only. It can also read the model key from the Codex process, although its shell
commands do not get it in their environment. The dashboard is published on
localhost only and has no login.
