#!/usr/bin/env node
// The local factory, without Docker: a problem statement, a repo and FE/BE in; a pull request out.
// Claude Code does the work (analyze, plan, build, QA, review) on a new branch; this script pushes it,
// waits for CI, sends Claude back up to 2 times if CI fails, and opens the pull request.
// Uses your own `gh` and `claude` logins. Run: node factory/local.js   (or see --help)
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { parseArgs } = require("node:util");

const HOME = path.join(__dirname, ".factory", "local");
const MODELS = { sonnet: ["sonnet", "high"], opus: ["opus", "medium"] };
const SCOPES = {
  fe: "Change only the frontend: UI, client code, styles and their tests. Do not change backend code.",
  be: "Change only the backend: API, server, database and their tests. Do not change frontend code.",
  both: "Change the frontend and the backend as the problem needs.",
};
const CI_FIXES = 2;
const REPO = /^[\w.-]+\/[\w.-]+$/;

// git and gh use your gh login, whatever other credential helper is set up.
const GH_LOGIN = ["-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential"];
const exec = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 50e6 }).trim();
const git = (args, cwd) => exec("git", [...GH_LOGIN, ...args], cwd);
const gh = (args) => exec("gh", args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "change";

// CI runs for one commit -> "waiting", "none", "green" or "failed".
function verdict(runs, waitedMs) {
  if (!runs.length) return waitedMs >= 120_000 ? "none" : "waiting";
  if (runs.some((r) => r.status !== "completed")) return "waiting";
  return runs.every((r) => ["success", "skipped", "neutral"].includes(r.conclusion)) ? "green" : "failed";
}

function prompt(problem, scope) {
  return `You are the software factory, working unattended on one problem in this repository. Nobody will answer
questions: when something is unclear, pick the sensible default and say so in your summary.

Problem:
${problem}

Scope: ${SCOPES[scope]}

Work through these phases and print "PHASE: <name>" as you start each one:
1. ANALYZE: read the problem, the README and the code involved. Write down the acceptance criteria.
2. PLAN: list the files you will change.
3. BUILD: make the smallest complete change. Keep the repository's stack, style, layout and tools.
4. QA: add or update tests that fail without the fix, at least one per acceptance criterion. Install dependencies and
   run the repository's own type check, lint, tests and build, as far as they exist. Fix until they pass.
5. REVIEW: read \`git diff\` against each acceptance criterion. Fix bugs, missing validation and leaked secrets.
6. COMMIT: commit everything on the current branch with a clear message. Do not push, do not open a pull request,
   do not switch branches.

End with a pull request description in Markdown: what changed and why, the acceptance criteria, how each was
tested, and any defaults you chose.`;
}

// One Claude Code turn in the workspace; progress is printed, the full stream is logged.
function claude({ text, cwd, model, session, logFile }) {
  const [name, effort] = MODELS[model];
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--model", name, "--effort", effort,
    "--permission-mode", "acceptEdits", "--allowedTools", "Bash",
    "--disallowedTools", "Bash(git push:*)", "Bash(gh:*)"];
  if (session) args.push("--resume", session);
  const env = { ...process.env };
  for (const secret of ["GITHUB_TOKEN", "GH_TOKEN"]) delete env[secret];
  return new Promise((resolve, reject) => {
    const child = spawn("claude", args, { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
    let result;
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      fs.appendFileSync(logFile, `${line}\n`);
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === "assistant") {
        for (const part of event.message?.content || []) {
          if (part.type === "text" && part.text.trim()) {
            // The first line, and every PHASE line (the web page follows them).
            const lines = part.text.trim().split("\n");
            for (const shown of new Set([lines[0], ...lines.filter((l) => /\bPHASE:/.test(l))])) console.log(`  ${shown.slice(0, 200)}`);
          }
          if (part.type === "tool_use") console.log(`    > ${part.name} ${String(part.input?.command || part.input?.file_path || "").split("\n")[0].slice(0, 150)}`);
        }
      }
      if (event.type === "result") result = event;
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (!result) return reject(new Error(`claude exited with ${code} and no result; see ${logFile}`));
      if (result.is_error) return reject(new Error(`claude: ${result.result || result.subtype}`));
      resolve({ session: result.session_id, summary: result.result || "", cost: result.total_cost_usd || 0 });
    });
    child.stdin.end(text);
  });
}

