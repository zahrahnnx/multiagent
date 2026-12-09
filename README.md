# My Team

A local dashboard for managing several AI agents as if they were employees on a
team, and getting them to work together.

It reads your Git repositories too — commits, branches, changed files, diffs and
pull requests — so you can point the team at a real pull request and have two or
three of them review the same change independently.

Everything runs on your own computer. Nothing is uploaded anywhere, and the
server only listens on `127.0.0.1`, so it is not reachable from your network or
the internet.

![Two employees debating a design decision, with the team panel on the right](docs/screenshots/discussion.png)

---

## 1. What it does

**Three ways to put agents to work.** A fixed sequence, a manager who delegates,
or two agents arguing a decision out.

**One room per conversation.** A debate, a chain run and a code review each get
their own tab in the middle of the screen, so they never mix. Rooms survive a
restart — close the app mid-review and the verdicts are still there when you
come back.

**Mixed providers on one team.** A Claude Code employee, a Codex employee and a
local LM Studio employee can all work in the same run. Each card shows which
tool and model it is using.

**Read-only Git and pull requests.** Point the panel at any repository on disk,
browse commits, branches, changed files and diffs, then ask one or more
employees to review a pull request and compare their verdicts side by side.

**Rendered output.** Agents write Markdown, so the room renders headings,
tables, code blocks and Mermaid diagrams rather than showing a wall of
asterisks.

---

## 2. How to start it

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

## 3. First five minutes

1. **Settings → Workspaces.** Paste the full path of a project folder and press
   **Add**. This is the only folder your employees are allowed to work in.
2. **+ New employee.** Choose a provider, pick a model, give the employee a name
   and a role (for example *Test Engineer*). Add two or three.
3. Pick a mode from the tabs on the left and start it.
4. Watch it happen in the room in the middle.

![The new employee dialog, with the model list loaded live from the installed tool](docs/screenshots/employee.png)

The model list is fetched from the tool itself rather than hard-coded, so it
reflects what your installation can actually run today.

> **Choosing a Claude model:** pick one from the *Current models (recommended)*
> group, such as `claude-sonnet-5`. Avoid the short aliases (`opus`, `sonnet`,
> `haiku`) unless your Claude Code is up to date — an older version resolves
> them to models that have been retired, and the request fails with a 404.

---

## 4. The three panels

The screen is always split three ways: the **controls** on the left, the
**rooms** in the middle, and the **team** on the right. The team panel is a
drawer — hover to look, press the pin to keep it open.

| Section | What it is for |
|---|---|
| **Discussion** | Two employees debate a topic, each with a stance you set, for up to 6 rounds. A third employee can write the closing summary. |
| **Chain** | A numbered sequence of steps. Each employee's output is handed to the next. Chains can be saved and reloaded. |
| **Manager** | You give one objective; a manager employee decides who works next, one step at a time, up to a hard step limit. |
| **Git & PRs** | Repository status, commits, branches, changed files, diffs, pull requests, and AI review. |
| **History** | Every room, including earlier sessions. Click one to reopen it in the middle. |
| **Settings** | Providers, workspaces, allowed folders, GitHub sign-in and safety limits. |

### Chain Mode

![A saved three-step chain, with the finished run in the room beside it](docs/screenshots/chain.png)

Steps can be reordered and saved as a reusable workflow. The run appears in the
room as it happens, each message tagged with the provider, model and how long
the step took.

### Manager Mode

