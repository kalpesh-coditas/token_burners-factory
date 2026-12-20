# The token_burners factory

Type what you want built on the factory's web page. Agents build it in parallel in your private repo,
test it and open pull requests; a main manager merges them and resolves conflicts. It runs on
`moonshotai/kimi-k3.1-pro`, falling back to super120, four OpenRouter models, then `qwen3-coder-next` from the team factory file, with no third-party agent CLI.

## Local development (no Docker)

For day-to-day fixes, run the factory straight from this checkout. You give a problem statement, pick a repo and
FE or BE; Claude Code does the work and you get a pull request back. Nothing is merged for you.

Needs [Node 22+](https://nodejs.org), Git, the [GitHub CLI](https://cli.github.com) logged in (`gh auth login`) and
[Claude Code](https://claude.com/claude-code) logged in. No `.env`, Docker, Elixir or model keys.

**Web page.** Once, in the `factory` folder: `npm install`. Then, from the `factory` folder:

```bash
npm run local
```

Open **http://localhost:8090**. Type the problem statement, pick the repo (your repos are listed; you can also type
`owner/name`), choose FE, BE or both and the model, and press **Start**. The job's phases, its live log and finally the
pull request link appear on the page; **Stop** ends a running job. Jobs on different repos run in parallel; the list
of jobs is forgotten when the server restarts (their logs stay in `factory/.factory/local/jobs/`).

**Command line.** The same flow without the page:

```bash
node factory/local.js
```

It asks for the problem (end with an empty line), the repo (your 30 most recently pushed, or type `owner/name`),
FE, BE or both, and the model: **Sonnet, high effort** (default) or **Opus, medium effort**. Or pass everything:

```bash
node factory/local.js --repo owner/name --scope fe --model sonnet --problem-file problem.md
```

What happens:

1. The repo is cloned once to `factory/.factory/local/repos/` and a new branch `factory/<title>-<time>` is made from
   its default branch.
2. Claude Code works through analyze, plan, build, QA (tests per acceptance criterion, type check, lint, build) and
   review, then commits. It cannot push or use `gh`.
3. The branch is pushed and CI is awaited. If CI fails, Claude gets the failing log and fixes it, at most 2 times.
4. A pull request is opened with Claude's description and the CI result, and its link is printed.

Progress is printed as it goes; the full Claude session is in `factory/.factory/local/logs/`. Run one job per repo at
a time. Tests: `node --test factory/local.test.js`.

Claude runs commands on your own machine, not in a container: only point it at repos you trust.

The rest of this guide is the full factory in Docker: parallel agents, auto-merge and the Factory Floor heartbeat.

## Architecture

[Picture version](architecture.png) (it predates the local issue list). The web page, orchestrator, agents,
manager, heartbeat, issue list and databases all run in Docker on your machine. The model and GitHub are outside it.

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
    issues[("Issues (issues.js)<br/>SQLite file")]
  end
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

## Set up from scratch

On Windows, run every command in this guide in PowerShell. Git Bash rewrites paths such as `/opt/...` and breaks
some of them.

### 1. Install the tools

Install [Git](https://git-scm.com/downloads) and [Docker Desktop](https://www.docker.com/products/docker-desktop/),
then start Docker Desktop. Node, Elixir, PostgreSQL and Chromium come inside the images, which take about 5 GB of disk.
Ports 8080 and 4000 must be free. Check that Docker is running:

```bash
docker info
docker compose version
```

### 2. Get the code

```bash
git clone https://github.com/kalpesh-coditas/token_burners-factory.git
cd token_burners-factory
```

Run all later commands from this folder.

### 3. Create the repo your app is built in

This is a separate repo from the factory. [Create a private one](https://github.com/new) with a README, so that it has
a `main` branch. GitHub Actions must be on (it is by default); CI uses your account's Actions minutes. The factory
keeps its issues on your machine, not in the repo's Issues tab.

### 4. Create a GitHub token

Create a [fine-grained token](https://github.com/settings/personal-access-tokens) with access to only the repos the
factory may work in, and these repository permissions:

| Permission | Access |
| --- | --- |
| Contents, Pull requests, Workflows | Read and write |
| Actions | Read |

If an organisation owns the repo, choose it as the token's resource owner. It may have to approve the token.

### 5. Fill in the settings

```bash
cp factory/.env.example factory/.env
```

Open `factory/.env` and set:

| Setting | Needed | Value |
| --- | --- | --- |
| `FACTORY_THERIX_KEY` | yes | your Therix team key; the factory does not start without it |
| `FACTORY_GH_TOKEN` | yes | the token from step 4 |
| `TARGET_REPO` | yes | `owner/repo` from step 3 (replace the example value) |
| `NVIDIA_API_KEY` | recommended | from [build.nvidia.com](https://build.nvidia.com), for the main model and first fallback |
| `OPENROUTER_API_KEY` | no | from [openrouter.ai](https://openrouter.ai/settings/keys), for four more fallbacks |
| `FACTORY_FLOOR_URL`, `FACTORY_FLOOR_TOKEN` | no | leave empty until the real run, see [Heartbeat](#heartbeat-to-factory-floor) |

With only the Therix key, everything runs on `qwen3-coder-next`. Never commit `factory/.env` or paste its keys into an
issue.

### 6. Start it

```bash
docker compose -f factory/docker-compose.yml up -d --build
```

The first build downloads everything and takes several minutes; later ones are much faster.

### 7. Check that it works

1. Both `factory` and `db` should be `Up`:

   ```bash
   docker compose -f factory/docker-compose.yml ps
   ```

   If `factory` keeps restarting, `docker compose -f factory/docker-compose.yml logs factory` names the missing setting.
2. Test the factory's own code, without keys or network. It ends with `ALL CHECKS PASSED`:

   ```bash
   docker run --rm --entrypoint node factory /opt/factory/selfcheck.js
   ```
3. Open **http://localhost:8080**. Under **Models**, each key you filled in shows **set**. The **Live log** should have no
   `GitHub 401`, `403` or `404` lines.

### 8. Build something small first

Type a small request on the web page, for example `Add a page that says hello`, and press **Add to this run**. An issue
is added to the factory's [issue list](#where-the-issues-are), an agent picks it up within about 30 seconds, and the phases on the page start to move. It is
finished when the page says **Done** and the code is on `main`. If it stops on the way, see [Problems](#problems).

## Start and stop

| Do this | Command |
| --- | --- |
| Start, or apply changes (also to `.env`) | `docker compose -f factory/docker-compose.yml up -d --build` |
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

## Where the issues are

Requests, the issues agents split them into, questions and answers are kept in a SQLite file,
`factory/.factory/log/issues.db`, not in GitHub's Issues tab. It survives `down` and `down -v`. `issues.js` serves
it to the factory in GitHub's issue format and passes every other GitHub call (pull requests, CI) on to GitHub.
Issue numbers count from 1 for each repo. Pull requests say `Factory issue N` and close nothing on GitHub.

Read it from the running container:

```bash
docker exec factory-factory-1 sqlite3 -header -column /data/log/issues.db "select number, state, labels, title from issues"
docker exec factory-factory-1 sqlite3 /data/log/issues.db "select number, body from comments order by id"
```

Delete the file only while the factory is stopped. Issues opened on GitHub are ignored.

## How a run goes

The web page shows the phase the run has reached: **Analyze**, **Plan**, **Build**, **QA**, **Merge & ship**.

```mermaid
flowchart TB
  start(["Your request: an issue labelled factory"]) --> analyze["Agent reads the request and code,<br/>writes acceptance criteria"]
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

In PowerShell the second command is `Remove-Item -Recurse -Force factory/.factory/log`.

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
| Where issues are kept | `issues.js` |
| Tools inside the container | `Dockerfile` |
| App repo | `TARGET_REPO` and the token in `.env` |

After a rebuild, run the self-check from [step 7](#7-check-that-it-works) again.

## Problems

| Symptom | Cause and fix |
| --- | --- |
| `factory` keeps restarting | A required setting is missing in `factory/.env`. `docker compose -f factory/docker-compose.yml logs factory` names it. |
| `port is already allocated` on start | Another program uses port 8080 or 4000. Stop it, then start again. |
| `Cannot find module '...Git/opt/factory/...'` | You are in Git Bash on Windows. Use PowerShell. |
| `GitHub 403` or `404` in the log | The token lacks a permission or access to `TARGET_REPO`. |
| `GitHub 401` in the log | The token is wrong or expired. |
| An issue is not picked up | It needs the `factory` label and must be open; see [Where the issues are](#where-the-issues-are). |
| `[issues]` errors in the log | `issues.js` could not open `factory/.factory/log/issues.db`. Check that the folder is writable. |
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
find it. Agents can also change the issue list directly. The issue service listens inside the container only. The web page and dashboard have no login and are published on localhost only. Secrets are
masked in the logs. The Factory Floor token is sent to `FACTORY_FLOOR_URL`, unencrypted if that is an `http` URL.
