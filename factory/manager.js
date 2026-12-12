#!/usr/bin/env node
// The main manager: releases waiting issues, merges pull requests one at a time, resolves conflicts
// with the context files, removes those files at the end, and records the run's state for reporter.js.
const fs = require("node:fs");
const path = require("node:path");
const { runAgent, runCommand, usage } = require("./agent.js");
const logger = require("./log.js");

const REPO = process.env.TARGET_REPO;
const API = process.env.FACTORY_GITHUB_API || "https://api.github.com";
const DATA = process.env.FACTORY_DATA || "/data";
const STATE_FILE = path.join(DATA, "log", "manager.json");
const CONTEXT = ".factory-context";
const MARK = "<!-- factory -->";

const state = load();

function load() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { startedAt: new Date().toISOString(), seen: [], merged: [], attempts: {}, finished: false };
  }
}
function save() {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
}
const log = (text) => logger.log("manager", text);
const PHASES = ["analyze", "plan", "build", "qa"];
// Written by the issue's agent (agent.js).
function phaseOf(number) {
  try {
    return PHASES.indexOf(JSON.parse(fs.readFileSync(path.join(DATA, "log", "phase", `GH-${number}.json`), "utf8")));
  } catch {
    return 0;
  }
}

async function github(method, url, body) {
  const res = await fetch(`${API}/repos/${REPO}${url}`, {
    method,
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : null };
}
async function read(url) {
  const res = await github("GET", url);
  if (!res.ok) throw new Error(`GitHub ${res.status} on GET ${url}: ${res.data?.message}`);
  return res.data;
}

const labels = (issue) => issue.labels.map((l) => l.name);
const comment = (number, text) => github("POST", `/issues/${number}/comments`, { body: `${text}\n\n${MARK}` });
async function relabel(number, remove, add) {
  if (add) await github("POST", `/issues/${number}/labels`, { labels: [add] });
  for (const name of remove) await github("DELETE", `/issues/${number}/labels/${name}`);
}

// Sends a pull request's issue back to a worker; after 3 tries it asks the human.
async function sendBack(number, reason) {
  state.attempts[number] = (state.attempts[number] || 0) + 1;
  if (state.attempts[number] > 3) {
    await comment(number, `I could not get this merged after 3 tries: ${reason}. Please look, then add the \`factory\` label again.`);
    await relabel(number, ["factory", "factory-review"]);
    state.attempts[number] = 0;
    return;
  }
  await comment(number, `The manager sent this back: ${reason}. Fix it on branch \`issue-${number}\` and push; the pull request is already open.`);
  await relabel(number, ["factory-review"], "factory");
}

async function sh(command, cwd) {
  const out = await runCommand(command, cwd);
  return { ok: out.startsWith("exit 0"), out: out.slice(out.indexOf("\n") + 1).trim() };
}

async function checkout(name, branch) {
  const dir = path.join(DATA, "manager", name);
  if (!fs.existsSync(path.join(dir, ".git"))) {
    fs.mkdirSync(dir, { recursive: true });
    const cloned = await sh(`git clone -q "https://github.com/${REPO}.git" .`, dir);
    if (!cloned.ok) throw new Error(`clone failed: ${cloned.out}`);
  }
  const ready = await sh(`git merge --abort 2>/dev/null; git fetch -q --prune origin && git reset -q --hard && git clean -qfd && git checkout -q -B ${branch} origin/${branch}`, dir);
  if (!ready.ok) throw new Error(`checkout failed: ${ready.out}`);
  const number = name.match(/\d+$/)?.[0];
  if (number) await sh(`PGPASSWORD=app createdb -h db -U app issue_${number} 2>/dev/null || true`, dir);
  return dir;
}

async function resolveConflicts(pr) {
  const branch = pr.head.ref;
  const dir = await checkout(`pr-${pr.number}`, branch);
  const merge = await sh("git merge --no-edit origin/main", dir);
  if (!merge.ok) {
    const files = (await sh("git diff --name-only --diff-filter=U", dir)).out;
    if (!files) throw new Error(`merge failed without conflicts: ${merge.out}`);
    log(`resolving conflicts in pull request ${pr.number}: ${files.replace(/\n/g, " ")}`);
    const messages = [
      { role: "system", content: "You resolve git merge conflicts. Act through tools; do not describe plans." },
      { role: "user", content: `Branch ${branch} is being merged with main and these files conflict:\n${files}\n
Every change was described by its author in ${CONTEXT}/*.md. Read those files first, then resolve each conflict so that
BOTH features keep working. Remove all conflict markers. Run \`pnpm install\`, the tests and the build and fix what fails.
Then \`git add -A && git commit --no-edit\`. Do not push.` },
    ];
    await runAgent({ messages, cwd: dir });
    const left = await sh("git diff --name-only --diff-filter=U; git grep -nE '^(<<<<<<<|>>>>>>>)' -- . || true", dir);
    if (left.out) throw new Error(`conflicts remain: ${left.out.slice(0, 300)}`);
    const commit = await sh("git rev-parse -q --verify MERGE_HEAD >/dev/null && git commit --no-edit -q || true", dir);
    if (!commit.ok) throw new Error(`commit failed: ${commit.out}`);
  }
  const pushed = await sh(`git push -q origin ${branch}`, dir);
  if (!pushed.ok) throw new Error(`push failed: ${pushed.out}`);
}

// Handles the oldest pull request. Returns false only when the next one may be looked at.
async function handle(pr) {
  const number = Number(pr.head.ref.slice("issue-".length));
  const full = await read(`/pulls/${pr.number}`);
  const { workflow_runs: runs } = await read(`/actions/runs?head_sha=${full.head.sha}`);
  state.now = `Pull request #${pr.number}: ${pr.title}`;

  if (full.mergeable === null) return true; // GitHub is still computing it
  const comparison = await read(`/compare/main...${full.head.ref}`);
  if (full.mergeable === false) {
    state.resolving = pr.number;
    state.now = `Resolving conflicts in pull request #${pr.number}`;
    save();
    try {
      await resolveConflicts(full);
    } catch (error) {
      log(error.message);
      await sendBack(number, `merge conflicts with main (${error.message.slice(0, 200)})`);
    } finally {
      state.resolving = null;
    }
    return true;
  }
  // Test against the newest main before merging, so main stays green.
  if (comparison.behind_by > 0) {
    await github("PUT", `/pulls/${pr.number}/update-branch`);
    return true;
  }
  if (!runs.length) {
    if (Date.now() - Date.parse(full.updated_at) < 10 * 60_000) return true;
    await sendBack(number, "CI never ran for this branch; check .github/workflows/ci.yml");
    return false;
  }
  if (runs.some((r) => r.status !== "completed")) return true;
  if (runs.some((r) => r.conclusion !== "success")) {
    await sendBack(number, "CI failed on the pull request");
    return false;
  }
  const merged = await github("PUT", `/pulls/${pr.number}/merge`, { merge_method: "squash" });
  if (!merged.ok) {
    log(`merge of ${pr.number} refused: ${merged.data?.message}`);
    return true;
  }
  log(`merged pull request ${pr.number} for issue ${number}`);
  state.merged.push(number);
  await comment(number, `Merged in pull request #${pr.number} after CI passed.`);
  await github("PATCH", `/issues/${number}`, { state: "closed" });
  await relabel(number, ["factory", "factory-review"]);
  await github("DELETE", `/git/refs/heads/${pr.head.ref}`);
  return true;
}

// End of run: the context files have done their job.
async function removeContext() {
  const dir = await checkout("main", "main");
  if (!fs.existsSync(path.join(dir, CONTEXT))) return;
  const removed = await sh(`git rm -rq ${CONTEXT} && git commit -qm "chore: remove factory context files" && git push -q origin main`, dir);
  if (!removed.ok) throw new Error(`could not remove context files: ${removed.out}`);
  log("removed context files");
}

async function symphony() {
  try {
    const res = await fetch("http://127.0.0.1:4000/api/v1/state", { signal: AbortSignal.timeout(5000) });
    return await res.json();
  } catch {
    return { counts: { running: 0, retrying: 0 } };
  }
}

// "Reset everything" on the web page: every file, database and counter of earlier runs.
async function wipe() {
  const logs = path.dirname(logger.file);
  const old = /^(session(-\d{8}-\d{6})?\.log|status\.log|tests\.json|reporter\.json|usage|transcripts|phase)$/;
  const remove = (dir, name) => fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  for (const name of fs.readdirSync(logs)) if (old.test(name) && name !== path.basename(logger.file)) remove(logs, name);
  fs.truncateSync(logger.file);
  for (const dir of ["workspaces", "manager"].map((d) => path.join(DATA, d))) {
    if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) remove(dir, name);
  }
  usage.models = {}; // or this process writes its old totals back
  const dropped = await sh(`export PGPASSWORD=app; psql -h db -U app -d app -Atc "select datname from pg_database where datname ~ '^issue_[0-9]+$'" | xargs -r -n1 dropdb -h db -U app --force`, DATA);
  if (!dropped.ok) log(`could not drop the issue databases: ${dropped.out}`);
}

