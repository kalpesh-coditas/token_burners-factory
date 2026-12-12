# The token_burners factory

You write a GitHub issue. The factory builds it in your private repo, tests it, pushes to `main`,
waits for CI and closes the issue. It runs on `qwen3-coder-next`, an open-weight model.

## Architecture

[Picture version](architecture.png)

```mermaid
flowchart TB
  you(["You"]) -->|"1. open an issue labeled 'factory'"| issues["GitHub issues<br/>(your private repo)"]
  issues -->|"2. picked up within 30s"| orch

  subgraph machine["Your machine: Docker Compose"]
    orch["token_burners orchestrator<br/>dashboard :4000, logs"]
    orch -->|"3. clone into its own workspace, start"| codex["Codex agent"]
    codex -->|"4. build, test, check in Chromium"| tools["pnpm, Vitest, Playwright"]
    tools -->|"API tests"| db[("PostgreSQL 17")]
  end

  codex <-->|"prompts and tool calls"| model["Therix<br/>qwen3-coder-next"]
  codex -->|"5. push"| main["main branch"]
  main -->|"6. runs"| ci["GitHub Actions<br/>test and build"]
  ci -->|"7. green: report and close"| done(["Issue closed"])
  codex -.->|"unsure: comment and remove label"| you
```

## Set up (once)

You need Docker Desktop, a private GitHub repo for your app, and a Therix key.

1. Create a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens) for
   **only** your app repo: **Contents**, **Issues** and **Workflows** = read and write,
   **Actions** = read.
2. Create the label `factory` in the app repo.
3. Copy the settings file and fill it in:

   ```bash
   cp factory/.env.example factory/.env
   ```

   | Setting | Value |
   | --- | --- |
   | `FACTORY_THERIX_KEY` | your model key |
   | `FACTORY_GH_TOKEN` | the token from step 1 |
   | `TARGET_REPO` | `owner/repo` of your app |

Never commit `factory/.env` or paste its keys into an issue.

## Run

Run these from the repo root.

| Do this | Command |
| --- | --- |
| Start, or apply changes | `docker compose -f factory/docker-compose.yml up -d --build` |
| Stop | `docker compose -f factory/docker-compose.yml down` |
| Stop and delete workspaces | `docker compose -f factory/docker-compose.yml down -v` |

The factory starts again with Docker until you stop it. `--build` restarts it and interrupts a
running issue, which then resumes from its workspace.

## Give it work

Open an issue and add the label `factory`. One issue is worked at a time.

Good issues say what "done" means:

```markdown
Let users edit a todo's title.

## Acceptance criteria
- Clicking a title makes it editable; Enter saves, Escape cancels.
- An empty title is rejected with a message.
- A user cannot edit another user's todo.

Out of scope: editing several todos at once.
```

For each issue the agent reads the problem, writes code and tests, type checks, tests, builds,
checks the screens in headless Chromium, reviews its own diff, pushes to `main`, waits for CI and
closes the issue with a report. A large issue may be split into smaller ones first.

## When it needs you

If the agent is unsure, or has used 5 runs without finishing, it comments on the issue and removes
the `factory` label. Reply in the issue, then add the label again.

To stop work on an issue, remove the label yourself. Closing the issue also deletes its workspace.

## Watch it

| What | Where |
| --- | --- |
| Dashboard | http://localhost:4000 |
| JSON status | http://localhost:4000/api/v1/state |
| Orchestrator log | `factory/.factory/log/token_burners.log*` |
| Status every 180s | `factory/.factory/log/status.log` |
| Agent transcripts (commands and replies) | `factory/.factory/sessions/` |
| Startup errors | `docker compose -f factory/docker-compose.yml logs factory` |

## Change something

| Change | File, then rebuild |
| --- | --- |
| Model or endpoint (it must support the OpenAI Responses API) | `codex.toml`; for a new key name also `docker-compose.yml`, `entrypoint.sh`, `.env` |
| What the agent is told, the app stack, run limits | `WORKFLOW.md` |
| Tools inside the container | `Dockerfile` |
| App repo | `TARGET_REPO` and the token in `.env` |

## Problems

| Symptom | Cause and fix |
| --- | --- |
| `status=404` in the log | The token has no access to `TARGET_REPO`. Edit the token. |
| `status=401` in the log | The token is wrong or expired. |
| An issue is not picked up | It needs the `factory` label and must be open. |
| The same issue keeps retrying | Read `token_burners.log` and the newest transcript; a bad model key or rate limit is a likely cause. |
| The label disappeared | The agent asked a question or hit 5 runs. Read the last comment. |

## Settings from the team factory file

| Factory file | Here |
| --- | --- |
| provider `therix`, model `qwen3-coder-next`, `context`, `tool_output_max_lines` (as a token limit) | `codex.toml` |
| `max_parallel_agents`, `agent_max_steps` (as turns per run) | `WORKFLOW.md` front matter |
| `task_max_builder_runs` | `WORKFLOW.md` `before_run` hook (enforced) |
| review, CI and question limits, UI start timeout | `WORKFLOW.md` prompt |
| `status.every_seconds`, `post_to_github_issue: false` | `entrypoint.sh`, prompt |

`max_concurrent` is covered by running one agent. `requests_per_minute` is not throttled: a rejected
turn fails the run, which is retried with backoff.

Not applied, because token_burners or Codex has no equivalent: `max_tokens`, run time and token
budgets, the `super120` fallback (the file does not define it), question timeout (it waits for your
answer), `cache`, `engine`, and the `github` fork and PR block (work goes straight to `main`).

Apart from the 5-run limit, limits in the prompt are instructions to the model, not enforced.

## Security

The agent has full access inside its container and holds the GitHub token, so scope that token to
the app repo only. It can also read the model key from the Codex process, although its shell
commands do not get it in their environment. The dashboard is published on localhost only and has
no login.
