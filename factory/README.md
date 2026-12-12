# The token_burners factory

Type what you want built on the factory's web page. Agents build it in parallel in your private repo,
test it and open pull requests; a main manager merges them and resolves conflicts. It runs on
`moonshotai/kimi-k3.1-pro`, falling back to super120, four OpenRouter models, then `qwen3-coder-next` from the team factory file, with no third-party agent CLI.

## Architecture

[Picture version](architecture.png). The web page, orchestrator, agents, manager, heartbeat and database
all run in Docker on your machine. The model and GitHub are outside it.

```mermaid
flowchart TB
  you(["You"])
  subgraph docker["Docker on your machine"]
    ui["Web page :8080 (ui.js, app.jsx)<br/>prompt, phases, questions, log<br/>Stop, Resume, Reset"]
    orch["token_burners orchestrator :4000"]
    agents["Agents (agent.js)<br/>own clone, database, ports"]
    manager["Main manager (manager.js)<br/>merges, resolves conflicts"]
    db[("PostgreSQL 17")]
    data[("Saved data<br/>logs, run state, workspaces")]
    reporter["Heartbeat (reporter.js)<br/>separate process"]
  end
  issues["GitHub issues"]
  pulls["Pull requests and CI"]
  main["main branch"]
  model["kimi-k3.1-pro (NVIDIA)<br/>fallback: super120, OpenRouter, then qwen3-coder-next"]
  floor["Factory Floor dashboard"]

  you -->|"1. prompt"| ui
  ui -->|"2. new issue, answers"| issues
  issues -->|"3. picked up"| orch
  orch -->|"4. one per issue, in parallel"| agents
  agents <-->|"model calls"| model
  agents --> db
  agents -->|"code, phase"| data
  agents -->|"5. branch and context file"| pulls
  pulls -->|"6. oldest first"| manager
  manager -->|"7. merge, then clean up"| main
  manager <-->|"conflicts"| model
  ui -.->|"stop, reset, new run"| data
  data <-.->|"requests, status"| manager
  data -.->|"status"| reporter
  reporter -->|"every 15s"| floor
```

## Set up (once)

You need Docker Desktop, a private GitHub repo for your app, and a Therix key.

1. Create a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens) for
   the repos the factory may work in: **Contents**, **Issues**, **Pull requests** and **Workflows** = read and write,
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

## Choose the repo

`TARGET_REPO` is the starting repo. To build in another one, paste its link under **Repository** next to your
request and press **Start building in this repo**. The token must have access to it (private repos too), and its
default branch must be `main`. The factory files the request there, restarts, clones the repo and starts work.
It keeps using that repo until you choose another. The choice is saved in `factory/.factory/log/repo`; delete
that file to go back to `TARGET_REPO`.

In a repo that already has code, agents keep its stack, tools, layout and CI. The stack in `WORKFLOW.md` is for
new apps.

Switching discards local workspaces, unpushed work, run state, the human intervention count and the agents'
test databases. Nothing already on GitHub is removed, and logs and token totals are kept.

## Give it work

Open **http://localhost:8080**, describe what you want and press **Add to this run** (or **Start as new run**).
The first line is the title. Say what "done" means:

```
Build a todo app
Users register and sign in, and manage only their own todos.
pnpm seed loads a demo user.
```

(An issue labeled `factory` opened directly on GitHub works too.)

## How a run goes

The web page shows the phase the run has reached: **Analyze**, **Plan**, **Build**, **QA**, **Merge & ship**.

```mermaid
flowchart TB
  start(["Your request: a GitHub issue labelled factory"]) --> analyze["Agent reads the request and code,<br/>writes acceptance criteria"]
  analyze -->|"unclear"| ask["Question on the web page"]
  ask -->|"you answer"| analyze
  analyze --> big{"Whole app or<br/>several features?"}
  big -->|"yes"| split["Split: foundation issue now,<br/>features labelled factory-waiting"]
  split -->|"foundation first, then features in parallel"| analyze
  big -->|"no"| build["Write code, then QA: Vitest tests for<br/>each acceptance criterion, type check, build,<br/>check screens in Chromium"]
  build --> ci{"CI green?"}
  ci -->|"no, fix up to 2 times"| build
  ci -->|"still no"| ask
  ci -->|"yes"| pr["Pull request,<br/>label factory-review"]
  pr --> conflict{"Manager: conflicts<br/>with main?"}
  conflict -->|"yes: resolve and push"| conflict
  conflict -->|"no"| behind{"Behind main?"}
  behind -->|"yes: update branch"| conflict
  behind -->|"no"| checks{"CI passed?"}
  checks -->|"no: send back"| build
  checks -->|"yes"| merge["Squash merge, close issue,<br/>delete branch"]
  merge --> more{"Work left?"}
  more -->|"yes"| analyze
  more -->|"no"| done(["Remove context files, report done"])
```