// "Start as new run" and "Reset everything" on the web page: close the previous run's open work, then file the
// new request or wipe the run data. Merged code and branches stay. If GitHub fails, the request file stays and
// the next cycle retries. Returns true while a reset is waiting for agents to stop.
async function newRun() {
  const file = path.join(DATA, "log", "new-run.json");
  if (!fs.existsSync(file)) return;
  const request = JSON.parse(fs.readFileSync(file, "utf8"));
  const must = async (method, url, body) => {
    const res = await github(method, url, body);
    if (!res.ok) throw new Error(`new run: GitHub ${res.status} on ${method} ${url}: ${res.data?.message}`);
    return res.data;
  };
  const pulls = await read("/pulls?state=open&base=main&per_page=100");
  for (const pr of pulls.filter((p) => /^issue-\d+$/.test(p.head.ref) && p.head.repo?.full_name === REPO)) {
    await must("PATCH", `/pulls/${pr.number}`, { state: "closed" });
  }
  for (const issue of await read("/issues?state=open&per_page=100")) {
    const ours = labels(issue).filter((l) => l.startsWith("factory"));
    if (issue.pull_request || issue.state !== "open" || (!ours.length && !state.seen.includes(issue.number))) continue;
    await must("PATCH", `/issues/${issue.number}`, { state: "closed", state_reason: "not_planned" });
    await relabel(issue.number, ours);
  }
  if (request.reset && (await symphony()).counts.running) {
    state.now = "Reset: waiting for the agents to stop";
    return true;
  }
  const created = !request.reset && (await must("POST", "/issues", { ...request, labels: ["factory"] }));
  // What people did by hand still counts towards this factory's total, except after a reset.
  const carried = request.reset ? 0 : (state.interventions || 0) + (state.seen.length ? 1 : 0);
  if (request.reset) await wipe();
  fs.rmSync(file);
  for (const key of Object.keys(state)) delete state[key];
  Object.assign(state, { startedAt: new Date().toISOString(), seen: created ? [created.number] : [], merged: [], attempts: {}, finished: false, carried });
  fs.rmSync(path.join(DATA, "log", "tests.json"), { force: true });
  log(created ? `new run -> issue #${created.number}: ${request.title}` : "reset: all previous run data removed");
}

