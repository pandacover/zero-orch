<img src="assets/icon.svg" width="64" height="64" alt="">

# zero

A recursive self-improving agent, built with the Claude Agent SDK, TypeScript
and Effect, on [singularity](https://github.com/pandacover/singularity)'s
procedural memory.

zero rewrites its own **genome**: the instructions, lessons and settings its
agents run with. A benchmark with hidden tests scores each version. A change
is kept only if it wins; zero commits it, and singularity stores it under
the improver session whose edits it holds. The next time zero improves
itself, singularity hands it the past improvement most like the one it's
about to make. Each improvement then starts from how earlier improvements were
made, not only from their scores.

## The loop

```
             ┌──────────────── genome/ (in git) ─────────────────┐
             │ solver.md   lessons.md   genome.json   improver.md │
             └───────┬───────────────────────────────▲───────────┘
                     │ runs with                     │ rewrites (incl. improver.md itself)
                     ▼                               │
  bench/ ──► solver sessions ──► hidden checks ──► scorecard ──► improver session ◄── singularity recall
                                                                     │                (past improvements)
                                          measure the child ◄────────┘
                                                 │
                         wins? ── yes ──► zero commits genome/ ──► singularity store (filed under the improver)
                                 └─ no ──► revert genome/, log to ledger
```

One generation (`src/Generation.ts`):

1. Start from a clean tree, so every change after this is the improver's.
2. Score the current genome on `bench/`, or reuse its score from the ledger.
3. `singularity recall` the past improvement most like this one.
4. Run the **improver**, an Agent SDK session in this repo. Its system prompt
   is `genome/improver.md`, which it may also rewrite; that is what makes the
   loop recursive. It gets the scorecard (failed checks, the solver's last
   words), the ledger of earlier attempts, and the recalled commit. It edits
   `genome/`, then runs `npm run typecheck` and `npm test`.
5. Guard: only `genome/` may change, and the new genome must parse.
6. Score the child. If it beats the parent (a higher score, or the same score
   for at least 15% less cost), zero commits `genome/` and runs `singularity
   store`. singularity files the commit under the improver's session, because
   that session's edits are the commit's lines, with its task and the checks
   it ran. If the child doesn't win, every file is put back.
7. Write the attempt to `.zero/ledger.jsonl`, whether it won or lost.

## Where singularity comes in

singularity stores a commit when an agent session made it and the last check
before it passed, and later recalls it for a similar task. zero uses that at
both levels:

| | recalls | stores |
|---|---|---|
| **improver** (zero on itself) | the past *self-improvement* most like this one | each accepted genome change, filed under the improver session that made the edit |
| **solver** (`zero solve` on your repos) | the past change in that repo most like the task | the solver's commit, after the repo's checks pass |

zero's sessions load no settings files, so singularity's own Claude Code hooks
don't run in them. zero runs the same hook script itself (`src/Singularity.ts`):
its task-start hook, so singularity decides what starts a task, adds its card of
check scripts, and lets its model pick the change if you chose one in
`singularity setup`; and its tool-call hook, so an agent that reads a stored
commit with `git show` or `git log` gets the commands that commit's session ran.
singularity's own results put most of its help there. Without an install in
`~/.singularity` (or `ZERO_SINGULARITY_HOOK`), zero falls back to `singularity
recall` at each task start.

Sessions whose work gets committed run with `persistSession: true` and `cwd`
set to the repo root: singularity finds a commit's session by its Claude Code
transcript, either the session that ran `git commit` or, when none did, the one
whose edits the commit adds.

## Commands

```sh
npm install
node src/cli.ts bench [--task intervals]           # score the current genome (no changes)
node src/cli.ts generation                         # one generation
node src/cli.ts evolve --generations 3 --budget-usd 25
node src/cli.ts solve "add a --json flag" --cwd ../some-repo
node src/cli.ts lineage                            # attempts, verdicts, what singularity stored
npm run typecheck && npm test                      # all offline: fake agent and memory layers
```

### Control plane

```sh
npm run app                   # the desktop app (Electron); runs zero's TypeScript as is, no build
```

A desktop chat app, instead of the CLI:

- **Projects:** folders on this machine. zero itself is the first one; add more
  with **+ Add project** by pasting a folder's path.
- **Threads:** conversations with Claude (through the Agent SDK) in a project.
  Text streams in a line at a time; each run of tool calls folds into one
  row that opens to show every call and its output. A call shows as soon as
  Claude starts writing it, not once it has (a long Write streams for many
  seconds), and its file or command as soon as that much has streamed. Under the message box,
  pick the model and effort (one menu, models grouped by provider) and what
  Claude may do without asking: **Ask first**, **Auto-edit** (edits in the
  project run freely), **Full access** (edits and commands run without
  asking) or **Read-only**. A change applies at once, even mid-turn. A
  command or edit that needs approval waits as a card in the thread:
  **Allow** / **Deny**, or `Y` / `N`.
- **singularity in every thread:** where a task starts in a git project (the
  thread's first request, and the first after a commit) it is handed the most
  similar past change there and the check scripts earlier sessions ran
  ("Recalled from memory"). Follow-ups get nothing, so they cost nothing. A turn
  that commits is stored for the next thread ("Stored in memory").
- **zero's genome in every thread:** threads get zero's evolved solver
  instructions and lessons, so what evolution learns reaches your work.
- **Evolution:** the lineage chart, Benchmark / Generation / Evolve runs with
  live output, and every attempt.
- **Settings:** Claude's model and effort, the default access, memory, and the
  genome toggle. Saved as you change them.

- **Git panel:** click a changed file to see its diff. **Commit all** commits
  everything; **Write message** has the small model that names threads write the
  message from the diff. It reads at most 12,000 characters of it; a small
  change cost $0.0006 with Haiku in testing.
- **Fetch, pull and auto-pull:** the Git panel's branch card has **Fetch**, and **Pull** when the
  branch is behind its upstream (a fast-forward only, never a merge or a rebase; refused while
  a thread works in that folder). **Pull automatically** fetches every few minutes while a
  thread is open and fast-forwards its branch when it is only behind and nothing is uncommitted.
  A branch that has diverged gets **Ask the agent to rebase** instead.
- **Pull request controls:** besides merge, ready/draft, comments and re-running checks, a pull
  request's **More…** menu edits its title and description, requests reviewers, updates its
  branch from the base and closes it. A closed one can be reopened, and a closed or merged one
  offers **New pull request** for the same branch.
- **Branches and worktrees from the composer:** the branch chip beside Attach opens a list of
  the branches (remote ones too), each with its last commit's age, how far it is ahead of or
  behind its upstream, and whether it is checked out in a worktree. Type to filter; Enter takes
  the first match. Picking a branch switches the thread's folder to it, unless a thread is
  working there; picking one that lives in another worktree moves the thread into that
  worktree. **New branch…** and **New worktree…** open a small form (typing a name nobody has
  yet offers to create it): a new branch from the base you pick, either in this folder or in a
  git worktree of its own under `~/.zero/worktrees/`, where the thread works from then on with
  a new session, and its Git panel follows. On a new thread's page, a switch or a new branch
  acts on the project folder at once, and a worktree is made (or joined) when you send.
- **A thread follows its agent's worktree and pull request:** when the agent makes a worktree
  itself (`git worktree add`, Claude Code's EnterWorktree) or edits, commits or pushes in
  another worktree of the repository, the thread follows it when the turn ends. Its branch
  chip, Git panel, `@` files and singularity's commits are about that worktree, while the session
  carries on where it runs. Reading the project folder to compare doesn't move it back. A pull
  request the agent opens with `gh pr create`, or the Git panel finds for the thread's branch,
  is linked to the thread: the sidebar shows its number after the title, coloured open, draft,
  merged or closed.
- **Every model Claude Code offers:** at startup zero asks Claude Code for its model list (a
  session that sends no message, so nothing is billed), and the model menu shows each one by
  name, with only the effort levels that model takes.
- **Threads that start threads:** a Claude thread's agent has four tools: `start_thread` (a
  task, optionally in a worktree of its own), `message_thread`, `wait_for_thread` and
  `list_threads`. A started thread may do no more than its starter (its access is capped), and
  threads nest two levels deep at most. Under **Ask first**, starting or messaging one waits for your
  approval; waiting and listing never do.
- **Linked threads you can see:** each start, message and wait is a card in the starter's thread
  linking to the other thread, with its reply once it's in. A started thread sits indented under its
  starter in the sidebar. Its header links back ("From …"), its messages say which thread's agent
  sent them, and a starter's header lists the threads it started.
- **zero for other agents (MCP):** any agent on this machine can use zero as you do through its MCP
  server (`src/app/Mcp.ts`): list and add projects, start threads (in a worktree if it likes),
  message them, wait for their replies, read them, stop them, answer their approvals, switch branches,
  use the Git panel's actions (commit, push, open and merge pull requests), change settings and run
  Evolution. Each tool goes through the same backend the page calls, and what the agent does shows in
  the window as it happens; a thread it starts says which agent started it. The server is MCP's
  Streamable HTTP at `http://127.0.0.1:8138/mcp` (on by default; **Settings → Agents (MCP)** turns it
  off or moves the port), with a bearer token kept in `~/.zero/mcp.json`; requests from browser pages
  or for other hosts are refused. `src/mcp.ts` is a stdio bridge for agents that start servers as a
  command: `claude mcp add --scope user zero-app -- node <zero>/src/mcp.ts`. It reads the port and
  token itself, and lists the tools even while zero is closed. Name it something other than `zero`:
  zero's own threads have tools by that name. A thread that loads it gets no shortcut: its calls
  are gated like any other tool's, so it can't approve its own requests without you.
- **Pinned threads** stay at the top of their project (the pin on a row's hover).
- **Quote** on a reply puts it (or the part you selected) in the composer as a
  `>` block, to answer it point by point.
- **Notifications:** when zero isn't the window in front, a finished turn, an
  error or a wait for approval shows a desktop notification; click it to go there.
- **Closing the window doesn't stop work:** while a thread's turn or an evolution
  run is going, zero keeps running in the background, with an icon in the tray
  and the same notifications, and quits once it all ends. Click the icon to open
  zero again; **Quit** in its menu stops what's running.
- **Remote access:** the same app from your phone or another computer, through
  Tailscale. You can start threads and carry on old ones, attach files and approve tool
  calls, all live, for as long as the desktop app runs. See below.

#### From your phone, over Tailscale

1. In zero: **Settings → Remote access**, turn on **Serve zero to your other
   devices**. It listens on `127.0.0.1:8137` only (the port is a setting).
2. Once, on this machine: **Set it up here** runs `tailscale serve --bg 8137`
   for you (or run it yourself). Tailscale Serve forwards
   `https://<this machine>.<tailnet>.ts.net/` to that port, over HTTPS, to
   devices on your tailnet only, and keeps doing so after restarts. The first
   time, Tailscale may ask you to turn HTTPS on for the tailnet: Settings links
   to the page, and shows the QR code once it's on.
3. With Tailscale on on the phone, **scan the QR code** Settings shows. It opens
   zero there, paired, in one step; the desktop says which device paired. No
   camera? Open the address and type the pairing code, or send yourself the
   **pairing link**. The browser stays paired. **New code** signs every paired
   device out.

An unpaired browser gets only the pairing page; wrong codes are limited to ten a
minute. API calls also need a header that no other site's page can send, so a
page elsewhere can't drive zero through a paired browser. When the phone sleeps
and wakes, the page fetches what it missed.

On a phone or tablet the page is made for fingers: add it to the home screen
and it opens full screen with zero's icon. Swipe from the left edge for the
sidebar (and back to close it), long-press a thread to pin or delete it, and
select words in a reply to quote them. Enter starts a new line (the arrow
sends), the keyboard never covers the composer, and the model picker opens as
a sheet.

Keys: `Ctrl+K` (`Cmd+K`) go to any thread, project or place, `Alt+N` new thread,
`Alt+G` Git panel, `?` every shortcut, `Enter` send (`Shift+Enter` new line), `@` a file,
`/` a command, `↑`/`↓` in an empty box bring back earlier prompts, `Esc` stop.

Threads, projects and settings live in `~/.zero` (`ZERO_HOME` to move them). Threads are in
SQLite (`zero.db`, through Node's built-in `node:sqlite`, so nothing native to build), with an FTS5
index the sidebar's search reads: a thread's messages, not just its title. Threads from before it
were `threads/*.json`: those files stay as they are, and each start brings in any that changed.
The backend (`src/app/Api.ts`) runs in Electron's main process. The page
reaches it only over IPC through `src/desktop/preload.cjs`, runs sandboxed with
no Node, and gets its files from the `zero://` scheme, so the window opens no
port. Remote access (`src/app/Remote.ts`, off by default) serves the same page
and backend over HTTP on 127.0.0.1; `ui/web.js` gives a browser the calls
the preload gives the window. Only one copy of the app runs at a time. Codex and Ollama providers exist
in `src/app/providers/` but are off: Codex's Windows sandbox asks for admin
elevation on every command.

### Installers and updates

Each [release](https://github.com/pandacover/zero-orch/releases) has the app for
Windows (x64 `.exe`), macOS on Apple silicon (`.dmg`) and Linux (x64 `.AppImage`
or `.deb`). It bundles Claude Code, so you only need to sign in to Claude
(`claude auth login`). Codex isn't bundled.

- **First open:** builds aren't signed yet. On macOS, open it once from
  System Settings → Privacy & Security → **Open Anyway**. On Windows, choose
  **More info → Run anyway**.
- **Updates:** the app checks GitHub for a newer release every five minutes,
  downloads it, and offers a restart (or installs it when you quit). An unsigned
  Mac build can't replace itself, so it offers the download page instead.
- **zero's own repo:** an installed app's files are read-only, so on first run it
  clones this repo into `~/.zero/zero` and runs `npm ci` there in the background.
  The "zero" project and Evolution use that clone. This needs `git`, Node and npm.

To release: bump `version` in `package.json`, then push a matching tag
(`git tag v0.2.0 && git push origin v0.2.0`). `.github/workflows/release.yml`
builds on all three OSes and publishes to the tag's release. Running it by hand
only builds, and keeps the installers as workflow artifacts. `npm run dist`
builds for the OS you're on. Optional secrets `MAC_CERT_P12_BASE64`,
`MAC_CERT_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and
`APPLE_TEAM_ID` sign and notarize the Mac build, which lets it update itself.

A generation refuses to start on a dirty tree: commit or stash first.
`evolve` runs each generation in a fresh process, so it always reads the
genome and code the last generation left. It stops at the budget, and stops on
the first generation that fails.

## Cost

Every default model is `claude-opus-5-5` (`genome/genome.json`). The improver
may change effort and turn limits, and cost counts against it. One real
benchmark task cost about $0.58. Expect roughly $3–4 for the six-task
benchmark, and $5–8 for a generation (child benchmark plus improver; the parent
is measured only once). Per-session caps are `maxBudgetUsd` $2 per solver task,
$5 per improver, and $10 per `solve`.

## Safety

- Every tool call Claude Code would ask permission for goes through
  `src/Policy.ts`, which decides in code. The improver can write only
  `genome/`. A shell command that could change anything must be on an
  allowlist (checks, read-only git, singularity), and chained, piped or
  redirected ones are denied. It can't `git add` or commit at all. (Claude
  Code itself runs commands it recognizes as read-only, such as `ls`, `cat`
  or `git log`, without asking, even chained; dogfooding showed the improver
  doing this freely. They can't write, and the next guard checks anyway.)
- After the session, git independently checks which files changed. Anything
  outside `genome/` is reverted without being measured.
- The benchmark and the judge (`bench/`, `src/Fitness.ts`) sit outside the
  genome, so the improver can't edit the test it is graded on.
- The solver can't go looking for the hidden tests. Its workspaces live in the
  OS temp dir, outside this repo; its reads stay inside its workspace; and a
  genome that mentions `check.mjs`, `bench/`, `.zero/` or this repo's path
  is rejected without being measured.
- Sessions load no settings files (`settingSources: []`) and get only
  Read/Glob/Grep/Edit/Write/Bash: no web, no subagents.
- The solver may run `node`, which can execute anything. The policy limits what
  the model reaches for, but it isn't a sandbox.

## Layout

```
genome/            what zero may rewrite (solver.md, lessons.md, improver.md, genome.json)
bench/<task>/      task.md, optional files/, hidden check.mjs   (bench/_lib: the check harness)
src/Claude.ts      Agent service: query() as an Effect Stream, abort on interrupt
src/Singularity.ts Memory service: recall / store / changes via the singularity CLI
src/Policy.ts      per-session tool permissions
src/Bench.ts       fitness: solver sessions + hidden checks → scorecard
src/Fitness.ts     the accept/reject rule
src/Generation.ts  one generation
src/Solve.ts       the evolved solver on a real repo
src/app/           the control plane's backend: Api, threads, store, providers, Remote (ui/ is the page)
src/desktop/       the Electron shell: main.ts (window, IPC, zero:// files), preload.cjs,
                   Workspace.ts (zero's repo for an installed app), Updates.ts
src/cli.ts         effect/cli commands
test/              offline tests with fake Agent and Memory layers
```

## Next steps

- **Source scope:** let the improver edit `src/` too (except the judge). Gate
  it on typecheck and tests, and run the benchmark in a child process so the
  new code is what gets measured. `evolve` already runs each generation in a
  fresh process.
- **Noise:** each task runs once, so small score differences may be luck. A
  `--reps` flag and re-measuring the parent would make the accept rule
  stricter.
- **Held-out tasks:** keep some benchmark tasks out of the improver's
  scorecard, and report them separately to catch overfitting.
