#!/usr/bin/env node
// The factory's web page: send a prompt, answer questions, watch the session log.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { log, file: logFile } = require("./log.js");
const { usageByModel, MODELS } = require("./agent.js");

const PORT = Number(process.env.FACTORY_UI_PORT || 8080);
const DATA = process.env.FACTORY_DATA || "/data";
const API = process.env.FACTORY_GITHUB_API || "https://api.github.com";
const REPO = process.env.TARGET_REPO;
const PAGE = fs.readFileSync(path.join(__dirname, "ui.html"));

const json = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, "log", name), "utf8")); } catch { return fallback; }
};

async function github(url, body) {
  const res = await fetch(`${API}/repos/${REPO}${url}`, {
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
    keyEnv: m.keyEnv,
  }));
}

function tail(offset) {
  try {
    const { size } = fs.statSync(logFile);
    const from = offset > 0 && offset <= size ? offset : Math.max(0, size - 100_000);
    const buffer = Buffer.alloc(Math.min(size - from, 200_000));
    const fd = fs.openSync(logFile, "r");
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
    if (req.method === "GET" && url.pathname === "/api/state") return reply(200, { run: json("manager.json", {}), tests: json("tests.json", null), models: models(), logFile: path.basename(logFile) });
    if (req.method === "GET" && url.pathname === "/api/log") return reply(200, tail(Number(url.searchParams.get("offset"))));
    if (req.method !== "POST") return reply(404, { error: "not found" });

    const origin = req.headers.origin;
    if (req.headers["content-type"] !== "application/json" || (origin && new URL(origin).host !== req.headers.host)) {
      return reply(403, { error: "cross-site request refused" });
    }
    const body = await readBody(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return reply(400, { error: "text is required" });

    if (url.pathname === "/api/prompt") {
      const title = text.split("\n")[0].slice(0, 80);
      const issue = await github("/issues", { title, body: text, labels: ["factory"] });
      log("ui", `new prompt -> issue #${issue.number}: ${title}`);
      return reply(201, { number: issue.number });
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