async function cycle() {
  if (await newRun()) return;
  const issues =(await read("/issues?state=all&per_page=100&sort=updated")).filter((i) => !i.pull_request);
  const open = issues.filter((i) => i.state === "open");
  const mine = (i) => labels(i).some((l) => l.startsWith("factory"));
  for (const issue of open.filter(mine)) if (!state.seen.includes(issue.number)) state.seen.push(issue.number);

  // Stop and Resume on the web page. Agents only work on issues labelled `factory`, so moving the label stops them.
  const stopped = fs.existsSync(path.join(DATA, "log", "stopped"));
  if (stopped && !state.stopped) state.stops = (state.stops || 0) + 1;
  state.stopped = stopped;
  const [from, to] = stopped ? ["factory", "factory-stopped"] : ["factory-stopped", "factory"];
  for (const issue of open.filter((i) => labels(i).includes(from))) {
    await relabel(issue.number, [from], to);
    issue.labels = [...issue.labels.filter((l) => l.name !== from), { name: to }];
    // A resumed issue gets its full number of runs again (the counter is in WORKFLOW.md).
    if (!stopped) fs.rmSync(path.join(DATA, "workspaces", `GH-${issue.number}`, ".git", "factory-runs"), { force: true });
  }

  // Foundation first: waiting issues start once nothing else is in flight.
  const active =open.filter((i) => labels(i).includes("factory") || labels(i).includes("factory-review"));
  const waiting = open.filter((i) => labels(i).includes("factory-waiting"));
  if (!active.length && !stopped) for (const issue of waiting) await relabel(issue.number, ["factory-waiting"], "factory");

  const pulls = (await read("/pulls?state=open&base=main&per_page=100&sort=created&direction=asc"))
    .filter((p) => /^issue-\d+$/.test(p.head.ref) && p.head.repo?.full_name === REPO);
  const { counts } = await symphony();
  for (const pr of stopped ? [] : pulls) {
    // A worker still fixing its branch is not ready to merge.
    const issue = open.find((i) => i.number === Number(pr.head.ref.slice(6)));
    if (issue && !labels(issue).includes("factory-review")) continue;
    if (await handle(pr)) break;
  }

  const unfinished = open.filter((i) => state.seen.includes(i.number));
  const done = !active.length && !waiting.length && !unfinished.length && !pulls.length && state.merged.length > 0;
  if (done && !state.finished) await removeContext();
  state.finished = done;

  // Human input = answers, plus every human-written issue after the first.
  const comments = await read(`/issues/comments?since=${state.startedAt}&per_page=100`);
  const mineNumbers = (c) => state.seen.includes(Number(c.issue_url.split("/").pop()));
  const prompts = issues.filter((i) => state.seen.includes(i.number) && !i.body?.includes(MARK)).length;
  state.interventions = comments.filter((c) => !c.body.includes(MARK) && mineNumbers(c)).length + Math.max(0, prompts - 1) + (state.stops || 0) + (state.carried || 0);

  state.progress = { done: state.seen.length - unfinished.length, total: state.seen.length };
  // Issues that asked a question, shown on the web page.
  state.paused = [];
  for (const issue of unfinished.filter((i) => !labels(i).some((l) => l.startsWith("factory")))) {
    const thread = await read(`/issues/${issue.number}/comments?per_page=100`);
    state.paused.push({ number: issue.number, title: issue.title, question: (thread.at(-1)?.body || "").replace(MARK, "").trim() });
  }
  const paused = unfinished.length && !active.length && !waiting.length && !pulls.length;
  state.status = done ? "done"
    : paused || !state.seen.length ? "waiting_on_human"
    : counts.retrying && !counts.running && !pulls.length ? "blocked"
    : "working";
  if (stopped && !done) {
    // The stage stays where it was.
    state.status = "waiting_on_human";
    state.paused = [];
    state.now = "Stopped. Press Resume to continue";
    return;
  }
  // The furthest phase any active issue has reached; once something is merged the project is at least building.
  state.stage = done || pulls.length ? "merge + ship"
    : PHASES[Math.max(state.merged.length ? 2 : 0, ...active.map((i) => phaseOf(i.number)))];
  if (done)state.now = `Shipped ${state.merged.length} pull requests`;
  else if (paused) state.now = `Waiting for an answer on issue #${unfinished[0].number}`;
  else if (!state.seen.length) state.now = "Waiting for an issue";
  else if (!pulls.length) state.now = `Building: ${active.map((i) => i.title).join(", ")}`.slice(0, 200);
}

async function main() {
  for (;;) {
    try {
      await cycle();
    } catch (error) {
      log(error.message);
      state.status = "blocked";
      state.now = `Manager error: ${error.message}`.slice(0, 200);
    }
    try { save(); } catch (error) { log(error.message); }
    await new Promise((r) => setTimeout(r, Number(process.env.FACTORY_MANAGER_TICK_MS || 15_000)));
  }
}

main();
