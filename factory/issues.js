#!/usr/bin/env node
// The factory's issue tracker: GitHub-shaped issue endpoints kept in a local SQLite file, so requests,
// questions and answers stay on this machine. Every other path (pull requests, CI, compare) goes on to GitHub.
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { log } = require("./log.js");

const PORT = Number(process.env.FACTORY_ISSUES_PORT || 8081);
const DATA = process.env.FACTORY_DATA || "/data";
const UPSTREAM = process.env.FACTORY_UPSTREAM_API || "https://api.github.com";
const SELF = `http://127.0.0.1:${PORT}`;

const db = new DatabaseSync(path.join(DATA, "log", "issues.db"));
db.exec(`
  create table if not exists issues (
    repo text not null, number integer not null, title text not null, body text,
    state text not null default 'open', state_reason text, labels text not null default '[]',
    created_at text not null, updated_at text not null, primary key (repo, number));
  create table if not exists comments (
    id integer primary key, repo text not null, number integer not null, body text not null, created_at text not null);
`);

const now = () => new Date().toISOString();
const shape = (row) => ({
  id: row.number, number: row.number, title: row.title, body: row.body, state: row.state, state_reason: row.state_reason,
  labels: JSON.parse(row.labels).map((name) => ({ name })),
  url: `${SELF}/repos/${row.repo}/issues/${row.number}`, html_url: `${SELF}/repos/${row.repo}/issues/${row.number}`,
  created_at: row.created_at, updated_at: row.updated_at,
});
const shapeComment = (row) => ({
  id: row.id, body: row.body, created_at: row.created_at, updated_at: row.created_at,
  issue_url: `${SELF}/repos/${row.repo}/issues/${row.number}`,
});
const find = (repo, number) => db.prepare("select * from issues where repo = ? and number = ?").get(repo, number);
const touch = (repo, number) => db.prepare("update issues set updated_at = ? where repo = ? and number = ?").run(now(), repo, number);
const setLabels = (repo, number, names) => {
  db.prepare("update issues set labels = ?, updated_at = ? where repo = ? and number = ?").run(JSON.stringify([...new Set(names)]), now(), repo, number);
  return JSON.parse(find(repo, number).labels).map((name) => ({ name }));
};
const labelNames = (body) => {
  const list = Array.isArray(body) ? body : body?.labels;
  return Array.isArray(list) && list.every((l) => typeof l === "string" && l) ? list : null;
};

