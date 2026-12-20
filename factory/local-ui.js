#!/usr/bin/env node
// Web page for the local factory: start jobs, watch them, get the pull request. Each job is one run of local.js.
// Run from the factory folder: npm install, then npm run local -> http://localhost:8090
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const PORT = Number(process.env.FACTORY_LOCAL_PORT || 8090);
const JOBS_DIR = path.join(__dirname, ".factory", "local", "jobs");
const PAGE = fs.readFileSync(path.join(__dirname, "ui.html"));
const REPO = /^[\w.-]+\/[\w.-]+$/;
const SCOPES = ["fe", "be", "both"];
const MODELS = ["sonnet", "opus"];

let APP;
try {
  APP = require("esbuild").buildSync({
    entryPoints: [path.join(__dirname, "local-app.jsx")], bundle: true, minify: true, jsx: "automatic", write: false,
    define: { "process.env.NODE_ENV": '"production"' },
  }).outputFiles[0].contents;
} catch (error) {
  console.error(error.code === "MODULE_NOT_FOUND" ? "Run `npm install` in the factory folder first." : error.message);
  process.exit(1);
}

// shortcut: the job list lives in memory, so restarting this server forgets it (each job's log stays in JOBS_DIR);
// keep a jobs.json if history across restarts is needed.
const jobs = [];
const view = ({ child, output, ...job }) => ({ ...job, size: output.length });

function start({ problem, repo, scope, model }) {
  const id = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15) + `-${jobs.length + 1}`;
  fs.mkdirSync(JOBS_DIR, { recursive: true });
  const problemFile = path.join(JOBS_DIR, `${id}.md`);
  fs.writeFileSync(problemFile, problem);
  const job = { id, title: problem.split("\n")[0].slice(0, 80), repo, scope, model, status: "running", started: new Date().toISOString(), pr: null, output: "" };
  const args = [path.join(__dirname, "local.js"), "--problem-file", problemFile, "--repo", repo, "--scope", scope, "--model", model];
  // Own process group off Windows, so Stop also ends Claude and the commands it started.
  job.child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
  const add = (data) => {
    const text = data.toString();
    job.output += text;
    fs.appendFileSync(path.join(JOBS_DIR, `${id}.log`), text);
    job.pr ||= text.match(/Pull request: (https:\/\/github\.com\/\S+)/)?.[1] || null;
  };
  job.child.stdout.on("data", add);
  job.child.stderr.on("data", add);
  job.child.on("error", (error) => add(`\nFailed: ${error.message}\n`));
  job.child.on("exit", (code) => {
    // local.js exits 1 with a pull request when CI still fails.
    job.status = job.stopping ? "stopped" : code === 0 ? "done" : job.pr ? "check CI" : "failed";
    delete job.child;
    delete job.stopping;
  });
  jobs.unshift(job);
  return job;
}

function stop(job) {
  if (!job.child) return;
  job.stopping = true;
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(job.child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-job.child.pid, "SIGTERM");
  } catch {} // already gone
}

function repos() {
  const list = JSON.parse(execFileSync("gh", ["api", "user/repos?per_page=100&sort=pushed"], { encoding: "utf8", maxBuffer: 50e6 }));
  return list.map((r) => ({ name: r.full_name, description: r.description || "", private: r.private }));
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new Error("too long");
  }
  return JSON.parse(raw || "{}");
}

http.createServer(async (req, res) => {
  const reply = (code, value, type = "application/json") => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(type === "application/json" ? JSON.stringify(value) : value);
  };
  // A job runs code on this machine, so only this page on this machine may start one.
  const host = (req.headers.host || "").replace(/:\d+$/, "");
  if (host !== "localhost" && host !== "127.0.0.1") return reply(403, { error: "open this page as localhost" });
  const url = new URL(req.url, "http://localhost");
  const jobPath = url.pathname.match(/^\/api\/jobs\/([\w-]+)\/(log|stop)$/);
  const job = jobPath && jobs.find((j) => j.id === jobPath[1]);
  try {
    if (req.method === "GET") {
      if (url.pathname === "/") return reply(200, PAGE, "text/html; charset=utf-8");
      if (url.pathname === "/app.js") return reply(200, APP, "text/javascript; charset=utf-8");
      if (url.pathname === "/api/repos") return reply(200, repos());
      if (url.pathname === "/api/jobs") return reply(200, jobs.map(view));
      if (job && jobPath[2] === "log") {
        const offset = Math.min(Math.max(Number(url.searchParams.get("offset")) || 0, 0), job.output.length);
        return reply(200, { text: job.output.slice(offset), offset: job.output.length });
      }
      return reply(404, { error: "not found" });
    }
    if (req.method !== "POST") return reply(404, { error: "not found" });
    const origin = req.headers.origin;
    if (req.headers["content-type"] !== "application/json" || (origin && new URL(origin).host !== req.headers.host)) {
      return reply(403, { error: "cross-site request refused" });
    }
    const body = await readBody(req);
    if (url.pathname === "/api/jobs") {
      const problem = typeof body.problem === "string" ? body.problem.trim() : "";
      const repo = typeof body.repo === "string" ? body.repo.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$|\/$/g, "") : "";
      if (!problem) return reply(400, { error: "Describe the problem." });
      if (problem.length > 20_000) return reply(400, { error: "The problem statement is too long (20,000 characters at most)." });
      if (!REPO.test(repo)) return reply(400, { error: "Pick a repository, or type it as owner/name." });
      if (!SCOPES.includes(body.scope)) return reply(400, { error: "Choose FE, BE or both." });
      if (!MODELS.includes(body.model)) return reply(400, { error: "Choose a model." });
      if (jobs.some((j) => j.child && j.repo === repo)) return reply(409, { error: `A job is already running on ${repo}. Wait for it or stop it.` });
      return reply(201, view(start({ problem, repo, scope: body.scope, model: body.model })));
    }
    if (job && jobPath[2] === "stop") {
      stop(job);
      return reply(202, {});
    }
    return reply(404, { error: "not found" });
  } catch (error) {
    return reply(502, { error: error.message.split("\n")[0] });
  }
}).listen(PORT, "127.0.0.1", () => console.log(`Local factory: http://localhost:${PORT}`));

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { jobs.forEach(stop); process.exit(); });
