// The web page. Bundled into app.bundle.js when the image is built (see Dockerfile).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

// The same stages the heartbeat reports (reporter.js).
const PHASES = [
  { id: "analyze", name: "Analyze", about: "Agents read the request and the code" },
  { id: "plan", name: "Plan", about: "Acceptance criteria and task split" },
  { id: "build", name: "Build", about: "Agents write the code" },
  { id: "qa", name: "QA", about: "Build, Vitest tests, browser and CI" },
  { id: "merge + ship", name: "Merge & ship", about: "Pull requests are merged into main" },
];
const STATUS = {
  working: "Working",
  waiting_on_human: "Waiting for you",
  blocked: "Blocked",
  done: "Done",
  starting: "Starting",
  offline: "Factory unreachable",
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

const get = async (path) => (await fetch(path)).json();

function useLog(file) {
  const [log, setLog] = useState({ file, text: "" });
  const offset = useRef({});
  usePoll(async (stale) => {
    const chunk = await get(`/api/log?file=${file}&offset=${offset.current[file] || 0}`);
    if (stale()) return;
    const emptied = chunk.offset < (offset.current[file] || 0); // a new run started the log again
    offset.current[file] = chunk.offset;
    if (chunk.text || emptied) setLog((old) => ({ file, text: ((old.file === file && !emptied ? old.text : "") + chunk.text).slice(-200_000) }));
  }, 2000, file);
  useEffect(() => () => { delete offset.current[file]; }, [file]); // re-read a log when it is opened again
  return log.file === file ? log.text : "";
}

function Controls({ stopped, settled, resetting }) {
  const [error, setError] = useState("");
  const press = () => send(stopped ? "/api/resume" : "/api/stop", {}).then(() => setError(""), (e) => setError(e.message));
  const reset = () => {
    if (!window.confirm("Reset everything?\n\nAll logs, run history, token counts, workspaces and test databases are deleted, and open issues and pull requests are closed. Merged code is kept. This cannot be undone.")) return;
    send("/api/reset", {}).then(() => setError(""), (e) => setError(e.message));
  };
  return (
    <>
      {!settled && <span className="muted" role="status">{stopped ? "Stopping…" : "Resuming…"}</span>}
      {error && <span className="bad" role="alert">{error}</span>}
      <button type="button" className={stopped ? "" : "stop"} onClick={press}>{stopped ? "▶ Resume" : "■ Stop"}</button>
      <button type="button" className="secondary" disabled={resetting} onClick={reset}>{resetting ? "Resetting…" : "Reset everything"}</button>
    </>
  );
}

const when = (time) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function Sidebar({ selected, onSelect }) {
  const [runs, setRuns] = useState([]);
  usePoll(async () => setRuns(await get("/api/runs")), 10_000);
  return (
    <nav className="card sidebar" aria-label="Runs">
      <h2>Runs</h2>
      <ul>
        {runs.map((run) => {
          const file = run.current ? "" : run.file;
          const minutes = Math.max(0, Math.round((Date.parse(run.updated) - Date.parse(run.started)) / 60_000));
          return (
            <li key={run.file}>
              <button type="button" className="run" aria-pressed={selected === file} onClick={() => onSelect(file)}>
                <strong>{when(run.started)}</strong> {run.current && <span className="tag">Current</span>}
                <span className="muted">{minutes} min · {run.merged} merged{run.failures ? ` · ${run.failures} failed` : ""}</span>
                {run.issues.length > 0 && <span className="muted">Worked on #{run.issues.join(", #")}</span>}
                {run.prompts.map((p) => <span key={p}>{p}</span>)}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function Phases({ stage, status }) {
  const current = Math.max(0, PHASES.findIndex((p) => p.id === stage));
  return (
    <ol className="phases" aria-label="Project phases">
      {PHASES.map((phase, i) => {
        const state = status === "done" || i < current ? "done" : i === current ? "current" : "next";
        const label = state === "done" ? "Done" : state === "next" ? "Up next" : STATUS[status] || status;
        return (
          <li key={phase.id} className={`phase ${state} ${state === "current" ? status : ""}`} aria-current={state === "current" ? "step" : undefined}>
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

function Overview({ run, tests }) {
  const progress = run.progress;
  return (
    <div className="stats">
      <section className="card wide">
        <h2>Now</h2>
        <p className="big">{run.now || "Starting"}</p>
      </section>
      <section className="card">
        <h2>Issues done</h2>
        <p className="big">{progress ? `${progress.done} of ${progress.total}` : "-"}</p>
        <progress aria-label="Issues done" value={progress?.done || 0} max={progress?.total || 1} />
      </section>
      <section className="card">
        <h2>Tests</h2>
        <p className="big">{tests ? `${tests.passed} passed` : "-"}</p>
        {tests && <p className={tests.failed ? "bad" : "muted"}>{tests.failed} failed</p>}
      </section>
    </div>
  );
}

function Question({ number, title, question }) {
  const [answer, setAnswer] = useState("");
  const [sending, setSending] = useState(false);
  const [button, setButton] = useState("Send answer");
  const submit = async (event) => {
    event.preventDefault();
    setSending(true);
    try {
      await send("/api/answer", { number, text: answer });
      setButton("Sent");
    } catch (error) {
      setButton(error.message);
      setSending(false);
    }
  };
  return (
    <form className="card question" onSubmit={submit}>
      <h2>The factory needs you: #{number} {title}</h2>
      <p className="pre">{question}</p>
      <textarea required aria-label={`Answer for issue ${number}`} value={answer} onChange={(e) => setAnswer(e.target.value)} />
      <button disabled={sending}>{button}</button>
    </form>
  );
}

function PromptForm({ repo }) {
  const [text, setText] = useState("");
  const [link, setLink] = useState(""); // another repository to build in; empty keeps the current one
  const switching = link.trim() !== "";
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState(false);
  const start = async (path, done) => {
    setSending(true);
    try {
      setNotice(done(await send(path, { text, repo: link })));
      setText("");
      setLink("");
    } catch (error) {
      setNotice(error.message);
    }
    setSending(false);
  };
  const submit = (event) => {
    event.preventDefault();
    if (switching && !window.confirm("Build in another repository?\n\nThe factory restarts and discards its local copies and unpushed work for the current repo. Pull requests on GitHub and the factory's issues for the current repo are left as they are.")) return;
    start("/api/prompt", ({ number, restarting }) =>
      restarting ? `Created issue #${number}. The factory is restarting on that repository and starts in about a minute.` : `Queued as issue #${number}.`);
  };
  const newRun = (event) => {
    if (!event.currentTarget.form.reportValidity()) return;
    if (!window.confirm("Discard the current run?\n\nIts open issues and pull requests will be closed. Merged code and old logs are kept.")) return;
    start("/api/new-run", () => "New run requested. The previous one is being closed.");
  };
  return (
    <form className="card" onSubmit={submit}>
      <h2><label htmlFor="prompt">What should the factory build?</label></h2>
      <textarea id="prompt" required placeholder="The first line becomes the title." value={text} onChange={(e) => setText(e.target.value)} />
      <p><label htmlFor="repo">Repository</label> <span className="muted">{repo && `Now: ${repo}. Leave empty to keep it.`}</span></p>
      <input id="repo" type="text" placeholder="https://github.com/owner/name" value={link} onChange={(e) => setLink(e.target.value)} />
      <button disabled={sending}>{sending ? "Starting…" : switching ? "Start building in this repo" : "Add to this run"}</button>
      {!switching && <button type="button" className="secondary" disabled={sending} onClick={newRun}>Start as new run</button>}
      <span role="status" className="notice">{notice}</span>
    </form>
  );
}

function Models({ models }) {
  return (
    <section className="card scroll">
      <h2>Models</h2>
      <table>
        <thead>
          <tr>{["Model", "Role", "Key", "Calls", "Input tokens", "Output tokens"].map((h) => <th key={h} scope="col">{h}</th>)}</tr>
        </thead>
        <tbody>
          {models.map((m) => (
            <tr key={m.model || m.name}>
              <td>{m.name}{m.live > 0 && <span className="live">● live{m.live > 1 ? ` ×${m.live}` : ""}</span>}<div className="muted">{m.model}</div></td>
              <td>{m.role}</td>
              <td className={m.ready ? "" : "bad"}>{m.ready ? "set" : `missing ${m.keyEnv}`}</td>
              <td>{(m.llm_calls || 0).toLocaleString()}</td>
              <td>{((m.input_tokens || 0) + (m.cache_read_tokens || 0)).toLocaleString()}</td>
              <td>{(m.output_tokens || 0).toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Log({ file, current, onLive }) {
  const text = useLog(file);
  const ref = useRef(null);
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    if (atBottom.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text]);
  const onScroll = ({ currentTarget: el }) => {
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
  };
  return (
    <section className="card">
      <h2>{file ? "Previous run log" : "Live log"} <small className="muted">{file || current}</small></h2>
      {file && <p><button type="button" onClick={onLive}>Back to the live log</button></p>}
      <pre ref={ref} onScroll={onScroll} tabIndex={0} aria-label="Session log">{text}</pre>
    </section>
  );
}

function App() {
  const [{ repo, run, tests, models, logFile, stopped, resetting }, setData] = useState({ run: {}, tests: null, models: [], logFile: "", stopped: false, resetting: false });
  const offline = usePoll(async () => setData(await get("/api/state")), 2000);
  const [selected, setSelected] = useState(""); // a previous run's log file; "" is the live one
  const status = offline ? "offline" : run.status || "starting";
  return (
    <>
      <header>
        <h1>token_burners factory</h1>
        <div className="actions">
          <span className={`pill ${status}`} role="status">{stopped && status !== "done" ? "Stopped" : STATUS[status] || status}</span>
          <Controls stopped={stopped} settled={offline || stopped === Boolean(run.stopped)} resetting={resetting} />
        </div>
      </header>
      <div className="layout">
        <Sidebar selected={selected} onSelect={setSelected} />
        <main>
          <Phases stage={run.stage} status={status} />
          <Overview run={run} tests={tests} />
          <div aria-live="polite">
            {(run.paused || []).map((q) => <Question key={`${q.number} ${q.question}`} {...q} />)}
          </div>
          <PromptForm repo={repo} />
          <Models models={models} />
          <Log key={selected} file={selected} current={logFile} onLive={() => setSelected("")} />
        </main>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")).render(<App />);
