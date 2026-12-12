// One log file per factory session; the UI shows it. Secrets are masked before writing.
const fs = require("node:fs");
const path = require("node:path");

const file = process.env.FACTORY_SESSION_LOG || path.join(process.env.FACTORY_DATA || "/data", "log", "session.log");
// Read once at startup, before entrypoint.sh or an agent removes them from the environment.
const secrets = ["FACTORY_THERIX_KEY", "NVIDIA_API_KEY", "OPENROUTER_API_KEY", "FACTORY_GH_TOKEN", "GITHUB_TOKEN", "FACTORY_FLOOR_TOKEN"]
  .map((name) => process.env[name])
  .filter((value) => value && value.length > 7);

function log(source, text) {
  let line = String(text).replace(/\x1b\[[0-9;]*m/g, "");
  for (const secret of secrets) line = line.split(secret).join("***");
  // Agents never get the GitHub token variable, but could read the credential file.
  line = line.replace(/github_pat_\w+|gh[pousr]_\w{20,}|nvapi-[\w-]{20,}|sk-or-v1-\w{20,}|llm_[0-9a-f]{20,}|x-access-token:[^@\s]+/g, "***");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${new Date().toISOString()} [${source}] ${line}\n`);
  } catch {} // logging must never stop the work
}

module.exports = { log, file };
