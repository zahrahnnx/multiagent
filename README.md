# My Team

A local dashboard for managing several AI agents as if they were employees on a
team, and getting them to work together.

Everything runs on your own computer. Nothing is uploaded anywhere, and the
server only listens on `127.0.0.1`, so it is not reachable from your network or
the internet.

---

## 1. How to start it

Open a terminal **in this folder** and run:

```
npm start
```

Then open your browser at:

```
http://localhost:4318
```

Press `Ctrl+C` in the terminal to stop it.

The very first time only, run `npm install` once to download the two libraries
the app needs.

> Port already in use? Start on another one:
> PowerShell `$env:PORT=4400; npm start` · Git Bash `PORT=4400 npm start`

---

## 2. First five minutes

1. **Settings → Workspaces.** Paste the full path of a project folder and press
   **Add**. This is the only folder your employees are allowed to work in.
2. **Team → + Add New Employee.** Choose a provider, pick a model, give the
   employee a name and a role (for example *Script Writer*).
   Add two or three.
3. Pick a mode:
   - **Chain Mode** – a fixed sequence; each employee's output feeds the next.
   - **Manager Mode** – you give one objective and a manager delegates the work.
   - **Discussion Mode** – two employees debate, then someone summarises.
4. Watch it happen in the **Collaboration Room**.

> **Choosing a Claude model:** pick one from the *Current models (recommended)*
> group, such as `claude-sonnet-5`. Avoid the short aliases (`opus`, `sonnet`,
> `haiku`) unless your Claude Code is up to date — an older version resolves
> them to models that have been retired, and the request fails with a 404.

---

## 3. What each part does

| Section | What it is for |
|---|---|
| **Team** | Your employees. Each card shows provider, model, role and live status: Idle, Working, Completed or Error. Failures show the full error on the card. |
| **Chain Mode** | Build a numbered sequence of steps, reorder them, save it for reuse, and run it. |
| **Manager Mode** | Appoint a manager, give one objective. It decides who works next, step by step, up to a configurable limit. |
| **Discussion Mode** | Two employees debate a topic for up to 6 rounds, then a chosen employee writes a structured summary. |
| **Collaboration Room** | Every message, live. Debates use a two-sided chat layout; other modes use a timeline. Includes **Stop Execution** and **Clear History**. |
| **Git & Pull Requests** | Repository status, branches, commits, changed files, diffs, Pull Requests, and the **PR Flow** and **PR Graph** diagrams. You can ask employees to review a change and compare their verdicts. |
| **Settings** | Providers, workspaces, allowed folders, and safety limits. |

---

## 4. Providers

| Provider | How it connects | Notes |
|---|---|---|
| **Claude Code** | Runs the `claude` command on your computer | Uses your existing subscription login. |
| **OpenAI Codex** | Runs the `codex` command on your computer | Uses your ChatGPT subscription login. Kept in its default **read-only sandbox**. |
| **LM Studio** | HTTP to `http://127.0.0.1:1234/v1` | Start the server inside LM Studio and load a **chat** model first. |
| **OpenRouter** | HTTP to `https://openrouter.ai/api/v1` | Needs an API key — see below. |

Model lists are fetched live wherever possible: LM Studio and OpenRouter from
their `/models` endpoints, and Codex from the model list Codex itself keeps up
to date on disk. There is always an **Enter model name manually** option.

### Adding your OpenRouter key

1. Copy `.env.example` to a new file named exactly `.env`.
2. Put your key after the `=` sign:
   ```
   OPENROUTER_API_KEY=sk-or-your-key-here
   ```
3. Restart the app.

The key is read **only** from `.env`. It is never written into settings, never
shown in the interface, never logged, and never sent to your browser — the app
only ever reports whether a key is present. `.env` is listed in `.gitignore`.

---

## 5. Safety

