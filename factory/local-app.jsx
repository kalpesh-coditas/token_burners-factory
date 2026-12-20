// The local factory's web page (served and bundled by local-ui.js; styles in ui.html).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

// Read from local.js's output: Claude prints "PHASE: <name>", local.js prints "Pushed" and "Pull request:".
const PHASES = [
  { name: "Analyze", about: "Problem, code, acceptance criteria", seen: /PHASE:\s*\**ANALYZE/i },
  { name: "Plan", about: "Files to change", seen: /PHASE:\s*\**PLAN/i },
  { name: "Build", about: "Claude writes the fix", seen: /PHASE:\s*\**BUILD/i },
  { name: "QA & review", about: "Tests, type check, build, self-review", seen: /PHASE:\s*\**(QA|REVIEW|COMMIT)/i },
  { name: "CI", about: "Push, wait for CI, fix up to 2 times", seen: /^Pushed /m },
  { name: "Pull request", about: "Opened for your review", seen: /^Pull request: /m },
];
const STATUS = { running: "Working", done: "Pull request ready", "check CI": "PR open, CI failing", failed: "Failed", stopped: "Stopped" };
const TONE = { running: "working", done: "done", "check CI": "waiting_on_human", failed: "blocked", stopped: "blocked" };
const SCOPE = { fe: "FE", be: "BE", both: "FE + BE" };
const MODEL = { sonnet: "Sonnet, high effort", opus: "Opus, medium effort" };

const get = async (path) => {
  const res = await fetch(path);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
};
async function send(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

// Calls load() now and then every `ms`, until `key` changes.
function usePoll(load, ms, key = "") {
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let timer, stale = false;
    const refresh = async () => {
      try {
        await load(() => stale);
        setOffline(false);
      } catch {
        setOffline(true);
      }
      if (!stale) timer = setTimeout(refresh, ms);
    };
    refresh();
    return () => { stale = true; clearTimeout(timer); };
  }, [key]);
  return offline;
}

function useLog(id) {
  const [text, setText] = useState("");
  const offset = useRef(0);
  usePoll(async (stale) => {
    const chunk = await get(`/api/jobs/${id}/log?offset=${offset.current}`);
    if (stale()) return;
    offset.current = chunk.offset;
    if (chunk.text) setText((old) => old + chunk.text);
  }, 2000, id);
  return text;
}

const when = (time) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function NewJob({ onStarted }) {
  const [repos, setRepos] = useState([]);
  const [reposError, setReposError] = useState("");
  const [form, setForm] = useState({ problem: "", repo: "", scope: "", model: "sonnet" });
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  useEffect(() => { get("/api/repos").then(setRepos, (e) => setReposError(`Could not list your repos (${e.message}). Type owner/name.`)); }, []);
  const set = (key) => (event) => setForm({ ...form, [key]: event.target.value });
  const submit = async (event) => {
    event.preventDefault();
    setSending(true);
    try {
      onStarted(await send("/api/jobs", form));
      setForm({ ...form, problem: "" });
      setError("");
    } catch (e) {
      setError(e.message);
    }
    setSending(false);
  };
  const choice = (key, value, label) => (
    <label className="choice" key={value}>
      <input type="radio" name={key} value={value} required checked={form[key] === value} onChange={set(key)} /> {label}
    </label>
  );
  return (
    <form className="card" onSubmit={submit}>
      <h2><label htmlFor="problem">Problem statement</label></h2>
      <textarea id="problem" required placeholder="What is wrong, or what should change. The first line becomes the pull request title." value={form.problem} onChange={set("problem")} />
      <p style={{ marginTop: 12 }}><label htmlFor="repo"><strong>Repository</strong></label> <span className="muted">{reposError || "Pick from the list or type owner/name."}</span></p>
      <input id="repo" list="repos" required autoComplete="off" placeholder="owner/name" value={form.repo} onChange={set("repo")} />
      <datalist id="repos">
        {repos.map((r) => <option key={r.name} value={r.name}>{r.description}</option>)}
      </datalist>
      <fieldset>
        <legend>Changes in</legend>
        {Object.entries(SCOPE).map(([value, label]) => choice("scope", value, label))}
      </fieldset>
      <fieldset>
        <legend>Model</legend>
        {Object.entries(MODEL).map(([value, label]) => choice("model", value, label))}
      </fieldset>
      <button disabled={sending}>{sending ? "Starting…" : "Start"}</button>
      <span role="alert" className="notice bad">{error}</span>
    </form>
  );
}

