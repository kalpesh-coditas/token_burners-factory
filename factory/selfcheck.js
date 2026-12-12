#!/usr/bin/env node
// Runs the agent, manager, reporter and web page against local stand-ins. No network, keys or GitHub.
// Run inside the factory image: docker run --rm --entrypoint node factory /opt/factory/selfcheck.js
const assert = require("node:assert");
const { spawn, execSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "selfcheck-"));
const DATA = path.join(root, "data");
const HOME = path.join(root, "home");
const REPO = "me/app";
fs.mkdirSync(path.join(DATA, "log"), { recursive: true });
fs.mkdirSync(HOME);
const sh = (command, cwd = root) => execSync(command, { cwd, env: { ...process.env, HOME }, stdio: "pipe" }).toString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, test, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await test()) return;
  throw new Error(`timed out waiting for ${what}`);
};
const serve = (handler) => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => handler(req, res, raw ? JSON.parse(raw) : null));
  }).listen(0, () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const send = (res, code, value) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };

// ---- a model that follows a script ----
let script = [];
const modelRequests = [];
const model = (req, res, body) => {
  modelRequests.push(body);
  const step = script.shift() || { text: "done" };
  if (step.http) return send(res, step.http, { error: "no" });
  const delta = step.tool
    ? { tool_calls: [{ index: 0, id: `c${modelRequests.length}`, function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
    : { content: step.text };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: step.tool ? "tool_calls" : "stop" }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`);
  res.end("data: [DONE]\n\n");
};

const children = [];
const start = (file, env) => {
  const child = spawn("node", [path.join(__dirname, file)], {
    env: { PATH: process.env.PATH, HOME, FACTORY_DATA: DATA, TARGET_REPO: REPO, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  return child;
};

async function checkAgent(modelUrl) {
  const work = path.join(root, "GH-7");
  fs.mkdirSync(work);
  const agent = start("agent.js", { FACTORY_MODEL_URL: modelUrl, FACTORY_THERIX_KEY: "secret-model-key", NVIDIA_API_KEY: "secret-nvidia-key", GITHUB_TOKEN: "secret-github-token" });
  const messages = [];
  const say = (m) => agent.stdin.write(`${JSON.stringify(m)}\n`);
  readline.createInterface({ input: agent.stdout }).on("line", (line) => {
    const m = JSON.parse(line);
    messages.push(m);
    if (m.method === "item/tool/call") say({ id: m.id, result: { success: true, output: "created" } });
  });
  const turns = () => messages.filter((m) => m.method === "turn/completed");

  say({ id: 1, method: "initialize", params: {} });
  say({ id: 2, method: "thread/start", params: { cwd: work, dynamicTools: [{ name: "github_api", description: "x", inputSchema: { properties: {}, required: [] } }] } });
  script = [
    { tool: "write_file", args: { path: "a/b/c.txt", content: "hello" } },
    { tool: "run_command", args: { command: "cat a/b/c.txt; echo; env | grep -c secret-; echo $DATABASE_URL $API_PORT; sleep 60 & echo ' Tests  1 failed | 4 passed (5)'" } },
    { tool: "github_api", args: { method: "POST", path: "/repos/me/app/issues/7/comments", body: { body: "Question?" } } },
    { text: "finished" },
  ];
  say({ id: 3, method: "turn/start", params: { input: [{ type: "text", text: "go" }] } });
  await until("the turn", () => turns().length === 1);
  assert.equal(turns()[0].params.turn.status, "completed");
  assert.equal(fs.readFileSync(path.join(work, "a/b/c.txt"), "utf8"), "hello");
  const output = modelRequests.at(-1).messages.findLast((m) => m.role === "tool" && m.content.startsWith("exit")).content;
  assert.match(output, /hello\n0\npostgres:\/\/app:app@db:5432\/issue_7 3007/, "secrets hidden, own database and port");
  const call = messages.find((m) => m.method === "item/tool/call");
  assert.match(call.params.arguments.body.body, /<!-- factory -->/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(DATA, "log/tests.json"))), { passed: 4, failed: 1 });
  assert.ok(messages.some((m) => m.method === "thread/tokenUsage/updated"));

  script = [{ http: 400 }, { text: "from the fallback" }];
  say({ id: 3, method: "turn/start", params: { input: [{ type: "text", text: "again" }] } });
  await until("the fallback turn", () => turns().length === 2);
  assert.equal(turns()[1].params.turn.status, "completed");
  assert.match(modelRequests.at(-1).model, /nemotron/);
  assert.equal(modelRequests.at(-1).chat_template_kwargs.enable_thinking, true);

  script = [{ http: 400 }, { http: 400 }];
  say({ id: 3, method: "turn/start", params: { input: [{ type: "text", text: "once more" }] } });
  await until("the failed turn", () => turns().length === 3);
  assert.equal(turns()[2].params.turn.status, "failed");
  agent.stdin.end();
  console.log("ok agent: tools, hidden secrets, per-issue database, tests, usage, fallback model, failed turn");
}

// Five agents at once on the capped fallback model: never more than two requests in flight.
async function checkModelCap() {
  let inFlight = 0, most = 0, served = 0;
  const slow = await serve(async (req, res) => {
    most = Math.max(most, ++inFlight);
    await sleep(700);
    inFlight--;
    served++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  const run = `require(${JSON.stringify(path.join(__dirname, "agent.js"))}).runAgent({ messages: [], cwd: ${JSON.stringify(root)} }).then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); })`;
  const env = { PATH: process.env.PATH, FACTORY_DATA: DATA, FACTORY_MODEL_URL: slow.url, NVIDIA_API_KEY: "n" };
  const codes = await Promise.all([1, 2, 3, 4, 5].map(() => new Promise((done) => spawn("node", ["-e", run], { env, stdio: "inherit" }).on("exit", done))));
  assert.deepEqual(codes, [0, 0, 0, 0, 0]);
  assert.equal(served, 5);
  assert.equal(most, 2, "no more than two requests to super120 at once");
  assert.deepEqual(fs.readdirSync(path.join(DATA, "locks")), [], "slots released");
  console.log("ok model cap: five agents, at most two super120 requests at once");
  slow.server.close();
}

async function checkManagerAndUi(modelUrl) {
  // A real local repository with two branches that conflict.
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  sh(`git config --global user.name t && git config --global user.email t@t && git config --global init.defaultBranch main`);
  sh(`git config --global url."${bare}".insteadOf https://github.com/${REPO}.git`);
  sh(`git init -q --bare ${bare} && git clone -q ${bare} ${seed}`);
  sh("echo base > app.txt && git add -A && git commit -qm base && git push -q origin HEAD:main", seed);
  sh("git checkout -qb issue-2 && echo two > app.txt && mkdir .factory-context && echo two > .factory-context/issue-2.md && git add -A && git commit -qm two && git push -q origin issue-2", seed);
  sh("git checkout -q main && echo one > app.txt && mkdir -p .factory-context && echo one > .factory-context/issue-1.md && git add -A && git commit -qm one && git push -q origin main", seed);

  const issues = [
    { number: 2, title: "Feature two", state: "open", body: "please", labels: [{ name: "factory-review" }] },
    { number: 3, title: "Feature three", state: "open", body: "x <!-- factory -->", labels: [{ name: "factory-waiting" }] },
  ];
  let pull = { number: 9, title: "Two", head: { ref: "issue-2", sha: "abc", repo: { full_name: REPO } } };
  const posted = [];
  const merged = () => sh("git merge-base --is-ancestor main issue-2 && echo yes || echo no", bare).trim() === "yes";
  const github = await serve((req, res, body) => {
    const url = req.url.replace(`/repos/${REPO}`, "");
    const issue = issues.find((i) => url.startsWith(`/issues/${i.number}`));
    if (req.method === "GET" && url.startsWith("/issues/comments")) return send(res, 200, []);
    if (req.method === "GET" && url.includes("/comments")) return send(res, 200, []);
    if (req.method === "GET" && url.startsWith("/issues")) return send(res, 200, issues);
    if (req.method === "GET" && url.startsWith("/pulls?")) return send(res, 200, pull ? [pull] : []);
    if (req.method === "GET" && url === "/pulls/9") return send(res, 200, { ...pull, mergeable: merged() });
    if (req.method === "GET" && url.startsWith("/actions/runs")) return send(res, 200, { workflow_runs: [{ status: "completed", conclusion: "success" }] });
    if (req.method === "GET" && url.startsWith("/compare")) return send(res, 200, { behind_by: merged() ? 0 : 1 });
    if (req.method === "PUT" && url === "/pulls/9/merge") {
      sh("git fetch -q origin && git checkout -q main && git reset -q --hard origin/main && git merge -q --squash origin/issue-2 && git commit -qm squash && git push -q origin main", seed);
      pull = null;
      return send(res, 200, {});
    }
    posted.push({ method: req.method, url, body });
    if (req.method === "POST" && url === "/issues") return send(res, 201, { number: 4 });
    if (issue && req.method === "POST" && url.endsWith("/labels")) issue.labels.push(...body.labels.map((name) => ({ name })));
    if (issue && req.method === "DELETE") issue.labels = issue.labels.filter((l) => !url.endsWith(`/labels/${l.name}`));
    if (issue && req.method === "PATCH") issue.state = body.state;
    return send(res, 200, {});
  });
  const state = () => { try { return JSON.parse(fs.readFileSync(path.join(DATA, "log/manager.json"))); } catch { return {}; } };
  const env = { FACTORY_GITHUB_API: github.url, FACTORY_MODEL_URL: modelUrl, FACTORY_THERIX_KEY: "k", GITHUB_TOKEN: "t", FACTORY_MANAGER_TICK_MS: "500" };

  script = [
    { tool: "run_command", args: { command: "cat .factory-context/*.md; printf 'one and two\\n' > app.txt; git add -A && git commit -q --no-edit" } },
    { text: "resolved" },
  ];
  const manager = start("manager.js", env);
  await until("the merge", () => state().merged?.includes(2), 60_000);
  assert.equal(sh("git show main:app.txt", bare), "one and two\n", "both changes survive the conflict");
  assert.equal(issues[0].state, "closed");
  await until("the waiting issue to start", () => issues[1].labels.some((l) => l.name === "factory"));
  console.log("ok manager: resolves a conflict using context files, merges, releases waiting issues");

  issues[1].state = "closed";
  await until("the end of the run", () => state().status === "done", 60_000);
  assert.equal(sh("git ls-tree --name-only main", bare).includes(".factory-context"), false);
  console.log("ok manager: removes context files and reports done");
  manager.kill();

  const port = 18080;
  start("ui.js", { ...env, FACTORY_UI_PORT: String(port) });
  const base = `http://127.0.0.1:${port}`;
  await until("the web page", () => fetch(base).then((r) => r.ok, () => false));
  const json = { "content-type": "application/json" };
  const post = (headers) => fetch(`${base}/api/prompt`, { method: "POST", headers, body: JSON.stringify({ text: "Build a thing\nwith detail" }) });
  assert.equal((await post(json)).status, 201);
  assert.deepEqual(posted.at(-1).body, { title: "Build a thing", body: "Build a thing\nwith detail", labels: ["factory"] });
  assert.equal((await post({ ...json, origin: "http://evil.example" })).status, 403);
  assert.equal((await post({ "content-type": "text/plain" })).status, 403);
  const rebound = await new Promise((r) => http.get({ port, path: "/api/log", headers: { host: "evil.example" } }, (res) => r(res.statusCode)));
  assert.equal(rebound, 403);
  const page = await (await fetch(`${base}/api/state`)).json();
  assert.deepEqual(page.models.map((m) => [m.name, m.role, m.ready]), [["coder", "default", true], ["super120", "fallback, max 2 at once", false]]);
  assert.ok(page.models[0].llm_calls > 0 && page.models[1].llm_calls > 0, "usage per model");
  const logged = await (await fetch(`${base}/api/log?offset=0`)).json();
  assert.match(logged.text, /\[manager\] merged pull request 9/);
  assert.match(logged.text, /\[ui\] new prompt -> issue #4/);
  console.log("ok web page: prompt creates an issue, cross-site requests refused, log served");
  github.server.close();
}