1. A large prompt is split: one **foundation** issue first, then independent features.
2. When the foundation is merged, all feature issues start at once, one agent each.
3. Each agent works on branch `issue-N`. In QA it writes Vitest tests for each acceptance criterion (or uses the
   repo's existing test runner), type checks, builds and checks the screens in Chromium. Then it writes
   `.factory-context/issue-N.md`, waits for CI and opens a pull request.
4. The manager merges pull requests oldest first. It updates a branch with the newest `main` and waits
   for CI before merging. On a conflict it reads the context files and resolves it.
5. When nothing is left, it removes `.factory-context/` and reports **done**.

There is no practical limit on parallel agents (1000). They share one model endpoint, so beyond a few
agents they mostly wait on it, and each one uses memory for its own install and tests.

**Stop** pauses every agent and all merging (issues move to the `factory-stopped` label) and **Resume**
continues them; each takes up to a minute, and each stop counts as a human intervention. The sidebar
lists earlier sessions; click one to read its log.

**Start as new run** closes the open issues and pull requests, then starts your new request. Merged
code, branches, old logs, token totals and the human intervention count are kept.

**Reset everything** (top of the page) closes the open issues and pull requests and deletes every earlier
run: logs, transcripts, status log, token and intervention counts, workspaces and the agents' test databases.
Merged code and branches stay. It waits for running agents to stop, and it cannot be undone.

## Where the code is

Agents write inside the container, one folder per issue: `/data/workspaces/GH-N` (Docker volume
`factory_workspaces`). Finished work is pushed to branch `issue-N` in your repo and merged into `main`.

- Watch it live: in VS Code with the Dev Containers extension, run **Dev Containers: Attach to Running
  Container**, pick `factory-factory-1` and open the issue's folder. Do not edit while its agent is working.
- Copy it out, without `node_modules` (change `GH-1` to your issue):

  ```bash
  docker exec factory-factory-1 tar -C /data/workspaces/GH-1 --exclude=node_modules -czf /tmp/code.tgz .
  docker cp factory-factory-1:/tmp/code.tgz .
  mkdir code
  tar -xzf code.tgz -C code
  ```

**Reset everything**, switching repo and `down -v` delete these folders. Copy what you need first.

## When it needs you

A question appears on the web page: type the answer and send it. An agent asks when the requirement is
unclear, when it used 5 runs without finishing, or when a pull request failed to merge 3 times.

## Models

| Name | Model | Key in `factory/.env` | Used |
| --- | --- | --- | --- |
| kimi | `moonshotai/kimi-k3.1-pro` (NVIDIA) | `NVIDIA_API_KEY` | by default; at most 3 requests at once |
| super120 | `nvidia/nemotron-3.5-super-vl-120b-a12b` (NVIDIA) | `NVIDIA_API_KEY` | after kimi fails for 120s, for 5 minutes; at most 3 requests at once |
| deepseek | `deepseek/deepseek-v4.1-flash` (OpenRouter) | `OPENROUTER_API_KEY` | after the one above fails; at most 3 requests at once |
| glm | `z-ai/glm-5.3-flash` (OpenRouter) | `OPENROUTER_API_KEY` | after the one above fails; at most 3 requests at once |
| muse | `meta/muse-ember` (OpenRouter) | `OPENROUTER_API_KEY` | after the one above fails; at most 3 requests at once |
| qwen35b | `qwen/qwen4-35b-a3b` (OpenRouter) | `OPENROUTER_API_KEY` | after the one above fails; at most 3 requests at once |
| coder | `qwen3-coder-next` (Therix) | `FACTORY_THERIX_KEY` | when all above fail; at most 3 requests at once |

The web page lists them with their calls and tokens, and marks the one answering right now as live. A model is skipped until its key is set.

## Heartbeat to Factory Floor

Set `FACTORY_FLOOR_URL` and `FACTORY_FLOOR_TOKEN` in `factory/.env`. It sends your stages
(analyze, plan, build, qa, merge + ship), a heartbeat every 15s and on each change, and **done** once. It runs as a
separate process: errors and timeouts are logged and the factory carries on. Without the URL it
only records what it would send in `status.log`. If the server rejects a stage as unknown, it sends the stage
list again and retries. Use one token for one factory: two factories on a token overwrite each other.

**Before the real run**, reset so old work is not counted (**Reset everything**, or the commands below), then
set the URL:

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
| Web page: prompt, project phases, status, questions, live log | http://localhost:8080 |
| Orchestrator dashboard | http://localhost:4000 |
| Everything from one session | `factory/.factory/log/session-<start>.log` |
| What was sent to Factory Floor | `factory/.factory/log/status.log` |
| Full agent conversations | `factory/.factory/log/transcripts/` |

## Change something

| Change | File, then rebuild |
| --- | --- |
| Models, endpoints, token limits | `models.json` |
| Web page | `app.jsx` (screen), `ui.html` (styles), `ui.js` (server) |
| What is sent to Factory Floor | `reporter.js` |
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
| Heartbeat shows `not in your stages` repeatedly | Something else is posting with your token. Stop it. |
| A button or change is missing from the web page | Rebuild with `up -d --build`, then reload the page. |

## Settings from the team factory file

| Factory file | Here |
| --- | --- |
| provider, model, `context`, `max_tokens`, `fallbacks` | `models.json` |
| `tool_mode: native`, `engine: native` | `agent.js` |
| `builder_max_steps`, `tool_output_max_lines`, `read_file_max_lines`, `command_timeout_seconds` | `agent.js` |
| `task_max_builder_runs` | `WORKFLOW.md` `before_run` hook |
| review, CI and UI limits | `WORKFLOW.md` prompt |

`max_parallel_agents: 1` is replaced by parallel agents, as you asked. Not applied: run time and token
budgets, `requests_per_minute` (rejections are retried), the question timeout, `cache`, and `price_*` (the coder model's
cost is reported as 0).

## Security

Agents have full access inside the container and can reach the GitHub token, so scope it to the app
repo only. The model key is hidden from their commands, but code running in the container could still
find it. The web page and dashboard have no login and are published on localhost only. Secrets are
masked in the logs. The Factory Floor token is sent to `FACTORY_FLOOR_URL`, unencrypted if that is an `http` URL.