async function waitForCi(repo, sha) {
  const started = Date.now();
  for (;;) {
    const runs = JSON.parse(gh(["run", "list", "--repo", repo, "--commit", sha, "--json", "databaseId,status,conclusion,name"]));
    const state = verdict(runs, Date.now() - started);
    if (state === "failed") {
      const logs = runs.filter((r) => !["success", "skipped", "neutral"].includes(r.conclusion))
        .map((r) => { try { return `--- ${r.name}\n${gh(["run", "view", String(r.databaseId), "--repo", repo, "--log-failed"]).slice(-6000)}`; } catch (e) { return `--- ${r.name}: ${e.message}`; } });
      return { state, log: logs.join("\n") };
    }
    if (state !== "waiting") return { state };
    if (Date.now() - started > 30 * 60_000) return { state: "timed out" };
    await sleep(15_000);
  }
}

async function ask(questions) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const lines = rl[Symbol.asyncIterator]();
  const line = async (q) => { process.stdout.write(q); const { value, done } = await lines.next(); if (done) throw new Error("no input"); return value.trim(); };
  try { return await questions(line); } finally { rl.close(); }
}

async function choose(line, title, items, show = (i) => i, typed = () => false) {
  console.log(`\n${title}`);
  items.forEach((item, i) => console.log(`  ${i + 1}. ${show(item)}`));
  for (;;) {
    const answer = await line("> ");
    const picked = items[Number(answer) - 1];
    if (picked) return picked;
    if (items.includes(answer) || typed(answer)) return answer;
    console.log(`  Enter a number from 1 to ${items.length}, or a name.`);
  }
}

