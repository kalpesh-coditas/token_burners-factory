#!/usr/bin/env node
// The factory's web page: send a prompt, answer questions, watch the session log.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { log, file: logFile } = require("./log.js");
const { usageByModel, liveCount, MODELS } = require("./agent.js");

const PORT = Number(process.env.FACTORY_UI_PORT || 8080);
const DATA = process.env.FACTORY_DATA || "/data";
const API = process.env.FACTORY_GITHUB_API || "https://api.github.com";
const REPO = process.env.TARGET_REPO;
const PAGE = fs.readFileSync(path.join(__dirname, "ui.html"));
const APP = fs.readFileSync(path.join(__dirname, "app.bundle.js"));

const json = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, "log", name), "utf8")); } catch { return fallback; }
};

async function github(url, body, repo = REPO) {
  const res = await fetch(`${API}/repos/${repo}${url}`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${data.message || "request failed"}`);
  return data;
}

function models() {
  const used = usageByModel();
  return MODELS.map((m, i) => ({
    ...used.find((u) => u.model === m.id),
    name: m.name,
    role: (i ? "fallback" : "default") + (m.maxConcurrent ? `, max ${m.maxConcurrent} at once` : ""),
    ready: Boolean(process.env[m.keyEnv]),
    live: liveCount(m.name),
    keyEnv: m.keyEnv,
  }));
}

const LOG_DIR = path.dirname(logFile);
const SESSION = /^session(-\d{8}-\d{6})?\.log$/; // the only file names the page may ask for
const STOPPED = path.join(DATA, "log", "stopped"); // manager.js acts on it
const REPO_LINK = /^(?:https:\/\/github\.com\/|git@github\.com:)?([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/;

// Why the factory cannot work in this repo, or nothing if it can.
async function refusal(repo) {
  const res = await fetch(`${API}/repos/${repo}`, {
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return "The GitHub token cannot see this repo. Give the token access to it on GitHub first.";
  if (!res.ok) return `GitHub ${res.status} while checking the repo`;
  const data = await res.json();
  if (data.permissions?.push === false) return "The GitHub token cannot push to this repo.";
  if (data.default_branch !== "main") return "The factory only works on repos whose default branch is main.";
}

// One run per session log, newest first.
// shortcut: reads every log on each call; keep an index file if there are ever hundreds of runs.
function runs() {
  return fs.readdirSync(LOG_DIR).filter((name) => SESSION.test(name)).map((name) => {
    const full = path.join(LOG_DIR, name);
    const text = fs.readFileSync(full, "utf8");
    const all = (pattern) => [...text.matchAll(pattern)].map((m) => m[1]);
    const [, y, mo, d, h, mi, s] = name.match(/(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/) || [];
    const updated = fs.statSync(full).mtime;
    const first = text.match(/^(\d{4}-\d\d-\d\dT[\d:.]+Z) /m)?.[1];
    return {
      file: name,
      started: first || (y ? `${y}-${mo}-${d}T${h}:${mi}:${s}Z` : updated.toISOString()),
      updated,
      current: name === path.basename(logFile),
      prompts: all(/^\S+ \[(?:ui|manager)\] new (?:prompt|run) -> issue (#\d+: .*?)(?: \(restarting on [^)]*\))?$/gm),
      issues: [...new Set(all(/^\S+ \[GH-(\d+)\] > /gm))],
      merged: all(/^\S+ \[manager\] merged pull request (\d+)/gm).length,
      failures: all(/^\S+ \[GH-\d+\] (turn failed)/gm).length,
    };
  }).sort((a, b) => b.started.localeCompare(a.started));
}

// Moves the log so far into its own entry under Runs. Every writer appends, so emptying the file is safe.
function archiveLog() {
  const now = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  try {
    fs.copyFileSync(logFile, path.join(LOG_DIR, `session-${now}.log`), fs.constants.COPYFILE_EXCL);
    fs.truncateSync(logFile);
  } catch {} // the new run then continues in the same log
}

function tail(offset, name) {
  try {
    const file = SESSION.test(name) ? path.join(LOG_DIR, name) : logFile;
    const { size } = fs.statSync(file);
    const from = offset > 0 && offset <= size ? offset : Math.max(0, size - 100_000);
    const buffer = Buffer.alloc(Math.min(size - from, 200_000));
    const fd = fs.openSync(file, "r");
    fs.readSync(fd, buffer, 0, buffer.length, from);
    fs.closeSync(fd);
    return { text: buffer.toString("utf8"), offset: from + buffer.length };
  } catch {
    return { text: "", offset: 0 };
  }
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new Error("too long");
  }
  return JSON.parse(raw);
}

http.createServer(async (req, res) => {
  const reply = (code, value, type = "application/json") => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(type === "application/json" ? JSON.stringify(value) : value);
  };
  // A prompt runs code, so only this page on this machine may send one.
  const host = (req.headers.host || "").replace(/:\d+$/, "");
  if (host !== "localhost" && host !== "127.0.0.1") return reply(403, { error: "open this page as localhost" });
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/") return reply(200, PAGE, "text/html; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/app.js") return reply(200, APP, "text/javascript; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/api/state") return reply(200, { repo: REPO, run: json("manager.json", {}), tests: json("tests.json", null), models: models(), logFile: path.basename(logFile), stopped: fs.existsSync(STOPPED), resetting: Boolean(json("new-run.json", null)?.reset) });
    if (req.method === "GET" && url.pathname === "/api/runs") return reply(200, runs());
    if (req.method === "GET" && url.pathname === "/api/log") return reply(200, tail(Number(url.searchParams.get("offset")), url.searchParams.get("file") || ""));
    if (req.method !== "POST") return reply(404, { error: "not found" });

    const origin = req.headers.origin;
    if (req.headers["content-type"] !== "application/json" || (origin && new URL(origin).host !== req.headers.host)) {
      return reply(403, { error: "cross-site request refused" });
    }
    const body = await readBody(req);
    if (url.pathname === "/api/stop" || url.pathname === "/api/resume") {
      const stopped = url.pathname === "/api/stop";
      if (stopped) fs.writeFileSync(STOPPED, "");
      else fs.rmSync(STOPPED, { force: true });
      log("ui", stopped ? "stop pressed" : "resume pressed");
      return reply(200, { stopped });
    }
    if (url.pathname === "/api/reset") {
      fs.writeFileSync(path.join(DATA, "log", "new-run.json"), JSON.stringify({ reset: true })); // manager.js acts on it
      fs.rmSync(STOPPED, { force: true });
      log("ui", "reset everything pressed");
      return reply(202, {});
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return reply(400, { error: "text is required" });

    if (url.pathname === "/api/new-run") {
      const title = text.split("\n")[0].slice(0, 80);
      archiveLog();
      fs.writeFileSync(path.join(DATA, "log", "new-run.json"), JSON.stringify({ title, body: text })); // manager.js acts on it
      fs.rmSync(STOPPED, { force: true });
      log("ui", `discarding the previous run for: ${title}`);
      return reply(202, {});
    }
    if (url.pathname === "/api/prompt") {
      const title = text.split("\n")[0].slice(0, 80);
      // Another repo in the form: file the request there, then restart the factory on it.
      const link = typeof body.repo === "string" ? body.repo.trim() : "";
      const repo = link ? link.match(REPO_LINK)?.[1] : REPO;
      if (!repo) return reply(400, { error: "Enter a GitHub repo link or owner/name." });
      const restarting = repo !== REPO;
      const refused = restarting && (await refusal(repo));
      if (refused) return reply(400, { error: refused });
      const issue = await github("/issues", { title, body: text, labels: ["factory"] }, repo);
      if (restarting) fs.writeFileSync(path.join(DATA, "log", "repo"), repo); // entrypoint.sh reads it on the next start
      log("ui", `new prompt -> issue #${issue.number}: ${title}${restarting ? ` (restarting on ${repo})` : ""}`);
      reply(201, { number: issue.number, restarting });
      // Docker's restart policy starts the container again.
      if (restarting && process.env.FACTORY_MAIN_PID) setTimeout(() => process.kill(Number(process.env.FACTORY_MAIN_PID), "SIGTERM"), 500);
      return;
    }
    if (url.pathname === "/api/answer" && Number.isInteger(body.number)) {
      await github(`/issues/${body.number}/comments`, { body: text });
      await github(`/issues/${body.number}/labels`, { labels: ["factory"] });
      log("ui", `answered issue #${body.number}: ${text.slice(0, 200)}`);
      return reply(201, { number: body.number });
    }
    return reply(404, { error: "not found" });
  } catch (error) {
    log("ui", `error: ${error.message}`);
    return reply(502, { error: error.message });
  }
}).listen(PORT, "0.0.0.0", () => log("ui", `listening on ${PORT}`));