function Sidebar({ jobs, selected, onSelect }) {
  return (
    <nav className="card sidebar" aria-label="Jobs">
      <h2>Jobs</h2>
      <ul>
        <li>
          <button type="button" className="run" aria-pressed={selected === ""} onClick={() => onSelect("")}><strong>+ New job</strong></button>
        </li>
        {jobs.map((job) => (
          <li key={job.id}>
            <button type="button" className="run" aria-pressed={selected === job.id} onClick={() => onSelect(job.id)}>
              <strong>{job.title}</strong>
              <span className="muted">{job.repo} · {SCOPE[job.scope]}</span>
              <span className="muted">{when(job.started)}</span>
              <span className={`pill ${TONE[job.status]}`}>{STATUS[job.status]}</span>
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function Phases({ text, status }) {
  const reached = PHASES.reduce((last, phase, i) => (phase.seen.test(text) ? i : last), 0);
  const tone = TONE[status];
  return (
    <ol className="phases six" aria-label="Phases">
      {PHASES.map((phase, i) => {
        const state = status === "done" || i < reached ? "done" : i === reached ? "current" : "next";
        const label = state === "done" ? "Done" : state === "next" ? "Up next" : STATUS[status];
        return (
          <li key={phase.name} className={`phase ${state} ${state === "current" ? tone : ""}`} aria-current={state === "current" ? "step" : undefined}>
            <span className="dot" aria-hidden="true">{state === "done" ? "✓" : i + 1}</span>
            <strong>{phase.name}</strong>
            <span className="muted">{phase.about}</span>
            <span className="tag">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Job({ job }) {
  const text = useLog(job.id);
  const ref = useRef(null);
  const atBottom = useRef(true);
  const [stopping, setStopping] = useState(false);
  useLayoutEffect(() => {
    if (atBottom.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text]);
  const stop = () => {
    if (!window.confirm("Stop this job?\n\nClaude stops. Anything already pushed stays on GitHub.")) return;
    setStopping(true);
    send(`/api/jobs/${job.id}/stop`, {}).catch(() => setStopping(false));
  };
  return (
    <>
      <section className="card">
        <div className="actions" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <div>
            <h2 style={{ margin: 0 }}>{job.repo} · {SCOPE[job.scope]} · {MODEL[job.model]}</h2>
            <p className="big">{job.title}</p>
          </div>
          <div className="actions">
            <span className={`pill ${TONE[job.status]}`} role="status">{stopping && job.status === "running" ? "Stopping…" : STATUS[job.status]}</span>
            {job.status === "running" && <button type="button" className="stop" disabled={stopping} onClick={stop}>■ Stop</button>}
          </div>
        </div>
        {job.pr && <p className="big" style={{ marginTop: 12 }}>Pull request: <a href={job.pr} target="_blank" rel="noreferrer">{job.pr}</a></p>}
      </section>
      <Phases text={text} status={job.status} />
      <section className="card">
        <h2>Log <small className="muted">started {when(job.started)}</small></h2>
        <pre ref={ref} tabIndex={0} aria-label="Job log" onScroll={({ currentTarget: el }) => { atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30; }}>{text}</pre>
      </section>
    </>
  );
}

function App() {
  const [jobs, setJobs] = useState([]);
  const [selected, setSelected] = useState(""); // a job id; "" is the new job form
  const offline = usePoll(async () => setJobs(await get("/api/jobs")), 2000);
  const running = jobs.filter((j) => j.status === "running").length;
  const job = jobs.find((j) => j.id === selected);
  useEffect(() => { document.title = "Local factory"; }, []);
  const started = (newJob) => {
    setJobs((old) => [newJob, ...old]);
    setSelected(newJob.id);
  };
  return (
    <>
      <header>
        <h1>Local factory</h1>
        <span className={`pill ${offline ? "offline" : running ? "working" : "done"}`} role="status">
          {offline ? "Server unreachable" : running ? `${running} running` : "Idle"}
        </span>
      </header>
      <div className="layout">
        <Sidebar jobs={jobs} selected={selected} onSelect={setSelected} />
        <main>{job ? <Job key={job.id} job={job} /> : <NewJob onStarted={started} />}</main>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")).render(<App />);
