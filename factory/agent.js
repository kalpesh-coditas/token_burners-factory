#!/usr/bin/env node
// The coding agent: a tool loop on the models in models.json. No third-party agent CLI.
// Run as a program it speaks token_burners' JSON-lines protocol on stdio; manager.js imports runAgent().
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { log } = require("./log.js");

const MODELS = require("./models.json"); // the first is the default, the rest are fallbacks in order
const DATA = process.env.FACTORY_DATA || "/data";
// From the factory file. historyChars keeps a request inside the 131072-token context.
const LIMITS = { steps: 40, outputLines: 200, readLines: 400, commandMs: 600_000, silentMs: Number(process.env.FACTORY_MODEL_SILENT_MS || 120_000), fallbackMs: Number(process.env.FACTORY_MODEL_FALLBACK_MS || 120_000), historyChars: 300_000 };
const SECRETS = [...MODELS.map((m) => m.keyEnv), "FACTORY_GH_TOKEN", "GITHUB_TOKEN", "FACTORY_FLOOR_TOKEN"];
const RUN_ID = `${Date.now()}-${process.pid}`;
const usage = { models: {} }; // this process's running totals, per model
const COUNTS = ["llm_calls", "input_tokens", "output_tokens", "cache_read_tokens"];
const down = new Map(); // model id -> skip until

const SYSTEM = `You are a software engineer working alone in a Linux container. Act through tools.
Create and change files with write_file and edit_file, not shell heredocs. Run commands to verify your work.
Keep each written file small enough to send in one reply. Do not describe what you will do next: call the tool.
When the whole task is finished, reply with a short summary and no tool call.`;

const fn = (name, description, properties, required = Object.keys(properties)) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});
const string = { type: "string" };
const TOOLS = [
  fn("run_command", "Run a shell command in the workspace. Background processes are killed when it returns.", { command: string }),
  fn("read_file", `Read up to ${LIMITS.readLines} lines of a file.`, { path: string, start_line: { type: "integer" } }, ["path"]),
  fn("write_file", "Create or overwrite a file. Parent directories are created.", { path: string, content: string }),
  fn("edit_file", "Replace one exact occurrence of old_text in a file.", { path: string, old_text: string, new_text: string }),
];

function clip(text, max = LIMITS.outputLines) {
  const lines = text.split("\n");
  const kept = lines.length <= max ? lines : [...lines.slice(0, max / 4), `... ${lines.length - max} lines cut ...`, ...lines.slice(-(max * 3) / 4)];
  const out = kept.join("\n");
  return out.length <= 20_000 ? out : `${out.slice(0, 5_000)}\n... cut ...\n${out.slice(-15_000)}`;
}

