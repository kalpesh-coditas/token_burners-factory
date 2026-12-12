#!/usr/bin/env node
// Factory Floor heartbeat (see the organisers' reporting guide). Runs as its own process so that
// nothing here can stop the factory. Without FACTORY_FLOOR_URL it only writes status.log.
const fs = require("node:fs");
const path = require("node:path");
const { log } = require("./log.js");
const { usageByModel, MODELS } = require("./agent.js");

const DATA = process.env.FACTORY_DATA || "/data";
const STAGES = ["analyze", "plan", "build", "qa", "merge + ship"];
const TICK = Number(process.env.FACTORY_REPORT_TICK_MS || 5000);
const BEAT = Number(process.env.FACTORY_REPORT_BEAT_MS || 15_000);
const base = (process.env.FACTORY_FLOOR_URL || "").replace(/\/+$/, "");
const URL_ = base && (base.endsWith("/v1/events") ? base : `${base}/v1/events`);

const json = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, "log", name), "utf8")); } catch { return fallback; }
};

function usage() {
  const used = usageByModel().filter((m) => m.llm_calls);
  return {
    llm_calls: used.reduce((n, m) => n + m.llm_calls, 0),
    // cost is sent only for models the factory file prices at 0; the organisers price the rest.
    by_model: used.map(({ llm_calls, ...m }) => (MODELS.find((x) => x.id === m.model).free ? { ...m, cost_usd: 0 } : m)),
  };
}

async function agents() {
  try {
    const res = await fetch("http://127.0.0.1:4000/api/v1/state", { signal: AbortSignal.timeout(5000) });
    return (await res.json()).counts.running;
  } catch {
    return 0;
  }
}

async function post(event, retry = true) {
  // Another sender on this token replaces the server's stage list, so ours goes in front of every event.
  if (retry && event.type !== "pipeline") await post({ type: "pipeline", stages: STAGES, stage: event.stage }, false);
  let code = "dry-run";
  if (URL_) {
    try {
      const res = await fetch(URL_, {
        method: "POST",
        headers: { authorization: `Bearer ${process.env.FACTORY_FLOOR_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(5000),
      });
      code = res.status === 202 ? "202" : `${res.status} ${(await res.text()).slice(0, 200)}`;
    } catch (error) {
      code = `failed ${error.cause?.code || error.message}`;
    }
  }
  try {
    fs.appendFileSync(path.join(DATA, "log", "status.log"), `${new Date().toISOString()} [${code}] ${JSON.stringify(event)}\n`);
  } catch {}
  log("heartbeat", `${event.type} ${event.status || ""} ${event.now || ""} [${code}]`);
  // The server can hold another stage list for this token (another sender): send ours again, then this event.
  if (retry && code.includes("not in your stages") && (await post({ type: "pipeline", stages: STAGES, stage: event.stage }, false))) {
    return post(event, false);
  }
  return code === "202" || code === "dry-run";
}

async function main() {
  let { doneSent = false } = json("reporter.json", {});
  let last = 0, key = "";
  for (;;) {
    try {
      const run = json("manager.json", {});
      const status = run.status || "waiting_on_human";
      const stage = run.stage || "analyze";
      const beat = {
        type: "heartbeat",
        stage,
        status,
        now: (run.now || "Starting").slice(0, 200),
        progress: run.progress,
        tests: json("tests.json", undefined),
        agents_active: (await agents()) + (run.resolving ? 1 : 0),
        human_interventions: (run.interventions || 0) + Number(process.env.FACTORY_MANUAL_INTERVENTIONS || 0),
        links: { repo: `https://github.com/${process.env.TARGET_REPO}`, ...(process.env.FACTORY_DEPLOY_URL && { deploy: process.env.FACTORY_DEPLOY_URL }) },
        usage: usage(),
      };
      if (status === "done" && !doneSent) {
        // Sent until the server accepts it: no done means not finished.
        doneSent = await post({ ...beat, type: "done", message: beat.now });
        fs.writeFileSync(path.join(DATA, "log", "reporter.json"), JSON.stringify({ doneSent }));
        last = Date.now();
      } else if (`${stage} ${status}` !== key || Date.now() - last >= BEAT) {
        if (status !== "done") doneSent = false;
        await post(beat);
        last = Date.now();
      }
      key = `${stage} ${status}`;
    } catch (error) {
      log("heartbeat", `error: ${error.message}`);
    }
    await new Promise((r) => setTimeout(r, TICK));
  }
}

main();
