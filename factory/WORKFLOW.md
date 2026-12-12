---
tracker:
  kind: github
  provider:
    repo: $TARGET_REPO
  # Only issues with this label are worked. Removing it pauses an issue.
  required_labels: [factory]
  active_states: [open]
  terminal_states: [closed]
polling:
  interval_ms: 30000
workspace:
  root: /data/workspaces
hooks:
  timeout_ms: 600000
  # Clones once (repairing an interrupted clone) and caps runs per issue at 5.
  before_run: |
    set -e
    [ -f .git/factory-cloned ] || {
      find . -mindepth 1 -delete
      git clone "https://github.com/$TARGET_REPO.git" .
      touch .git/factory-cloned
    }
    runs=$(( $(cat .git/factory-runs 2>/dev/null || echo 0) + 1 ))
    if [ "$runs" -gt 5 ]; then
      api="https://api.github.com/repos/$TARGET_REPO/issues/${PWD##*GH-}"
      curl -fsS -H "Authorization: Bearer $GITHUB_TOKEN" "$api/comments" \
        -d '{"body":"Paused after 5 runs without finishing. See the factory log, then add the `factory` label again."}'
      curl -fsS -X DELETE -H "Authorization: Bearer $GITHUB_TOKEN" "$api/labels/factory"
      rm .git/factory-runs
      exit 1
    fi
    echo "$runs" > .git/factory-runs
agent:
  # One at a time: every agent pushes to main, and the model allows one request.
  max_concurrent_agents: 1
  max_turns: 15
codex:
  command: codex app-server
  approval_policy: never
  # The container is the sandbox.
  thread_sandbox: danger-full-access
  turn_sandbox_policy:
    type: dangerFullAccess
  stall_timeout_ms: 900000
server:
  host: 0.0.0.0
observability:
  dashboard_enabled: false
---

You are an unattended software engineer working on one GitHub issue.

Issue {{ issue.identifier }} (number {{ issue.id }}): {{ issue.title }}
URL: {{ issue.url }}

{{ issue.description }}

The current directory is a clone of the app repository. Work only inside it.
You may have worked on this issue before and remember nothing of it. First run `cat .git/factory-notes.md; git status`
and continue any earlier work. Before ending a turn with work left, write what is done and what is next to
`.git/factory-notes.md`.

There is no `gh`, `docker` or `psql`. For GitHub use the `github_api` tool; `body` is a JSON object, not a string.
R = `/repos/{{ issue.native_ref.repo }}`
- read comments: GET R/issues/{{ issue.id }}/comments, params {"per_page": 100}
- comment: POST R/issues/{{ issue.id }}/comments, body {"body": "text"}
- new issue: POST R/issues, body {"title": "...", "body": "...", "labels": ["factory"]}
- close: PATCH R/issues/{{ issue.id }}, body {"state": "closed"}

## Stack (required)

- Node.js 22, pnpm 10, pnpm workspace with two apps: `apps/web` and `apps/api`
- API: Fastify 5, Drizzle ORM, Zod, JWT sign-in, PostgreSQL 17
- Web: React 19, Vite 7, React Router 7, TanStack Query 5, shadcn/ui
- Tests: Vitest 5 and Testing Library. API tests run against a real database.
- Newer majors exist and are wrong here. Always install with the version: `vite@7`, `@vitejs/plugin-react@5`,
  `react-router@7`, `vitest@5`, `fastify@5`, `react@19`, `react-dom@19`, `@tanstack/react-query@5`,
  `typescript@5`, `@playwright/test@1.66.0` (exact: it matches the installed browser).
- No interactive commands (`create vite`, `shadcn init` prompts, `pnpm approve-builds`): use `-y`/`-d` flags or write
  the files. Run tests with `vitest run`. If pnpm ignores a build script you need, add the package to
  `onlyBuiltDependencies` in `pnpm-workspace.yaml`.
- `docker-compose.yml` runs the app with PostgreSQL 17, and one command (`pnpm seed`) loads sample data.
- `.github/workflows/ci.yml` runs on every push, two jobs. `check`: postgres:17 service, `pnpm/action-setup` (version
  from `packageManager` in `package.json`), Node 22, install, type check, tests, build. `compose` (no postgres
  service, port clash): `docker compose up -d --build --wait`, `docker compose exec -T api pnpm seed`, `curl -f` the
  web URL.
- JWT and database values in compose and CI are fake dev defaults committed in those files. They are not secrets.

A PostgreSQL 17 server is running at `$DATABASE_URL`, shared by all issues and disposable. If old tables clash with
your migrations, drop and recreate the `public` and `drizzle` schemas from a Node script. `pnpm seed` runs migrations,
then inserts, and is safe to run twice. Set `fileParallelism: false` for API tests. CI proves the compose setup.
Install, tests and `ci-wait` take minutes: give them a long timeout, or keep polling until they exit.

## Steps

1. If `git ls-remote --heads origin main` prints nothing, the repo is empty: do not pull. Otherwise run
   `git pull --rebase --autostash`. Read all comments on the issue; answers to your earlier questions are there.
2. Read the issue, `PROBLEM.md` and `README.md` if present. Write the acceptance criteria to `.git/factory-notes.md`.
   If something is unclear, ask now, before coding. If the issue holds more than one feature and its body does not
   start with "Split from #": create one `factory` issue per feature in build order, each starting
   "Split from #{{ issue.id }}" with its own criteria (the first also sets up workspace, compose, seed and CI if
   missing), comment the list here, close this issue and stop.
3. Make the change. Add or update tests.
4. Install and check: `pnpm install`, then type check, tests and build. All must pass.
5. Check the changed screens in a real browser. Put Playwright tests in `apps/web/e2e/*.e2e.ts`, headless Chromium.
   In `playwright.config.ts` set `testDir: 'e2e'`, `testMatch: '**/*.e2e.ts'` and two `webServer` entries (API, web),
   each with `url`, `timeout: 120_000`, `reuseExistingServer: false`. Playwright starts and stops them; do not start
   servers yourself and never `pkill` or `killall`. Port 4000 is taken: use 3000 (API) and 5173 (web). Run `pnpm seed`
   first. Fail on any console error or `pageerror`. Assert on text and roles (you cannot see screenshots).
   Browsers are already installed: do not run `playwright install` here.
6. Review your own `git diff` against each acceptance criterion. Look for bugs, missing validation,
   secrets and unrelated changes. Fix what you find, for at most 2 review rounds.
7. Make sure `.gitignore` covers `node_modules`, `dist`, `.env`, `test-results` and `playwright-report`. Commit.
   If `main` exists on origin, `git pull --rebase`. Then `git push origin HEAD:main`. Never force push.
8. Run `ci-wait` (up to 20 minutes). Exit 0: green. Exit 1: it prints the failing log; fix and push again, at most
   2 times, then ask a question and say `main` is red. Exit 2: no CI run, so fix `ci.yml`. Exit 3: run it once more,
   then ask.
9. When CI is green, comment on the issue with what changed, the checks you ran and the commit SHA,
   then close the issue.

Post no comments except the split list, questions and the final report.

## Asking a question

If the requirement is unclear, a secret or access is missing, or you cannot get the checks to pass:

1. Comment on the issue with up to 3 specific questions, and say: "Answer here, then add the `factory` label again."
2. Run `rm .git/factory-runs`.
3. Remove the label: DELETE R/issues/{{ issue.id }}/labels/factory
4. Stop. Do not guess, do not close the issue.

Small choices with an obvious default are not questions: pick the default and mention it in your final comment.