// Latest test counts for the heartbeat, read from Vitest's summary lines.
function recordTests(output) {
  const summaries = [...output.replace(/\x1b\[[0-9;]*m/g, "").matchAll(/^\s*Tests\s+(.*\(\d+\))\s*$/gm)];
  if (!summaries.length) return;
  const sum = (word) => summaries.reduce((n, [, s]) => n + Number(s.match(new RegExp(`(\\d+) ${word}`))?.[1] || 0), 0);
  save("tests.json", { passed: sum("passed"), failed: sum("failed") });
}

function save(name, value) {
  try {
    const file = path.join(DATA, "log", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  } catch {} // bookkeeping must never stop the work
}

// An issue agent's phase (analyze until it says otherwise), judged from the tool it is about to use.
const QA = /\bci-wait\b|\b(vitest run|playwright test)\b|\b(pnpm|npm)( -r| --filter \S+)?( run)? (test|typecheck|type-check|e2e|build)\b/;
function notePhase(who, name, args) {
  if (!/^GH-\d+$/.test(who)) return;
  const writes = name === "write_file" || name === "edit_file";
  let phase;
  if (name === "run_command" && QA.test(args.command)) phase = "qa";
  else if (writes && !/(^|\/)(\.git|\.factory-context)\//.test(args.path)) phase = "build";
  // Notes and split issues are planning, but notes are also updated later: never step back to plan.
  else if (!fs.existsSync(path.join(DATA, "log", "phase", `${who}.json`)) &&
    ((writes && args.path.endsWith("factory-notes.md")) || (args.method === "POST" && /\/issues$/.test(args.path)))) phase = "plan";
  if (phase) save(`phase/${who}.json`, phase);
}

function commandEnv(cwd) {
  const env = { ...process.env };
  for (const name of SECRETS) delete env[name];
  const issue = Number(path.basename(cwd).match(/\d+$/)?.[0] || 0);
  // Parallel agents each get their own database and ports.
  env.DATABASE_URL = `postgres://app:app@db:5432/issue_${issue}`;
  env.API_PORT = String(3000 + issue);
  env.WEB_PORT = String(5200 + issue);
  return env;
}

const running = new Set();
const killGroup = (child) => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };

function runCommand(command, cwd, timeoutMs = LIMITS.commandMs) {
  return new Promise((resolve) => {
    let output = "";
    const child = spawn("bash", ["-c", command], { cwd, env: commandEnv(cwd), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    const add = (d) => { output = (output + d).slice(-200_000); };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeoutMs);
    const done = (status) => {
      clearTimeout(timer);
      running.delete(child);
      killGroup(child); // leftover dev servers would hold ports for the next command
      recordTests(output);
      resolve(`exit ${status}${timedOut ? " (timed out)" : ""}\n${clip(output)}`);
    };
    child.on("error", (e) => done(e.message));
    // "exit", not "close": a background process keeps the pipes open.
    child.on("exit", (code) => setTimeout(() => done(code), 200));
  });
}

async function localTool(name, args, cwd) {
  const file = args.path && path.resolve(cwd, args.path);
  if (name === "run_command") return runCommand(args.command, cwd);
  if (name === "read_file") {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const from = Math.max(1, args.start_line || 1);
    return `lines ${from}-${Math.min(lines.length, from + LIMITS.readLines - 1)} of ${lines.length}\n${lines.slice(from - 1, from - 1 + LIMITS.readLines).join("\n")}`;
  }
  if (name === "write_file") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, args.content);
    return `wrote ${args.path}`;
  }
  if (name === "edit_file") {
    const text = fs.readFileSync(file, "utf8");
    const count = text.split(args.old_text).length - 1;
    if (count !== 1) return `old_text occurs ${count} times; it must occur exactly once`;
    fs.writeFileSync(file, text.replace(args.old_text, () => args.new_text));
    return `edited ${args.path}`;
  }
  return `unknown tool ${name}`;
}

function trim(messages) {
  const size = () => JSON.stringify(messages).length;
  for (let i = 2; i < messages.length - 6 && size() > LIMITS.historyChars; i++) {
    const m = messages[i];
    if (m.role === "tool") m.content = "[old output removed]";
    for (const call of m.tool_calls || []) if (call.function.arguments.length > 500) call.function.arguments = "{}";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ownerAlive = (file) => {
  try { process.kill(Number(fs.readFileSync(file, "utf8")), 0); return true; } catch (error) { return error.code !== "ESRCH"; }
};

// At most model.maxConcurrent requests to a model at once, across all agent processes, using lock files.
async function slot(model, onWait) {
  if (!model.maxConcurrent) return () => {};
  const dir = path.join(DATA, "locks");
  fs.mkdirSync(dir, { recursive: true });
  for (let waited = 0; ; waited++) {
    for (let i = 0; i < model.maxConcurrent; i++) {
      const file = path.join(dir, `${model.name}.${i}`);
      try {
        fs.writeFileSync(file, String(process.pid), { flag: "wx" });
        let held = true;
        return () => { if (held) fs.rmSync(file, { force: true }); held = false; };
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (!ownerAlive(file)) fs.rmSync(file, { force: true }); // its agent was killed
      }
    }
    if (waited % 30 === 0) onWait(`waiting for a free ${model.name} slot`);
    await sleep(1000);
  }
}

// One file per request in flight, so the web page can show which model is live.
function markLive(model) {
  const file = path.join(DATA, "live", `${model.name}.${process.pid}`);
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, String(process.pid)); } catch {}
  return () => { try { fs.rmSync(file, { force: true }); } catch {} };
}
function liveCount(name) {
  const dir = path.join(DATA, "live");
  try { return fs.readdirSync(dir).filter((f) => f.startsWith(`${name}.`) && ownerAlive(path.join(dir, f))).length; } catch { return 0; }
}

// One streamed chat completion, retried through rate limits and outages.
async function completeWith(model, last, messages, tools, onWait) {
  let since = 0; // first request; waiting for a slot before it is not failing
  for (let attempt = 1; ; attempt++) {
    let release = () => {};
    let late; // no reply by the time the model has to be left
    // A hung request is one that stops sending, not one that is long.
    const hung = new AbortController();
    const silent = setTimeout(() => hung.abort(new Error(`model sent nothing for ${LIMITS.silentMs / 1000}s`)), LIMITS.silentMs);
    silent.unref();
    try {
      const free = await slot(model, onWait);
      const unmark = markLive(model);
      release = () => { unmark(); free(); };
      silent.refresh(); // waiting for a slot is not silence
      since ||= Date.now();
      if (!last) late = setTimeout(() => hung.abort(new Error(`no reply within ${LIMITS.fallbackMs / 1000}s`)), since + LIMITS.fallbackMs - Date.now());
      const res = await fetch(`${process.env.FACTORY_MODEL_URL || model.url}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env[model.keyEnv]}` },
        body: JSON.stringify({ model: model.id, messages, tools, max_tokens: model.maxTokens, stream: true, stream_options: { include_usage: true }, ...model.params }),
        signal: AbortSignal.any([hung.signal, AbortSignal.timeout(900_000)]),
      });
      if (!res.ok) {
        const error = new Error(`model HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
        error.fatal = res.status >= 400 && res.status < 500 && res.status !== 429;
        error.retryAfter = Number(res.headers.get("retry-after")) || 0;
        throw error;
      }
      const reply = { role: "assistant", content: "" };
      const calls = [];
      let buffer = "", finish = null, lastPing = Date.now();
      const decoder = new TextDecoder();
      for await (const chunk of res.body) {
        silent.refresh();
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
          clearTimeout(late); // it is answering; keep-alive comments do not count
          const data = JSON.parse(line.slice(5));
          if (data.usage) {
            const total = (usage.models[model.id] ||= Object.fromEntries(COUNTS.map((key) => [key, 0])));
            const cached = data.usage.prompt_tokens_details?.cached_tokens || 0;
            total.llm_calls++;
            total.input_tokens += data.usage.prompt_tokens - cached;
            total.cache_read_tokens += cached;
            total.output_tokens += data.usage.completion_tokens;
            save(`usage/${RUN_ID}.json`, usage);
          }
          const choice = data.choices?.[0];
          if (!choice) continue;
          finish = choice.finish_reason || finish;
          reply.content += choice.delta.content || "";
          for (const part of choice.delta.tool_calls || []) {
            const call = (calls[part.index] ||= { id: part.id, type: "function", function: { name: "", arguments: "" } });
            call.function.name += part.function?.name || "";
            call.function.arguments += part.function?.arguments || "";
          }
        }
        if (Date.now() - lastPing > 30_000) { lastPing = Date.now(); onWait("model is writing"); }
      }
      if (!finish) throw new Error("model stream ended early");
      if (calls.length) reply.tool_calls = calls.filter(Boolean);
      return { reply, finish };
    } catch (error) {
      release(); // do not hold a slot while backing off
      const left = since + LIMITS.fallbackMs - Date.now();
      if (error.fatal || (last ? attempt >= 8 : left <= 0)) throw error;
      log("model", `retry ${attempt}: ${error.message.slice(0, 200)}`);
      onWait(`model retry ${attempt}`);
      const wait = 1000 * (error.retryAfter || Math.min(60, 2 ** attempt));
      await sleep(last ? wait : Math.min(wait, left));
      if (!last && Date.now() >= since + LIMITS.fallbackMs) throw error;
    } finally {
      clearTimeout(silent);
      clearTimeout(late);
      release();
    }
  }
}

// The default model, falling back to the next one that has a key when it fails.
async function complete(messages, tools, onWait) {
  const ready = MODELS.filter((m) => process.env[m.keyEnv]);
  if (!ready.length) throw new Error("no model key is set");
  const up = ready.filter((m) => !(down.get(m.id) > Date.now()));
  const order = up.length ? up : ready;
  for (const [i, model] of order.entries()) {
    const last = i === order.length - 1;
    try {
      return await completeWith(model, last, messages, tools, onWait);
    } catch (error) {
      if (last) throw error;
      down.set(model.id, Date.now() + 300_000);
      log("model", `${model.name} failed (${error.message.slice(0, 200)}); using ${order[i + 1].name} for 5 minutes`);
    }
  }
}

// Totals of every agent and the manager, per model, for the web page and the heartbeat.
function usageByModel() {
  const totals = new Map(MODELS.map((m) => [m.id, { model: m.id, ...Object.fromEntries(COUNTS.map((key) => [key, 0])) }]));
  try {
    const dir = path.join(DATA, "log", "usage");
    for (const file of fs.readdirSync(dir)) {
      try {
        for (const [id, one] of Object.entries(JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")).models)) {
          const total = totals.get(id);
          if (total) for (const key of COUNTS) total[key] += one[key] || 0;
        }
      } catch {} // a half-written file is picked up next time
    }
  } catch {}
  return [...totals.values()];
}

// Runs tool calls until the model answers without one, or the step limit ends the turn.
async function runAgent({ messages, cwd, extraTools = [], extraTool, onEvent = () => {} }) {
  if (!messages.length) messages.push({ role: "system", content: SYSTEM });
  const who = path.basename(cwd);
  const transcript = path.join(DATA, "log", "transcripts", `${who}-${RUN_ID}.jsonl`);
  const record = (entry) => {
    try {
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.appendFileSync(transcript, `${JSON.stringify(entry)}\n`);
    } catch {}
  };
  const push = (m) => { messages.push(m); record(m); };
  for (let step = 1; step <= LIMITS.steps; step++) {
    trim(messages);
    const { reply, finish } = await complete(messages, [...TOOLS, ...extraTools], (text) => onEvent(text, usage));
    push(reply);
    if (reply.content?.trim()) log(who, reply.content.trim().slice(0, 1000));
    if (!reply.tool_calls) {
      if (finish !== "length") return reply.content;
      push({ role: "user", content: "Your reply was cut off. Continue with smaller tool calls." });
      continue;
    }
    for (const call of reply.tool_calls) {
      const { name } = call.function;
      let result;
      try {
        const args = JSON.parse(call.function.arguments || "{}");
        const summary = `${name} ${(args.command || args.path || args.method || "").slice(0, 200)}`;
        log(who, `> ${summary}`);
        onEvent(summary, usage);
        notePhase(who, name, args);
        result =extraTools.some((t) => t.function.name === name) ? await extraTool(name, args) : await localTool(name, args, cwd);
      } catch (error) {
        result = `error: ${error.message}${finish === "length" ? " (your reply was cut off; write a smaller file)" : ""}`;
        call.function.arguments = "{}"; // never send malformed JSON back to the model
      }
      log(who, clip(String(result), 12).slice(0, 1500));
      push({ role: "tool", tool_call_id: call.id, content: clip(String(result)) });
    }
  }
  return "step limit reached";
}

module.exports = { runAgent, runCommand, usageByModel, liveCount, usage, MODELS };

if (require.main === module) {
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const waiting = new Map();
  const messages = [];
  let cwd = process.cwd(), githubTools = [], nextId = 1000, turn = 0;

  // GitHub calls go back to token_burners, which holds the token. Comments are marked as the factory's own.
  const githubTool = (name, args) => new Promise((resolve) => {
    // The model sometimes writes `body` as a JSON string, or leaves it out. GitHub needs an object.
    if (typeof args.body === "string") try { args.body = JSON.parse(args.body); } catch {}
    if (/^(POST|PATCH)$/i.test(args.method) && (typeof args.body !== "object" || !args.body)) {
      return resolve('error: nothing was sent because `body` is missing or is not a JSON object. Call again with it, e.g. to open a pull request: {"title": "...", "head": "issue-1", "base": "main", "body": "Factory issue 1"}');
    }
    if (args.method === "POST" && typeof args.body?.body === "string") args.body.body += "\n\n<!-- factory -->";
    const id = nextId++;
    waiting.set(id, (result) => resolve(result?.output ?? JSON.stringify(result)));
    send({ method: "item/tool/call", id, params: { tool: name, arguments: args } });
  });

  const onEvent = (text, used) => {
    const all = Object.values(used.models);
    const inputTokens = all.reduce((n, m) => n + m.input_tokens + m.cache_read_tokens, 0);
    const outputTokens = all.reduce((n, m) => n + m.output_tokens, 0);
    send({ method: "factory/step", params: { text } });
    send({ method: "thread/tokenUsage/updated", params: { tokenUsage: { total: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } } } });
  };

  const input = readline.createInterface({ input: process.stdin });
  input.on("line", async (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (!method) return waiting.get(id)?.(result);
    if (method === "initialize") return send({ id, result: {} });
    if (method === "thread/start") {
      cwd = params.cwd;
      githubTools = (params.dynamicTools || []).map(({ name, description, inputSchema: { properties, required } }) =>
        fn(name, description, properties.body ? { ...properties, body: { type: "object", description: "JSON request body, required for POST and PATCH." } } : properties, required));
      return send({ id, result: { thread: { id: `thread-${RUN_ID}` } } });
    }
    if (method !== "turn/start") return;
    send({ id, result: { turn: { id: `turn-${++turn}` } } });
    let status = "completed", error;
    try {
      if (!messages.length) messages.push({ role: "system", content: SYSTEM });
      messages.push({ role: "user", content: params.input.map((i) => i.text).join("\n") });
      await runAgent({ messages, cwd, extraTools: githubTools, extraTool: githubTool, onEvent });
    } catch (failure) {
      status = "failed";
      error = { message: failure.message };
      log(path.basename(cwd), `turn failed: ${failure.message}`);
    }
    send({ method: "turn/completed", params: { turn: { status, error } } });
  });
  input.on("close", () => { running.forEach(killGroup); process.exit(0); });
}
