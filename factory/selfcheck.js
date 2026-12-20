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
  const agent = start("agent.js", { FACTORY_MODEL_FALLBACK_MS: "3000", FACTORY_MODEL_URL: modelUrl, FACTORY_THERIX_KEY: "secret-model-key", NVIDIA_API_KEY: "secret-nvidia-key", GITHUB_TOKEN: "secret-github-token" });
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
    { tool: "run_command", args: { command: "true # pnpm test" } },
    { tool: "run_command", args: { command: "cat a/b/c.txt;echo; env | grep -c secret-; echo $DATABASE_URL $API_PORT; sleep 60 & echo ' Tests  1 failed | 4 passed (5)'" } },
    { tool: "github_api", args: { method: "POST", path: "/repos/me/app/issues/7/comments", body: { body: "Question?" } } },
    { tool: "github_api", args: { method: "POST", path: "/repos/me/app/pulls", body: '{"title":"t"}' } },
    { tool: "github_api", args: { method: "POST", path: "/repos/me/app/pulls" } },
    { text: "finished" },
  ];
  say({ id: 3, method: "turn/start", params: { input: [{ type: "text", text: "go" }] } });
  await until("the turn", () => turns().length === 1);
  assert.equal(turns()[0].params.turn.status, "completed");
  assert.equal(fs.readFileSync(path.join(work, "a/b/c.txt"), "utf8"), "hello");
  const output = modelRequests.at(-1).messages.findLast((m) => m.role === "tool" && m.content.startsWith("exit")).content;
  assert.match(output, /hello\n0\npostgres:\/\/app:app@db:5432\/issue_7 3007/, "secrets hidden, own database and port");
  assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "log/phase/GH-7.json"))), "qa", "phase follows the agent");
  const call = messages.find((m) => m.method === "item/tool/call");
  assert.match(call.params.arguments.body.body, /<!-- factory -->/);
  const sent = messages.filter((m) => m.method === "item/tool/call");
  assert.deepEqual(sent.slice(1).map((m) => m.params.arguments.body), [{ title: "t" }], "a text body becomes an object; no body sends nothing");
  assert.match(modelRequests.at(-1).messages.findLast((m) => m.role === "tool").content, /`body` is missing/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(DATA, "log/tests.json"))), { passed: 4, failed: 1 });
  assert.ok(messages.some((m) => m.method === "thread/tokenUsage/updated"));

  script = [{ http: 503 }, { http: 503 }, { text: "from the fallback" }];
  say({ id: 3, method: "turn/start", params: { input: [{ type: "text", text: "again" }] } });
  await until("the fallback turn", () => turns().length === 2);
  assert.equal(turns()[1].params.turn.status, "completed");
  assert.deepEqual(modelRequests.slice(-3).map((r) => r.model.split("/")[0]), ["moonshotai", "moonshotai", "nvidia"], "kimi until it has failed long enough, then super120");
  assert.equal(modelRequests.at(-1).chat_template_kwargs.enable_thinking, true);

  script = [{ http: 400 }, { http: 400 }];
  say({ id: 3, method: "turn/start", params: { input: [{ type: "text", text: "once more" }] } });
  await until("the failed turn", () => turns().length === 3);
  assert.equal(turns()[2].params.turn.status, "failed");
  agent.stdin.end();
  console.log("ok agent: tools, hidden secrets, per-issue database, tests, usage, fallback model, failed turn");
}