![A manager delegating a step, with the agent's answer rendered as a Mermaid diagram](docs/screenshots/manager.png)

The manager's reasoning is shown as well as its decision, so you can see *why*
it picked someone. Mermaid blocks in an agent's answer are rendered as
diagrams — the library is vendored locally, so no external request is made.

### Git & Pull Requests

![The Git panel showing repository status, working tree changes and branches](docs/screenshots/git.png)

The panel picks its own repository, independently of the workspace your
employees are working in — so you can review one project while the team works on
another. **Scan folder** lists every Git repository inside a parent directory,
and recently opened repositories are one click away.

Pull requests are fetched a page at a time, with GitHub doing the filtering and
searching, so opening the tab costs the same on a repository with 5,000 pull
requests as on one with 50.

### AI code review

![Two employees' reviews of the same pull request, shown side by side](docs/screenshots/review.png)

Pick a pull request or a branch, press **Request review**, and the employee
reads the diff and reports back. Ask several and their verdicts stack up next to
each other — useful precisely when they disagree.

A review room is keyed to the **change**, not the run: three employees reviewing
pull request #128 produce three runs but one room, so the verdicts can be read
against each other. Reviewing a different pull request is a separate room.

### History

![The history list, with every past room and the messages it contains](docs/screenshots/history.png)

Every room from every session, oldest first. **Clear all** empties the screen
without deleting the saved file — it records when you cleared and simply
declines to restore anything older.

---

## 5. Providers

| Provider | How it connects | Notes |
|---|---|---|
| **Claude Code** | Runs the `claude` command on your computer | Uses your existing subscription login. |
| **OpenAI Codex** | Runs the `codex` command on your computer | Uses your ChatGPT subscription login. Kept in its default **read-only sandbox**. |
| **LM Studio** | HTTP to `http://127.0.0.1:1234/v1` | Start the server inside LM Studio and load a **chat** model first. |
| **OpenRouter** | HTTP to `https://openrouter.ai/api/v1` | Needs an API key — see below. |

Model lists are fetched live wherever possible: LM Studio and OpenRouter from
their `/models` endpoints, and Codex from the model list Codex itself keeps up
to date on disk. There is always an **Enter model name manually** option.

Settings also shows which Claude account the Claude Code employees are signed in
as, so you can tell whose subscription a run is spending. It reads only the
profile section of `~/.claude.json` and never opens the credentials file.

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

### Signing in to GitHub

Pull requests need the GitHub CLI. Either run `gh auth login` in a terminal, or
paste a personal access token under **Settings → GitHub**. The token is handed
straight to `gh`, which stores it in your operating system's credential manager;
this app never saves, logs or displays it. A token needs the `repo` scope, plus
`read:org` for organisation repositories — if either is missing, the panel says
so rather than quietly hiding repositories.

---

## 6. Safety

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
- **Secrets stay out of the app.** The OpenRouter key lives in `.env` and the
  GitHub token lives in your OS credential store. Neither is written to
  `data/`, returned by the API, or written to the log.
- **Time limits.** Every step is capped (10 minutes maximum) and Manager Mode
  has a hard step limit, so nothing can loop forever.
- **Local only.** The server binds to `127.0.0.1` and the page uses a strict
  Content-Security-Policy. Mermaid is vendored into `public/vendor/`, so the
  dashboard makes no external requests at all.

---

## 7. Where things are saved

| What | Where | In Git? |
|---|---|---|
| Employees, workflows, workspaces, settings, room history | `data/*.json` | No |
| Server log, rotated at 50MB, 10 files kept | `logs/myteam.log` | No |
| Images copied out of Codex | `output/` | No |
| Your OpenRouter key | `.env` | No |

Three environment variables move things around if you need them to: `PORT`,
`DATA_DIR` and `LOG_DIR`. `LOG_LEVEL` (`DEBUG`, `INFO`, `WARN`, `ERROR`)
controls how much is written to the log.

---

## 8. Project layout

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
│   │   ├── accounts.js       Which account each CLI tool is signed in as
│   │   ├── logger.js         Rotating file log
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
│   ├── diagram.js            Draws the PR Flow and PR Graph
│   └── vendor/               Mermaid, vendored so nothing is fetched remotely
│
├── docs/screenshots/       The images in this README
├── scripts/                TESTS (see section 9)
├── data/                   Your saved data (created automatically)
├── logs/                   Server log (created automatically)
└── output/                 Images copied out of Codex
```

---

## 9. Running the tests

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

## 10. Adding another AI provider later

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

## 11. If something goes wrong

| Problem | What to do |
|---|---|
| "Please start your local LM Studio server." | Open LM Studio, load a **chat** model, and start its server. |
| A Claude step fails with a 404 about the model | You picked an alias. Edit the employee and choose a model from *Current models (recommended)*, or run `claude update`. |
| "not found on this computer" | Settings → paste the full path to the program, or press **Re-scan**. |
| Pull Requests are not listed | Sign in under **Settings → GitHub**, or run `gh auth login`. Branch comparison works without it. |
| Private repositories are missing from the list | Your token is missing the `repo` or `read:org` scope. Create a new one and paste it again. |
| An employee is stuck showing an error | Press **Clear error** on its card. |
| A run failed before anything appeared in the room | Check `logs/myteam.log` — pre-flight failures are recorded there. |
| Port already in use | See the note in section 2. |

---

## 12. Licence

Mermaid (`public/vendor/mermaid.min.js`) is bundled under the MIT licence and is
copyright its own authors.