// Returns [status, value] for a path under /repos/:owner/:repo/issues.
function issues(method, repo, rest, query, body) {
  const [, first, sub, name] = rest.split("/").map(decodeURIComponent);
  const invalid = (message) => [422, { message }];

  if (first === undefined) {
    if (method === "GET") {
      const state = ["open", "closed", "all"].includes(query.get("state")) ? query.get("state") : "open";
      const sort = query.get("sort") === "updated" ? "updated_at" : "created_at";
      const dir = query.get("direction") === "asc" ? "asc" : "desc";
      const per = Math.min(Math.max(Number(query.get("per_page")) || 30, 1), 100);
      const page = Math.max(Number(query.get("page")) || 1, 1);
      const rows = db.prepare(`select * from issues where repo = ? and (? = 'all' or state = ?) order by ${sort} ${dir}, number ${dir} limit ? offset ?`)
        .all(repo, state, state, per, (page - 1) * per);
      return [200, rows.map(shape)];
    }
    if (method === "POST") {
      if (typeof body?.title !== "string" || !body.title.trim()) return invalid("title is required");
      const labels = body.labels === undefined ? [] : labelNames(body.labels);
      if (!labels) return invalid("labels must be a list of names");
      const { next } = db.prepare("select coalesce(max(number), 0) + 1 as next from issues where repo = ?").get(repo);
      const at = now();
      db.prepare("insert into issues (repo, number, title, body, labels, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)")
        .run(repo, next, body.title, typeof body.body === "string" ? body.body : null, JSON.stringify([...new Set(labels)]), at, at);
      return [201, shape(find(repo, next))];
    }
  }
  if (first === "comments" && sub === undefined && method === "GET") {
    const since = query.get("since") || "";
    const rows = db.prepare("select * from comments where repo = ? and created_at >= ? order by id").all(repo, since);
    return [200, rows.map(shapeComment)];
  }

  const number = /^\d+$/.test(first || "") ? Number(first) : 0;
  const issue = number && find(repo, number);
  if (!issue) return [404, { message: "Not Found" }];

  if (sub === undefined && method === "GET") return [200, shape(issue)];
  if (sub === undefined && method === "PATCH") {
    if (body?.state !== undefined && !["open", "closed"].includes(body.state)) return invalid("state must be open or closed");
    if (body?.title !== undefined && (typeof body.title !== "string" || !body.title.trim())) return invalid("title must be text");
    const next = { title: issue.title, body: issue.body, state: issue.state, state_reason: issue.state_reason, ...body };
    if (body?.state === "open") next.state_reason = null;
    else if (body?.state === "closed" && !body.state_reason) next.state_reason = "completed";
    db.prepare("update issues set title = ?, body = ?, state = ?, state_reason = ?, updated_at = ? where repo = ? and number = ?")
      .run(next.title, next.body, next.state, next.state_reason, now(), repo, number);
    return [200, shape(find(repo, number))];
  }
  if (sub === "comments" && name === undefined) {
    if (method === "GET") return [200, db.prepare("select * from comments where repo = ? and number = ? order by id").all(repo, number).map(shapeComment)];
    if (method === "POST") {
      if (typeof body?.body !== "string" || !body.body.trim()) return invalid("body is required");
      const { lastInsertRowid } = db.prepare("insert into comments (repo, number, body, created_at) values (?, ?, ?, ?)").run(repo, number, body.body, now());
      touch(repo, number);
      return [201, shapeComment(db.prepare("select * from comments where id = ?").get(lastInsertRowid))];
    }
  }
  if (sub === "labels") {
    const current = JSON.parse(issue.labels);
    if (name === undefined && method === "GET") return [200, current.map((n) => ({ name: n }))];
    if (name === undefined && (method === "POST" || method === "PUT")) {
      const names = labelNames(body);
      if (!names) return invalid("labels must be a list of names");
      return [200, setLabels(repo, number, method === "POST" ? [...current, ...names] : names)];
    }
    if (name !== undefined && method === "DELETE") {
      if (!current.includes(name)) return [404, { message: "Label does not exist" }];
      return [200, setLabels(repo, number, current.filter((n) => n !== name))];
    }
  }
  return [404, { message: "Not Found" }];
}

async function forward(req, res, raw) {
  const headers = {};
  for (const name of ["authorization", "accept", "content-type", "x-github-api-version", "user-agent"]) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  const upstream = await fetch(UPSTREAM + req.url, {
    method: req.method, headers, body: raw.length ? raw : undefined, signal: AbortSignal.timeout(60_000),
  });
  res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
  res.end(Buffer.from(await upstream.arrayBuffer()));
}

http.createServer(async (req, res) => {
  const reply = (code, value) => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(value));
  };
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1_000_000) return reply(413, { message: "too large" });
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, SELF);
    const local = url.pathname.match(/^\/repos\/([\w.-]+\/[\w.-]+)\/issues(\/.*)?$/);
    if (!local) return await forward(req, res, raw);
    let body = null;
    try { body = raw.length ? JSON.parse(raw) : null; } catch { return reply(400, { message: "Problems parsing JSON" }); }
    const [code, value] = issues(req.method, local[1], local[2] || "", url.searchParams, body);
    return reply(code, value);
  } catch (error) {
    log("issues", `error on ${req.method} ${req.url}: ${error.message}`);
    return reply(502, { message: error.message });
  }
}).listen(PORT, "127.0.0.1", () => log("issues", `listening on ${PORT}`));