// Five agents at once on a capped model: never more than three requests in flight.
async function checkModelCap() {
  let inFlight = 0, most = 0, served = 0, marked = 0;
  const slow = await serve(async (req, res) => {
    most = Math.max(most, ++inFlight);
    await sleep(700);
    marked = Math.max(marked, fs.readdirSync(path.join(DATA, "live")).length);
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
  assert.equal(most, 3, "no more than three requests to kimi at once");
  assert.deepEqual(fs.readdirSync(path.join(DATA, "locks")), [], "slots released");
  assert.deepEqual([marked, fs.readdirSync(path.join(DATA, "live"))], [3, []], "live marks follow requests");
  console.log("ok model cap: five agents, at most three kimi requests at once");
  slow.server.close();

  let asked = 0;
  const hang = await serve((req, res) => {
    if (++asked === 1) return; // never answers
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  const code = await new Promise((done) => spawn("node", ["-e", run], { env: { ...env, FACTORY_MODEL_URL: hang.url, FACTORY_MODEL_SILENT_MS: "500" }, stdio: "inherit" }).on("exit", done));
  assert.deepEqual([code, asked], [0, 2], "a silent model is dropped and asked again");
  console.log("ok hung model: dropped after silence and retried");
  hang.server.closeAllConnections();
  hang.server.close();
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
    if (url === "/repos/other/app") return send(res, 200, { default_branch: "main", permissions: { push: true } });
    if (url === "/repos/other/old") return send(res, 200, { default_branch: "master" });
    posted.push({ method: req.method, url, body });
    if (url === "/repos/other/app/issues") return send(res, 201, { number: 1 });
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
  const factory = spawn("sleep", ["300"]); // stands in for the orchestrator
  children.push(factory);
  start("ui.js", { ...env, FACTORY_UI_PORT: String(port), FACTORY_MAIN_PID: String(factory.pid) });
  const base = `http://127.0.0.1:${port}`;
  await until("the web page", () => fetch(base).then((r) => r.ok, () => false));
  assert.match(await (await fetch(`${base}/app.js`)).text(), /Project phases/, "React bundle served");
  const json = { "content-type": "application/json" };
  const post = (headers) => fetch(`${base}/api/prompt`, { method: "POST", headers, body: JSON.stringify({ text: "Build a thing\nwith detail" }) });
  assert.equal((await post(json)).status, 201);
  assert.deepEqual(posted.at(-1).body, { title: "Build a thing", body: "Build a thing\nwith detail", labels: ["factory"] });
  assert.equal((await post({ ...json, origin: "http://evil.example" })).status, 403);
  assert.equal((await post({ "content-type": "text/plain" })).status, 403);
  const rebound = await new Promise((r) => http.get({ port, path: "/api/log", headers: { host: "evil.example" } }, (res) => r(res.statusCode)));
  assert.equal(rebound, 403);
  const page = await (await fetch(`${base}/api/state`)).json();
  assert.deepEqual(page.models.map((m) => [m.name, m.role, m.ready]), [["kimi", "default, max 3 at once", false], ["super120", "fallback, max 3 at once", false], ...["deepseek", "glm", "muse", "qwen35b"].map((n) => [n, "fallback, max 3 at once", false]), ["coder", "fallback, max 3 at once", true]]);
  assert.ok(page.models[0].llm_calls > 0 && page.models[1].llm_calls > 0, "usage per model");
  const logged = await (await fetch(`${base}/api/log?offset=0`)).json();
  assert.match(logged.text, /\[manager\] merged pull request 9/);
  assert.match(logged.text, /\[ui\] new prompt -> issue #4/);
  console.log("ok web page: prompt creates an issue, cross-site requests refused, log served");

  const use = (repo) => fetch(`${base}/api/prompt`, { method: "POST", headers: json, body: JSON.stringify({ text: "Make an app", repo }) });
  for (const bad of ["not a repo", "other/app; rm -rf /", "other/old"]) assert.equal((await use(bad)).status, 400, bad);
  assert.equal(fs.existsSync(path.join(DATA, "log/repo")), false);
  assert.equal((await use("https://github.com/other/app.git")).status, 201);
  assert.equal(posted.at(-1).url, "/repos/other/app/issues", "the request is filed in the new repo");
  assert.equal(fs.readFileSync(path.join(DATA, "log/repo"), "utf8"), "other/app");
  await until("the restart signal", () => factory.signalCode === "SIGTERM");
  console.log("ok repo: link checked, request filed there, factory restarted");

  const runs = await (await fetch(`${base}/api/runs`)).json();
  assert.deepEqual(runs.map((r) => [r.file, r.current, r.merged, r.prompts]), [["session.log", true, 1, ["#4: Build a thing", "#1: Make an app"]]]);
  const outside = await (await fetch(`${base}/api/log?file=../log/manager.json&offset=0`)).json();
  assert.equal(outside.text.includes("startedAt"), false, "only session logs can be read");

  issues[1].state = "open";
  issues[1].labels = [{ name: "factory" }];
  const again = start("manager.js", env);
  const has = (name) => issues[1].labels.some((l) => l.name === name);
  const press = (action) => fetch(`${base}/api/${action}`, { method: "POST", headers: json, body: "{}" });
  assert.equal((await press("stop")).status, 200);
  await until("stop", () => has("factory-stopped") && !has("factory") && state().now?.startsWith("Stopped"));
  assert.equal((await press("resume")).status, 200);
  await until("resume", () => has("factory") && !has("factory-stopped") && state().stopped === false);
  console.log("ok stop and resume, previous runs listed");

  assert.equal((await fetch(`${base}/api/new-run`, { method: "POST", headers: json, body: JSON.stringify({ text: "Start over" }) })).status, 202);
  await until("the new run", () => state().seen?.join() === "4");
  assert.equal(issues[1].state, "closed", "previous work discarded");
  assert.equal(has("factory"), false);
  assert.deepEqual(posted.findLast((p) => p.method === "POST" && p.url === "/issues").body, { title: "Start over", body: "Start over", labels: ["factory"] });
  assert.ok(state().carried > 0 && state().merged.length === 0);
  const after = await (await fetch(`${base}/api/runs`)).json();
  assert.deepEqual(after.map((r) => [r.current, r.prompts]), [[true, ["#4: Start over"]], [false, ["#4: Build a thing", "#1: Make an app"]]]);
  console.log("ok new run: previous work closed, old log kept, interventions carried over");

  fs.mkdirSync(path.join(DATA, "workspaces", "GH-4"), { recursive: true });
  assert.equal((await press("reset")).status, 202);
  await until("the reset", () => state().seen?.length === 0 && !fs.existsSync(path.join(DATA, "log/new-run.json")), 60_000);
  assert.deepEqual([state().merged, state().carried], [[], 0]);
  for (const gone of ["log/usage", "log/transcripts", "log/tests.json", "workspaces/GH-4", "manager/main"]) {
    assert.equal(fs.existsSync(path.join(DATA, gone)), false, `${gone} removed`);
  }
  assert.deepEqual((await (await fetch(`${base}/api/runs`)).json()).map((r) => [r.current, r.prompts]), [[true, []]]);
  again.kill();
  console.log("ok reset: previous runs, counters and workspaces removed");
  github.server.close();
}

// The local issue tracker: issues in SQLite, everything else passed on to GitHub.
async function checkIssues() {
  const upstream = [];
  const github = await serve((req, res, body) => { upstream.push({ method: req.method, url: req.url, auth: req.headers.authorization, body }); send(res, 200, { from: "github" }); });
  const port = 18081;
  start("issues.js", { FACTORY_ISSUES_PORT: String(port), FACTORY_UPSTREAM_API: github.url });
  const base = `http://127.0.0.1:${port}/repos/${REPO}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body && JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  await until("the issue tracker", () => fetch(`${base}/issues/1`).then(() => true, () => false));

  assert.equal((await call("POST", "/issues", { body: "no title" }))[0], 422);
  const [code, one] = await call("POST", "/issues", { title: "One", body: "first", labels: ["factory"] });
  assert.deepEqual([code, one.number, one.state, one.labels], [201, 1, "open", [{ name: "factory" }]]);
  assert.equal((await call("POST", "/issues", { title: "Two" }))[1].number, 2);
  assert.equal((await call("POST", "/issues", { title: "Two" }))[1].number, 3);
  await call("PATCH", "/issues/3", { state: "closed" });
  assert.deepEqual((await call("GET", "/issues?state=open&sort=created&direction=asc"))[1].map((i) => i.number), [1, 2]);
  assert.deepEqual((await call("GET", "/issues?state=all&per_page=2&page=2&sort=created&direction=asc"))[1].map((i) => i.number), [3]);
  assert.deepEqual((await call("GET", "/issues/3"))[1].state_reason, "completed");

  const since = new Date().toISOString();
  assert.equal((await call("POST", "/issues/1/comments", { body: "Question? <!-- factory -->" }))[0], 201);
  await call("POST", "/issues/2/comments", { body: "Answer" });
  const comments = (await call("GET", `/issues/comments?since=${since}`))[1];
  assert.deepEqual(comments.map((c) => [c.issue_url.split("/").pop(), c.body]), [["1", "Question? <!-- factory -->"], ["2", "Answer"]]);
  assert.equal((await call("GET", "/issues/1/comments"))[1].length, 1);
  assert.equal((await call("GET", "/issues?state=open&sort=updated"))[1][0].number, 2, "a comment updates the issue");

  assert.deepEqual((await call("POST", "/issues/1/labels", { labels: ["factory-review", "factory"] }))[1], [{ name: "factory" }, { name: "factory-review" }]);
  assert.equal((await call("DELETE", "/issues/1/labels/factory"))[0], 200);
  assert.equal((await call("DELETE", "/issues/1/labels/factory"))[0], 404, "a missing label is 404, as on GitHub");
  assert.deepEqual((await call("GET", "/issues/1"))[1].labels, [{ name: "factory-review" }]);
  assert.equal((await call("GET", "/issues/99"))[0], 404);
  assert.equal((await call("GET", "/issues/1/events"))[0], 404, "issue paths never reach GitHub");
  assert.equal((await call("GET", "/issues?state=all"))[1].length, 3);
  assert.deepEqual((await (await fetch(`http://127.0.0.1:${port}/repos/other/app/issues`)).json()), [], "issues are per repo");

  const [proxied, answer] = await call("POST", "/pulls", { title: "t" });
  assert.deepEqual([proxied, answer], [200, { from: "github" }]);
  assert.deepEqual(upstream, [{ method: "POST", url: `/repos/${REPO}/pulls`, auth: "Bearer t", body: { title: "t" } }], "only non-issue paths go to GitHub, with the caller's token");
  console.log("ok issues: stored locally, GitHub-shaped, other paths passed on to GitHub");
  github.server.close();
}

async function checkReporter() {
  const events = [];
  let mode = "ok";
  const floor = await serve((req, res, body) => {
    events.push({ ...body, auth: req.headers.authorization, at: Date.now() });
    if (mode === "hang") return;
    if (mode === "stages" && body.type !== "pipeline") {
      mode = "ok";
      events.at(-1).rejected = true;
      return send(res, 400, { problems: ['stage "build" is not in your stages: ship'] });
    }
    send(res, mode === "ok" ? 202 : 500, {});
  });
  const write = (status) => fs.writeFileSync(path.join(DATA, "log/manager.json"), JSON.stringify({ status, stage: status === "done" ? "ship" : "build", now: "x".repeat(300), progress: { done: 1, total: 2 } }));
  fs.rmSync(path.join(DATA, "log/reporter.json"), { force: true });
  fs.mkdirSync(path.join(DATA, "log/usage"), { recursive: true }); // the reset check removed the earlier counts
  fs.writeFileSync(path.join(DATA, "log/usage/seed.json"), JSON.stringify({ models: Object.fromEntries(require("./models.json").map((m) => [m.id, { llm_calls: 1 }])) }));
  write("working");
  const reporter = start("reporter.js", { FACTORY_FLOOR_URL: floor.url, FACTORY_FLOOR_TOKEN: "ft_secret123", FACTORY_REPORT_TICK_MS: "200", FACTORY_REPORT_BEAT_MS: "1000" });
  await until("heartbeats", () => events.filter((e) => e.type === "heartbeat").length >= 2);
  assert.deepEqual(events[0].stages, ["analyze", "plan", "build", "qa", "merge + ship"]);
  assert.equal(events[0].type, "pipeline");
  const beat = events[1];
  assert.equal(beat.auth, "Bearer ft_secret123");
  assert.equal(beat.status, "working");
  assert.equal(beat.now.length, 200);
  assert.ok(beat.usage.llm_calls > 0 && beat.usage.by_model.at(-1).model === "qwen3-coder-next" && beat.usage.by_model.at(-1).cost_usd === 0);
  assert.ok(!("cost_usd" in beat.usage.by_model[0]), "unpriced model");

  mode = "stages";
  let seen = events.length;
  await until("our stages sent again, then the beat", () => events.some((e, i) => events[i - 2]?.rejected && e.type === "heartbeat"));
  const refused = events.findIndex((e) => e.rejected);
  assert.ok(events[refused + 1].type === "pipeline" && events[refused + 2].at - events[refused].at < 700, "retried at once, not on the next beat");
  mode = "fail";
  seen = events.length;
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
  await checkIssues();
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
