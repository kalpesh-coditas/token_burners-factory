# The token_burners factory

Type what you want built on the factory's web page. Agents build it in parallel in your private repo,
test it and open pull requests; a main manager merges them and resolves conflicts. It runs on
`qwen3-coder-next`, the open-weight model in the team factory file, with no third-party agent CLI.

## Architecture

[Picture version](architecture.png). The web page, orchestrator, agents, manager, heartbeat and database
all run in Docker on your machine.

```mermaid
flowchart TB
  you(["You"]) -->|"1. prompt"| ui["Web page :8080<br/>status, questions, log"]
  ui -->|"2. new issue"| issues["GitHub issues"]
  issues -->|"3. picked up"| orch["token_burners orchestrator"]
  orch -->|"4. one per issue, in parallel"| agents["Agents (agent.js)<br/>own clone, database, ports"]
  agents <-->|"model calls"| model["Therix: qwen3-coder-next"]
  agents --> db[("PostgreSQL 17")]
  agents -->|"5. branch and context file"| pulls["Pull requests and CI"]
  pulls -->|"6. oldest first"| manager["Main manager (manager.js)<br/>resolves conflicts"]
  manager -->|"7. merge, then clean up"| main["main branch"]
  reporter["Heartbeat (reporter.js)<br/>separate process"] -->|"every 60s"| floor["Factory Floor dashboard"]
```

## Set up (once)

You need Docker Desktop, a private GitHub repo for your app, and a Therix key.

1. Create a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens) for
   **only** your app repo: **Contents**, **Issues**, **Pull requests** and **Workflows** = read and write,
   **Actions** = read.
2. Copy the settings file and fill it in:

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

Open **http://localhost:8080**, describe what you want and press **Start**. The first line is the title.
Say what "done" means:

```
Build a todo app
Users register and sign in, and manage only their own todos.
pnpm seed loads a demo user.
```

(An issue labeled `factory` opened directly on GitHub works too.)

## How a run goes

1. A large prompt is split: one **foundation** issue first, then independent features.
2. When the foundation is merged, all feature issues start at once, one agent each.
3. Each agent works on branch `issue-N`, tests, checks the screens in Chromium, writes
   `.factory-context/issue-N.md`, waits for CI and opens a pull request.
4. The manager merges pull requests oldest first. It updates a branch with the newest `main` and waits
   for CI before merging. On a conflict it reads the context files and resolves it.
5. When nothing is left, it removes `.factory-context/` and reports **done**.

There is no practical limit on parallel agents (1000). They share one model endpoint, so beyond a few
agents they mostly wait on it, and each one uses memory for its own install and tests.

## When it needs you

A question appears on the web page: type the answer and send it. An agent asks when the requirement is
unclear, when it used 5 runs without finishing, or when a pull request failed to merge 3 times.

## Models

| Name | Model | Key in `factory/.env` | Used |
| --- | --- | --- | --- |
| coder | `qwen3-coder-next` (Therix) | `FACTORY_THERIX_KEY` | by default |
| super120 | `nvidia/nemotron-3.5-super-vl-120b-a12b` (NVIDIA) | `NVIDIA_API_KEY` | when coder fails, for 5 minutes; at most 2 requests at once |

The web page lists them with their calls and tokens. `super120` is skipped until its key is set.

## Heartbeat to Factory Floor

Set `FACTORY_FLOOR_URL` and `FACTORY_FLOOR_TOKEN` in `factory/.env`. It sends your stages
(plan, build, merge, ship), a heartbeat every 60s and on each change, and **done** once. It runs as a
separate process: errors and timeouts are logged and the factory carries on. Without the URL it
only records what it would send in `status.log`.

**Before the real run**, reset so old work is not counted, then set the URL:

```bash
docker compose -f factory/docker-compose.yml down -v
rm -rf factory/.factory/log
```

The first `done` is your finish time. A new prompt after that clears it until the next `done`.
`human_interventions` counts your answers and every prompt after the first; add anything you fix by
hand with `FACTORY_MANUAL_INTERVENTIONS`.

## Watch it

| What | Where |
| --- | --- |
| Web page: prompt, status, questions, live log | http://localhost:8080 |
| Orchestrator dashboard | http://localhost:4000 |
| Everything from one session | `factory/.factory/log/session-<start>.log` |
| What was sent to Factory Floor | `factory/.factory/log/status.log` |
| Full agent conversations | `factory/.factory/log/transcripts/` |

## Change something

| Change | File, then rebuild |
| --- | --- |
| Models, endpoints, token limits | `models.json` |
| Agent step and output limits | top of `agent.js` |
| What agents are told, the app stack, run limits | `WORKFLOW.md` |
| Merging and conflict rules | `manager.js` |
| Tools inside the container | `Dockerfile` |
| App repo | `TARGET_REPO` and the token in `.env` |

Check the factory's own code without keys or network:

```bash
docker run --rm --entrypoint node factory /opt/factory/selfcheck.js
```

## Problems

| Symptom | Cause and fix |
| --- | --- |
| `GitHub 403` or `404` in the log | The token lacks a permission or access to `TARGET_REPO`. |
| `GitHub 401` in the log | The token is wrong or expired. |
| An issue is not picked up | It needs the `factory` label and must be open. |
| `model retry` lines | The endpoint is busy or rejecting; the agent retries on its own. |
| Heartbeat shows `[401]` or `failed` | Check the Factory Floor URL and token. The factory keeps running. |

## Settings from the team factory file

| Factory file | Here |
| --- | --- |
| provider, model, `context`, `max_tokens`, `fallbacks` | `models.json` |
| `tool_mode: native`, `engine: native` | `agent.js` |
| `builder_max_steps`, `tool_output_max_lines`, `read_file_max_lines`, `command_timeout_seconds` | `agent.js` |
| `task_max_builder_runs` | `WORKFLOW.md` `before_run` hook |
| review, CI and UI limits | `WORKFLOW.md` prompt |

`max_parallel_agents: 1` is replaced by parallel agents, as you asked. Not applied: run time and token
budgets, `requests_per_minute` (rejections are retried), the question timeout, `cache`, and `price_*` (cost is reported as 0).

## Security

Agents have full access inside the container and can reach the GitHub token, so scope it to the app
repo only. The model key is hidden from their commands, but code running in the container could still
find it. The web page and dashboard have no login and are published on localhost only. Secrets are
masked in the logs. Factory Floor uses plain HTTP, as its guide specifies.