- **Your subscriptions, not API billing.** The app never sets
  `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. If it detects either one already set
  on your computer, it warns you loudly on startup and in the dashboard,
  because those could switch the CLI tools to pay-per-use billing.
- **Folder restriction.** Employees run only inside the workspace you select.
  Paths are resolved to their real location first, so `..` tricks and symbolic
  links cannot escape. Extra folders must be added by you in Settings.
- **Codex sandbox stays on.** The app only ever passes `--sandbox read-only`
  (Codex's own default) or `workspace-write`. The options that disable the
  sandbox or auto-approve actions are not used and are rejected if requested.
- **Git is read-only.** Only inspection commands run. There is no code in this
  project that can merge, push, commit, reset or delete anything.
- **Time limits.** Every step is capped (10 minutes maximum) and Manager Mode
  has a hard step limit, so nothing can loop forever.
- **Local only.** The server binds to `127.0.0.1` and the page uses a strict
  Content-Security-Policy.

---

## 6. Project layout

```
MultiAgentRoom/
├── package.json            Dependencies and the "npm start" command
├── .env.example            Template for your API key (copy to .env)
├── .gitignore              Keeps .env and your data out of Git
│
├── src/                    THE SERVER
│   ├── server.js             Startup, security headers, WebSocket
│   ├── config/
│   │   ├── paths.js          Where everything lives on disk
│   │   └── store.js          Saving/loading JSON data safely
│   ├── services/
│   │   ├── bus.js            Live events, run state, the Stop button
│   │   ├── detect.js         Finds the installed CLI tools
│   │   ├── workspace.js      The folder-restriction guard
│   │   ├── images.js         Finds and copies Codex-generated images
│   │   └── git.js            Git + Pull Requests (read-only)
│   ├── providers/            ONE FILE PER AI PROVIDER
│   │   ├── index.js          The registry - add new providers here
│   │   ├── runner.js         Runs a CLI safely (stdin, UTF-8, timeout)
│   │   ├── claudeCode.js     Claude Code
│   │   ├── codex.js          OpenAI Codex
│   │   └── openaiCompatible.js  LM Studio, OpenRouter, and future ones
│   ├── modes/                THE THREE WAYS OF WORKING
│   │   ├── executor.js       Runs one employee's task
│   │   ├── chain.js          Chain Mode
│   │   ├── manager.js        Manager Mode
│   │   └── discussion.js     Discussion Mode
│   └── routes/api.js         All the web addresses the dashboard calls
│
├── public/                 THE DASHBOARD (no build step)
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   └── diagram.js            Draws the PR Flow and PR Graph
│
├── scripts/                TESTS (see section 7)
├── data/                   Your saved data (created automatically)
└── output/                 Images copied out of Codex
```

---

## 7. Running the tests

The server must be running in another terminal first.

```
node scripts/test-harness.mjs setup          create a test workspace + employees
node scripts/test-harness.mjs status         show what is installed and usable
node scripts/test-harness.mjs chain          Test A - chain mode
node scripts/test-harness.mjs discussion     Test B - discussion mode
node scripts/test-harness.mjs manager        manager mode
node scripts/test-harness.mjs stop-test      the Stop button
node scripts/test-harness.mjs utf8           long + non-English prompts
node scripts/test-harness.mjs timeout        step time limit
node scripts/test-harness.mjs workspace      folder restriction
node scripts/test-harness.mjs git            Git and PR endpoints
node scripts/test-harness.mjs persistence    data saved on disk
node scripts/check-security.mjs              validation and key protection
node scripts/ui-check.mjs                    loads the dashboard in a browser
```

These drive the real HTTP API and the real AI tools — they are not simulations.

---

## 8. Adding another AI provider later

Most services (Groq, Together, Ollama, DeepSeek, Azure OpenAI…) speak the same
format as OpenAI, so adding one is two small edits:

1. In `src/config/store.js`, add its defaults next to the existing providers.
2. In `src/providers/index.js`, add one line to the registry:
   ```js
   groq: openaiCompatible.createProvider({ id: 'groq', label: 'Groq' }),
   ```

Model lists, streaming, the settings panel and connection testing then work
automatically. Full instructions, including how to add a non-standard provider,
are in the comment at the top of `src/providers/index.js`.

---

## 9. If something goes wrong

| Problem | What to do |
|---|---|
| "Please start your local LM Studio server." | Open LM Studio, load a **chat** model, and start its server. |
| A Claude step fails with a 404 about the model | You picked an alias. Edit the employee and choose a model from *Current models (recommended)*, or run `claude update`. |
| "not found on this computer" | Settings → paste the full path to the program, or press **Re-scan for installed tools**. |
| Pull Requests are not listed | Run `gh auth login` in a terminal, then press **Refresh**. Branch comparison works without it. |
| An employee is stuck showing an error | Press **Clear error** on its card. |
| Port already in use | See the note in section 1. |