async function checkReporter() {
  const events = [];
  let mode = "ok";
  const floor = await serve((req, res, body) => {
    events.push({ ...body, auth: req.headers.authorization });
    if (mode === "hang") return;
    send(res, mode === "ok" ? 202 : 500, {});
  });
  const write = (status) => fs.writeFileSync(path.join(DATA, "log/manager.json"), JSON.stringify({ status, stage: status === "done" ? "ship" : "build", now: "x".repeat(300), progress: { done: 1, total: 2 } }));
  fs.rmSync(path.join(DATA, "log/reporter.json"), { force: true });
  write("working");
  const reporter = start("reporter.js", { FACTORY_FLOOR_URL: floor.url, FACTORY_FLOOR_TOKEN: "ft_secret123", FACTORY_REPORT_TICK_MS: "200", FACTORY_REPORT_BEAT_MS: "1000" });
  await until("heartbeats", () => events.filter((e) => e.type === "heartbeat").length >= 2);
  assert.deepEqual(events[0].stages, ["plan", "build", "merge", "ship"]);
  assert.equal(events[0].type, "pipeline");
  const beat = events[1];
  assert.equal(beat.auth, "Bearer ft_secret123");
  assert.equal(beat.status, "working");
  assert.equal(beat.now.length, 200);
  assert.ok(beat.usage.llm_calls > 0 && beat.usage.by_model[0].model === "qwen3-coder-next" && beat.usage.by_model[0].cost_usd === 0);
  assert.ok(!("cost_usd" in beat.usage.by_model[1]), "unpriced model");

  mode = "fail";
  let seen = events.length;
  await until("beats despite errors", () => events.length > seen + 1);
  mode = "hang";
  seen = events.length;
  await until("beats despite a hanging server", () => events.length > seen + 1, 20_000);
  floor.server.closeAllConnections();
  mode = "ok";
  write("done");
  await until("done", () => events.some((e) => e.type === "done"), 20_000);
  await sleep(2500);
  assert.equal(events.filter((e) => e.type === "done").length, 1, "done is sent once");
  assert.equal(reporter.exitCode, null, "the reporter survived");
  assert.doesNotMatch(fs.readFileSync(path.join(DATA, "log/session.log"), "utf8"), /ft_secret123/);
  console.log("ok heartbeat: stages, beats, survives errors and hangs, one done, token never logged");
  floor.server.close();
}

(async () => {
  const { server, url } = await serve(model);
  await checkAgent(url);
  await checkModelCap();
  await checkManagerAndUi(url);
  await checkReporter();
  server.close();
  console.log("ALL CHECKS PASSED");
})()
  .catch((error) => {
    console.error(error);
    try { console.error(fs.readFileSync(path.join(DATA, "log/session.log"), "utf8").slice(-3000)); } catch {}
    process.exitCode = 1;
  })
  .finally(() => {
    children.forEach((c) => c.kill("SIGKILL"));
    setTimeout(() => process.exit(), 500);
  });