async function main() {
  const { values: opt } = parseArgs({ options: {
    problem: { type: "string" }, "problem-file": { type: "string" }, repo: { type: "string" },
    scope: { type: "string" }, model: { type: "string" }, help: { type: "boolean" },
  } });
  if (opt.help) {
    return console.log("node factory/local.js [--problem TEXT | --problem-file FILE] [--repo owner/name] [--scope fe|be|both] [--model sonnet|opus]\nMissing values are asked for. sonnet = Sonnet, high effort (default); opus = Opus, medium effort.");
  }
  let problem = opt.problem || (opt["problem-file"] && fs.readFileSync(opt["problem-file"], "utf8")) || "";
  let { repo, scope, model } = opt;
  await ask(async (line) => {
    if (!problem.trim()) {
      console.log("Problem statement (end with an empty line):");
      const parts = [];
      for (;;) {
        const next = await line("");
        if (next) parts.push(next);
        else if (parts.length) break;
      }
      problem = parts.join("\n");
    }
    if (!repo) {
      const repos = JSON.parse(gh(["api", "user/repos?per_page=30&sort=pushed"])).map((r) => r.full_name);
      repo = await choose(line, "Repository (number, or type owner/name):", repos, undefined, (a) => REPO.test(a));
    }
    if (!scope) scope = await choose(line, "Change the frontend or the backend?", ["fe", "be", "both"], (s) => ({ fe: "FE (frontend)", be: "BE (backend)", both: "both" })[s]);
    if (!model) model = await choose(line, "Model:", ["sonnet", "opus"], (m) => ({ sonnet: "Sonnet, high effort (default)", opus: "Opus, medium effort" })[m]);
  });
  problem = problem.trim();
  if (!REPO.test(repo || "")) throw new Error(`not a repo: ${repo}`);
  if (!SCOPES[scope]) throw new Error("--scope must be fe, be or both");
  if (!MODELS[model]) throw new Error("--model must be sonnet or opus");

  // shortcut: one clone per repo, so two runs on the same repo at once would collide; use git worktrees if that is needed.
  const dir = path.join(HOME, "repos", repo.replace("/", "__"));
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const logFile = path.join(HOME, "logs", `${stamp}-${repo.replace("/", "__")}.jsonl`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  console.log(`\nRepo ${repo}, scope ${scope}, ${MODELS[model].join(" ")}. Log: ${logFile}`);

  if (!fs.existsSync(path.join(dir, ".git"))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(["clone", "-q", `https://github.com/${repo}.git`, dir]);
  }
  const base = JSON.parse(gh(["repo", "view", repo, "--json", "defaultBranchRef"])).defaultBranchRef.name;
  const branch = `factory/${slug(problem.split("\n")[0])}-${stamp}`;
  git(["fetch", "-q", "--prune", "origin"], dir);
  git(["reset", "-q", "--hard"], dir);
  git(["clean", "-qfd"], dir); // ignored files (node_modules) stay, so installs are fast
  git(["checkout", "-q", "-B", branch, `origin/${base}`], dir);

  // Claude is told to commit; anything it left uncommitted still goes into the pull request.
  const commitLeftovers = () => {
    if (!git(["status", "--porcelain"], dir)) return;
    git(["add", "-A"], dir);
    git(["commit", "-qm", `factory: ${problem.split("\n")[0].slice(0, 60)}`], dir);
  };
  console.log("\nClaude is working:");
  let turn = await claude({ text: prompt(problem, scope), cwd: dir, model, logFile });
  let cost = turn.cost;
  commitLeftovers();
  if (git(["rev-list", "--count", `origin/${base}..HEAD`], dir) === "0") {
    console.log(`\nNo change was made. Claude said:\n${turn.summary}`);
    process.exitCode = 1;
    return;
  }
  const summary = turn.summary;

  let ci;
  for (let fix = 0; ; fix++) {
    git(["push", "-q", "-u", "origin", branch], dir);
    const sha = git(["rev-parse", "HEAD"], dir);
    console.log(`\nPushed ${branch} (${sha.slice(0, 7)}); waiting for CI...`);
    ci = await waitForCi(repo, sha);
    console.log(`CI: ${ci.state}`);
    if (ci.state !== "failed" || fix >= CI_FIXES) break;
    console.log(`\nSending Claude back to fix CI (${fix + 1}/${CI_FIXES}):`);
    turn = await claude({ text: `CI failed on your commit. Find the cause, fix it, run the checks again and commit. Do not push.\n\n${ci.log}`, cwd: dir, model, session: turn.session, logFile });
    cost += turn.cost;
    commitLeftovers();
  }

  const note = { green: "CI passed.", none: "This repo ran no CI for the branch.", failed: `**CI still fails after ${CI_FIXES} fixes; needs a look.**`, "timed out": "CI did not finish within 30 minutes." }[ci.state];
  const body = `${summary}\n\n---\n${note}\nScope: ${scope.toUpperCase()}. Built by the local factory with Claude ${MODELS[model].join(", ")} effort.\n\n<details><summary>Problem statement</summary>\n\n${problem}\n</details>`;
  const bodyFile = path.join(HOME, "logs", `${stamp}-pr.md`);
  fs.writeFileSync(bodyFile, body);
  const url = gh(["pr", "create", "--repo", repo, "--base", base, "--head", branch, "--title", problem.split("\n")[0].slice(0, 80), "--body-file", bodyFile]);
  console.log(`\nPull request: ${url}\nCI: ${ci.state}. Claude cost: $${cost.toFixed(2)}`);
  if (ci.state !== "green" && ci.state !== "none") process.exitCode = 1;
}

module.exports = { slug, verdict };
if (require.main === module) main().catch((error) => { console.error(`\nFailed: ${error.message}`); process.exitCode = 1; });
