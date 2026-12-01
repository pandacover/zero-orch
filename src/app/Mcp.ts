/**
 * zero for other agents: an MCP server whose tools do what a person does in zero's window. List and
 * add projects; start threads, message them, wait for their replies, read them, stop them; answer
 * their approvals; switch branches and worktrees; look at a thread's git and commit, push or open a
 * pull request; change settings; run Evolution.
 *
 * Every tool goes through the same backend the page calls (src/app/Api.ts), so an agent can do no
 * more than the page can, and everything it does shows in the window as it happens. A thread an
 * agent starts remembers it (origin `agent`, the client's own name).
 *
 * Transport: MCP's Streamable HTTP, stateless, at http://127.0.0.1:<port>/mcp, on while the app runs
 * and Settings › Agents keeps it on. Each request needs `Authorization: Bearer <token>`; the token and
 * port are kept in `<home>/mcp.json`. A request from a browser page (an Origin header) or for another
 * host (DNS rebinding) is refused. For agents that start MCP servers as commands, src/mcp.ts is a
 * stdio bridge to the same endpoint.
 *
 * This module imports nothing heavy (only Node and types), so the bridge can read `TOOLS` from it.
 */
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { basename, isAbsolute, resolve } from "node:path"
import type { Api, Reply } from "./Api.ts"
import type { Item, Origin, Project, Settings, Thread, ThreadMeta } from "./Model.ts"

// ---------------------------------------------------------------- the tools

type Schema = Record<string, unknown>
export interface ToolDef {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: Schema
  readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean; readonly idempotentHint?: boolean; readonly openWorldHint?: boolean }
}

const str = (description: string, extra: Schema = {}): Schema => ({ type: "string", description, ...extra })
const bool = (description: string): Schema => ({ type: "boolean", description })
const int = (description: string, min?: number, max?: number): Schema => ({ type: "integer", description, ...(min !== undefined ? { minimum: min } : {}), ...(max !== undefined ? { maximum: max } : {}) })
const obj = (properties: Record<string, Schema>, required: ReadonlyArray<string> = []): Schema => ({ type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false })

const ACCESS = str("What the thread's agent may do without asking: ask (asks before edits and commands), auto-edit (edits in the project freely), full-access (everything), read-only.", { enum: ["ask", "auto-edit", "full-access", "read-only"] })
const THREAD = str("The thread's id (t_…), from list_threads or start_thread.")
const PROJECT = str("The project: its id, its name, or its folder's path. list_projects names them.")
const WAIT = bool("Wait for the thread to finish its turn (or to need an approval), and return its reply.")
const TIMEOUT = int("How long to wait, in seconds (default 300). On timeout, call wait_for_thread again.", 5, 3600)
const FILES = { type: "array", items: { type: "string" }, description: "Files on this machine to attach to the message, as absolute paths. The agent gets each one's name and path." }
const TARGET = { threadId: str("A thread: act on the folder it works in (its worktree, if it has one)."), project: str("Or a project: act on its own folder (id, name or path).") }

export const TOOLS: ReadonlyArray<ToolDef> = [
  {
    name: "list_projects", title: "List projects",
    description: "The projects in zero: folders on this machine that threads work in. Each with its id, name, path and how many threads it has.",
    inputSchema: obj({}), annotations: { readOnlyHint: true }
  },
  {
    name: "add_project", title: "Add a project",
    description: "Add a folder on this machine as a project, as + Add project does.",
    inputSchema: obj({
      path: str("The folder's absolute path."),
      name: str("A name for it; the folder's name if not given."),
      create: bool("Make the folder if it doesn't exist."),
      git: bool("Run git init in it, if it isn't a repository yet.")
    }, ["path"])
  },
  {
    name: "list_threads", title: "List threads",
    description: "zero's threads, newest first: id, title, project, whether it's working or waiting for an approval, how its last turn ended, model and access, branch and pull request. Settled threads (done with) are left out unless asked for.",
    inputSchema: obj({
      project: str("Only this project's threads (id, name or path)."),
      query: str("Only threads whose title or messages match these words (the sidebar's search)."),
      includeSettled: bool("Include settled threads too."),
      limit: int("At most this many (default 30).", 1, 500)
    }), annotations: { readOnlyHint: true }
  },
  {
    name: "read_thread", title: "Read a thread",
    description: "A thread's conversation as text: the messages, the agent's replies, its tool calls (outputs shortened unless full is set), approvals and how each turn ended. With its settings, branch and any approval waiting.",
    inputSchema: obj({
      threadId: THREAD,
      last: int("Only the last this many entries (default 60; 0 for all).", 0),
      full: bool("Show tool calls' whole outputs and diffs, not the first lines.")
    }, ["threadId"]), annotations: { readOnlyHint: true }
  },
  {
    name: "start_thread", title: "Start a thread",
    description: "Start a new thread in a project with a first message, as the New thread page does: a Claude agent works on it in the project's folder (or a git worktree of its own). It runs on its own; set wait to get its reply, or call wait_for_thread later. While it works it may stop to ask for an approval: wait returns then, and answer_approval answers it.",
    inputSchema: obj({
      project: PROJECT,
      message: str("The first message: the task, complete in itself."),
      title: str("A title for the sidebar; a small model names it from the message if not given."),
      model: str("A model id (list_models names them); the settings' default if not given."),
      provider: str("claude, codex or ollama; the settings' default if not given.", { enum: ["claude", "codex", "ollama"] }),
      effort: str("How hard the model thinks: low, medium, high, xhigh or max for Claude."),
      access: ACCESS,
      worktree: obj({
        branch: str("The new branch's name; one is made up if not given."),
        base: str("The branch it starts from; the repository's default if not given."),
        join: str("Instead: an existing branch whose worktree the thread works in.")
      }),
      files: FILES,
      wait: WAIT,
      timeoutSeconds: TIMEOUT
    }, ["project", "message"])
  },
  {
    name: "send_message", title: "Send a message",
    description: "Send a thread a message, as its composer does. If it's working, the message waits and runs when the turn ends. Starts with / for its session's slash commands (/compact).",
    inputSchema: obj({
      threadId: THREAD,
      message: str("The message."),
      files: FILES,
      compactFirst: bool("Compact the session's context before this message, when it's filling or the thread sat idle an hour."),
      wait: WAIT,
      timeoutSeconds: TIMEOUT
    }, ["threadId", "message"])
  },
  {
    name: "wait_for_thread", title: "Wait for a thread",
    description: "Wait until a thread finishes its turn and return its reply; or return early when it stops to ask for an approval (answer it with answer_approval, then wait again).",
    inputSchema: obj({ threadId: THREAD, timeoutSeconds: TIMEOUT }, ["threadId"]), annotations: { readOnlyHint: true }
  },
  {
    name: "stop_thread", title: "Stop a thread",
    description: "Stop a thread's running turn, as Esc does. Messages waiting for the turn to end run next.",
    inputSchema: obj({ threadId: THREAD }, ["threadId"])
  },
  {
    name: "list_approvals", title: "List approvals",
    description: "The tool calls waiting for an approval (Allow / Deny cards): in one thread, or every working thread.",
    inputSchema: obj({ threadId: str("Only this thread's.") }), annotations: { readOnlyHint: true }
  },
  {
    name: "answer_approval", title: "Answer an approval",
    description: "Allow or deny a tool call a thread's agent is waiting on, as the card's buttons do. always allows the same call for the rest of the thread.",
    inputSchema: obj({
      threadId: THREAD,
      approvalId: str("The approval's id (ask_…), from list_approvals, wait_for_thread or read_thread."),
      allow: bool("true to allow it, false to deny it."),
      always: bool("Allow this same call for the rest of the thread.")
    }, ["threadId", "approvalId", "allow"])
  },
  {
    name: "update_thread", title: "Change a thread",
    description: "Rename a thread, pin it, settle it (done with, out of the inbox) or bring it back, or change its model, provider, effort or access. A change of access applies at once, even mid-turn.",
    inputSchema: obj({
      threadId: THREAD,
      title: str("A new title."),
      pinned: bool("Keep it at the top of its project."),
      settled: bool("true: done with it for now; false: back in the inbox."),
      seen: bool("Mark its last turn as seen."),
      model: str("A model id."),
      provider: str("claude, codex or ollama (a new provider starts a new session).", { enum: ["claude", "codex", "ollama"] }),
      effort: str("An effort level; \"\" follows the settings."),
      access: ACCESS
    }, ["threadId"])
  },
  {
    name: "delete_thread", title: "Delete a thread",
    description: "Delete a thread and its attachments, stopping it if it works. This can't be undone.",
    inputSchema: obj({ threadId: THREAD }, ["threadId"]), annotations: { destructiveHint: true }
  },
  {
    name: "list_models", title: "List models and providers",
    description: "The providers (Claude, Codex, Ollama): whether each is on and ready, its models and effort levels; and the plan's usage limits as last reported.",
    inputSchema: obj({}), annotations: { readOnlyHint: true }
  },
  {
    name: "git_status", title: "Git status",
    description: "What the Git panel shows for a thread: its branch, upstream, ahead/behind, uncommitted changes, its commits, and its pull request with checks and reviews.",
    inputSchema: obj({ threadId: THREAD }, ["threadId"]), annotations: { readOnlyHint: true }
  },
  {
    name: "git_diff", title: "Diff a file",
    description: "One uncommitted file's diff in a thread's folder.",
    inputSchema: obj({ threadId: THREAD, path: str("The file, as git_status lists it.") }, ["threadId", "path"]), annotations: { readOnlyHint: true }
  },
  {
    name: "git_action", title: "Git and pull request actions",
    description: [
      "Do what the Git panel's buttons do, in a thread's folder. action, and what it takes:",
      "commit {message} commits everything uncommitted (write_message: true has the small model write the message);",
      "push {branch}; fetch; pull (fast-forward only); create {branch, base?, title, body?, draft?} pushes and opens a pull request;",
      "merge {number, method: squash|merge|rebase, deleteBranch?}; ready {number, draft?}; comment {number, body};",
      "close {number, comment?}; reopen {number}; edit {number, title, body?}; update {number, rebase?} updates it from its base;",
      "reviewers {number, reviewers: [names]}; rerun {runId} re-runs a check's failed jobs."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        threadId: THREAD,
        action: str("Which action.", { enum: ["commit", "push", "fetch", "pull", "create", "merge", "ready", "comment", "close", "reopen", "edit", "update", "reviewers", "rerun"] }),
        write_message: bool("commit only: have the small model write the message from the diff (message is then not needed).")
      },
      required: ["threadId", "action"],
      additionalProperties: true
    }
  },
  {
    name: "list_branches", title: "List branches",
    description: "The branches, local and remote, of a thread's folder or a project's: which is checked out, each one's upstream, ahead/behind and age, and which live in another worktree.",
    inputSchema: obj(TARGET), annotations: { readOnlyHint: true }
  },
  {
    name: "switch_branch", title: "Switch or create a branch",
    description: "Switch a thread's folder (or a project's) to a branch, or create one, as the composer's branch menu does. Refused while a thread works there.",
    inputSchema: obj({ ...TARGET, branch: str("The branch (origin/x for a remote one)."), create: bool("Create it as a new branch."), base: str("With create: the branch it starts from.") }, ["branch"])
  },
  {
    name: "move_to_worktree", title: "Move a thread to a worktree",
    description: "Move a thread into a git worktree of its own on a new branch, into the worktree where a branch is checked out (join), or back to the project's folder (leave). The thread starts a new session there; its messages stay.",
    inputSchema: obj({ threadId: THREAD, branch: str("The new branch's name."), base: str("The branch it starts from."), join: str("An existing branch whose worktree to move into."), leave: bool("Back to the project's own folder.") }, ["threadId"])
  },
  {
    name: "get_settings", title: "Read settings",
    description: "zero's settings: default provider, model, effort and access for new threads; memory (singularity), genome, titles, remote access and this MCP server.",
    inputSchema: obj({}), annotations: { readOnlyHint: true }
  },
  {
    name: "update_settings", title: "Change settings",
    description: "Change some of zero's settings, as Settings does: give only what changes, nested as get_settings shows it, e.g. {\"claude\": {\"effort\": \"max\"}, \"defaultAccess\": \"auto-edit\"}.",
    inputSchema: obj({ changes: { type: "object", description: "The settings to change, nested as get_settings shows them." } }, ["changes"])
  },
  {
    name: "evolution_status", title: "Evolution status",
    description: "zero's Evolution: the current genome, benchmark tasks, scores, past attempts, money spent, and the run going now with its last lines of output.",
    inputSchema: obj({ logLines: int("How many of the run's last output lines (default 40).", 0, 3000) }), annotations: { readOnlyHint: true }
  },
  {
    name: "run_evolution", title: "Run Evolution",
    description: "Start a Benchmark (score the genome), a Generation (one self-improvement attempt) or Evolve (several, up to a budget). These spend money on model calls. One run at a time.",
    inputSchema: obj({
      kind: str("bench, generation or evolve.", { enum: ["bench", "generation", "evolve"] }),
      tasks: { type: "array", items: { type: "string" }, description: "Only these benchmark tasks (evolution_status names them); all if not given." },
      generations: int("evolve: how many generations (default 3).", 1, 50),
      budgetUsd: { type: "number", description: "evolve: stop at this many dollars (default 25)." },
      reps: int("How many times each task runs (default 1).", 1, 5)
    }, ["kind"])
  },
  {
    name: "stop_evolution", title: "Stop Evolution",
    description: "Stop the Evolution run going now.",
    inputSchema: obj({})
  }
]

export const INSTRUCTIONS = [
  "zero is a desktop app for running Claude agents in threads, one conversation per task, in projects (folders on this machine).",
  "These tools use zero as its person would: start a thread with start_thread (wait: true to get its reply), follow up with send_message,",
  "read any thread with read_thread. A thread under 'ask' access stops to ask before edits and commands: wait_for_thread returns then,",
  "and answer_approval allows or denies the call. Everything you do shows in zero's window, and the person can step in at any time.",
  "Threads keep working when you disconnect. git_status and git_action do what the Git panel does."
].join(" ")

export const SERVER_INFO = { name: "zero", title: "zero", version: "0.1.0" }
export const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"]

export const initializeResult = (asked: unknown) => ({
  protocolVersion: typeof asked === "string" && PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
  capabilities: { tools: { listChanged: false } },
  serverInfo: SERVER_INFO,
  instructions: INSTRUCTIONS
})

// ---------------------------------------------------------------- what the tools do

/** A tool's answer: text, or text that says why it couldn't. */
interface ToolResult { content: Array<{ type: "text"; text: string }>; isError?: boolean }
const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] })
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true })
class ToolError extends Error {}

const DEFAULT_WAIT_S = 300
const OUTPUT_LINES = 12
const REPLY_MAX = 24_000

const errorOf = (r: Reply) => String((r.body as { error?: unknown } | null)?.error ?? `status ${r.status}`)
const json = (x: unknown) => JSON.stringify(x, null, 2)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more characters)` : s)
const lines = (s: string, n: number) => {
  const all = s.split("\n")
  return all.length > n ? `${all.slice(0, n).join("\n")}\n… (${all.length - n} more lines)` : s
}
const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000)
  return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 129600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`
}
const samePath = (a: string, b: string) => resolve(a).replace(/[\\/]+$/, "").toLowerCase() === resolve(b).replace(/[\\/]+$/, "").toLowerCase()

/** What a thread said after the last message it was sent, and how that turn ended. */
export const replyOf = (t: Thread): { text: string; outcome: string; error: string } => {
  let from = -1
  for (let i = t.items.length - 1; i >= 0; i--) if (t.items[i]!.kind === "user") { from = i; break }
  const after = t.items.slice(from + 1)
  const said = after.flatMap((i) => (i.kind === "assistant" ? [i.text.trim()] : [])).filter(Boolean).join("\n\n")
  const end = after.findLast((i) => i.kind === "turn")
  return { text: said.length > REPLY_MAX ? `…${said.slice(-REPLY_MAX)}` : said, outcome: end?.kind === "turn" ? end.outcome : "", error: end?.kind === "turn" ? end.error : "" }
}

const pendingOf = (t: Thread) => t.items.filter((i): i is Item & { kind: "permission" } => i.kind === "permission" && i.state === "pending")
const turnsOf = (t: Thread) => t.items.reduce((n, i) => n + (i.kind === "turn" ? 1 : 0), 0)
const approvalLine = (t: Pick<Thread, "id" | "title">, p: Item & { kind: "permission" }) => `- ${p.id} in ${t.id} ("${t.title}"): ${p.tool} ${p.detail}`.trimEnd()

/** One entry of a thread, as text. */
export const itemText = (i: Item, full: boolean): string => {
  switch (i.kind) {
    case "user": {
      const who = i.from ? `Message from thread ${i.from.threadId} ("${i.from.title}")` : "Message"
      const files = i.attachments?.length ? `\n(files: ${i.attachments.map((a) => a.path).join(", ")})` : ""
      return `### ${who} · ${i.at}\n${i.text}${files}`
    }
    case "assistant":
      return `### Agent\n${i.text.trim()}`
    case "tool": {
      const out = i.output.trim()
      const body = full ? [out, i.diff ? `diff:\n${i.diff}` : ""].filter(Boolean).join("\n") : lines(clip(out, 2000), OUTPUT_LINES)
      return `[tool ${i.name}${i.detail ? `: ${i.detail}` : ""} · ${i.status}]${body ? `\n${body}` : ""}`
    }
    case "permission":
      return `[approval ${i.id} · ${i.state}${i.always ? " (always)" : ""}: ${i.tool} ${i.detail}]`.replace(/ \]$/, "]")
    case "memory":
      return `[memory ${i.action}${i.commit ? ` ${i.commit.slice(0, 10)}` : ""}: ${i.title}]`
    case "compact":
      return `[context compacted (${i.trigger}) · ${i.state}${i.error ? `: ${i.error}` : ""}]`
    case "followup":
      return `[zero sent the agent on after a failed call: ${i.reason}]`
    case "link":
      return `[${i.action} thread ${i.threadId} ("${i.title}") · ${i.state}]`
    case "turn": {
      const cost = i.costUsd !== null ? `, $${i.costUsd.toFixed(2)}` : ""
      return `[turn ${i.outcome} · ${i.model} · ${Math.round(i.durationMs / 1000)}s${cost}${i.error ? ` · ${i.error}` : ""}]`
    }
  }
}

/** The tools, run against the backend. `origin`: who's calling, kept on threads it starts. */
export const makeTools = (api: Api) => {
  /** The turn count a thread must reach before a wait is over: set when this server sends it a message. */
  const targets = new Map<string, number>()

  const call = async (method: string, path: string, body?: unknown, origin?: Origin) => {
    const r = await api.call(method, path, body, origin)
    if (r.status >= 400) throw new ToolError(errorOf(r))
    return r.body
  }
  const bootstrap = () => call("GET", "bootstrap") as Promise<{ settings: Settings; projects: Array<Project>; threads: Array<ThreadMeta>; providers: Record<string, unknown>; limits: unknown; home: string; zeroRoot: string }>
  const thread = (id: unknown) => {
    if (typeof id !== "string" || !/^[\w-]+$/.test(id)) throw new ToolError("give a threadId (t_…); list_threads names them")
    return call("GET", `threads/${id}`) as Promise<Thread>
  }
  const projectOf = async (wanted: unknown): Promise<Project> => {
    if (typeof wanted !== "string" || !wanted.trim()) throw new ToolError("name a project: its id, name or path (list_projects names them)")
    const w = wanted.trim()
    const { projects } = await bootstrap()
    const found = projects.find((p) => p.id === w)
      ?? projects.find((p) => p.name.toLowerCase() === w.toLowerCase())
      ?? (isAbsolute(w) ? projects.find((p) => samePath(p.path, w)) : undefined)
    if (!found) throw new ToolError(`no project "${w}". Projects: ${projects.map((p) => `${p.name} (${p.id})`).join(", ") || "none yet"}; add_project adds one`)
    return found
  }

  /** The message's text with each file uploaded and marked where the page would mark it. */
  const withFiles = (text: string, files: unknown): string => {
    if (files === undefined) return text
    if (!Array.isArray(files) || !files.every((f) => typeof f === "string")) throw new ToolError("files: a list of absolute paths")
    const marks: Array<string> = []
    for (const f of files as Array<string>) {
      if (!isAbsolute(f)) throw new ToolError(`${f}: give an absolute path`)
      if (!statSync(f, { throwIfNoEntry: false })?.isFile()) throw new ToolError(`${f}: no such file`)
      const up = api.upload(basename(f), "application/octet-stream", readFileSync(f))
      if (up.status >= 400) throw new ToolError(`${f}: ${errorOf(up)}`)
      marks.push(`{{att:${(up.body as { id: string }).id}}}`)
    }
    return [text, marks.join(" ")].filter(Boolean).join("\n\n")
  }

  /**
   * Until the thread's turn is over (idle, nothing waiting, past the turn this server asked for), it
   * needs an approval, the time runs out, or the thread is gone. Events wake it; a poll backs them up.
   */
  const waitFor = async (id: string, seconds: number | undefined, signal?: AbortSignal): Promise<string> => {
    const s = Math.min(3600, Math.max(5, Math.round(seconds ?? DEFAULT_WAIT_S)))
    const deadline = Date.now() + s * 1000
    type Seen = { how: "idle" | "ask" | "gone"; t?: Thread }
    const look = async (): Promise<Seen | undefined> => {
      const r = await api.call("GET", `threads/${id}`)
      if (r.status === 404) return { how: "gone" }
      const t = r.body as Thread
      if (pendingOf(t).length) return { how: "ask", t }
      const over = t.status === "idle" && !t.waiting?.length && !t.queued && turnsOf(t) >= (targets.get(id) ?? 0)
      return over ? { how: "idle", t } : undefined
    }
    const seen = await new Promise<Seen | undefined>((done) => {
      let finished = false
      let looking = false
      let again = false
      const finish = (x: Seen | undefined) => {
        if (finished) return
        finished = true
        clearInterval(poll)
        clearTimeout(timer)
        off()
        signal?.removeEventListener("abort", onAbort)
        done(x)
      }
      const check = async () => {
        if (finished) return
        if (looking) { again = true; return }
        looking = true
        try {
          let x = await look()
          // A turn ending hands over to the messages that waited for it in a moment: look twice before calling it over.
          if (x?.how === "idle") {
            await new Promise((r) => setTimeout(r, 300))
            x = await look()
          }
          if (x) finish(x)
        } finally {
          looking = false
          if (again) { again = false; void check() }
        }
      }
      const off = api.subscribe((event, data) => {
        if (event === "delta") return
        const d = data as { threadId?: string; id?: string } | null
        if (event === "threads" || d?.threadId === id || d?.id === id) void check()
      })
      const poll = setInterval(() => void check(), 2000)
      const timer = setTimeout(() => finish(undefined), Math.max(0, deadline - Date.now()))
      const onAbort = () => finish(undefined)
      signal?.addEventListener("abort", onAbort, { once: true })
      void check()
    })
    if (!seen) {
      const t = await thread(id).catch(() => undefined)
      return `Thread ${id}${t ? ` ("${t.title}")` : ""} is still working after ${s}s. Call wait_for_thread again to keep waiting.`
    }
    if (seen.how === "gone") throw new ToolError(`thread ${id} was deleted`)
    const t = seen.t!
    if (seen.how === "ask") {
      return [
        `Thread ${id} ("${t.title}") is waiting for an approval:`,
        ...pendingOf(t).map((p) => approvalLine(t, p)),
        "Answer with answer_approval, then call wait_for_thread again."
      ].join("\n")
    }
    targets.delete(id)
    const r = replyOf(t)
    const ended = r.outcome === "failed" ? ` (its turn failed${r.error ? `: ${r.error}` : ""})` : r.outcome === "stopped" ? " (its turn was stopped)" : ""
    return [`Thread ${id} ("${t.title}") finished its turn${ended}.`, r.text ? `Its reply:\n\n${r.text}` : "It said nothing."].join("\n\n")
  }

  /** Send a thread a message: it runs now, or after the running turn. Returns whether it was queued. */
  const send = async (t: Thread, text: string, compact: boolean) => {
    const before = turnsOf(t)
    const r = await call("POST", `threads/${t.id}/messages`, { text, ...(compact ? { compact: true } : {}) }) as { queued?: boolean }
    // Queued: the running turn ends first, then the one for this message.
    targets.set(t.id, before + (r.queued ? 2 : 1))
    return r.queued === true
  }

  const threadLine = (m: ThreadMeta, projects: ReadonlyArray<Project>, asks: number) => {
    const project = projects.find((p) => p.id === m.projectId)?.name ?? "?"
    const state = asks ? `waiting for ${asks === 1 ? "an approval" : `${asks} approvals`}` : m.status === "running" ? "working" : `idle${m.ended ? `, last turn ${m.ended}` : ""}${m.unseen ? " (unseen)" : ""}`
    const bits = [
      `project ${project}`, state, `${m.provider}/${m.model}`, `access ${m.access}`,
      m.branch ? `branch ${m.branch}` : "", m.cwd ? `worktree ${m.cwd}` : "",
      m.pr ? `PR #${m.pr.number} ${m.pr.state}` : "", m.waiting?.length ? `${m.waiting.length} message(s) waiting` : "",
      m.pinned ? "pinned" : "", m.settled ? "settled" : "", m.parentId ? `started by ${m.parentId}` : "",
      m.origin ? `from ${m.origin.device} (${m.origin.kind})` : "", `updated ${ago(m.updatedAt)}`
    ].filter(Boolean)
    return `- ${m.id} "${m.title}": ${bits.join(" · ")}`
  }

  /** The folder a git tool acts on, as the API's path: a thread's, or a project's. */
  const targetOf = async (a: Record<string, unknown>) => {
    if (typeof a["threadId"] === "string") return `threads/${(await thread(a["threadId"])).id}`
    if (typeof a["project"] === "string") return `projects/${(await projectOf(a["project"])).id}`
    throw new ToolError("give a threadId or a project")
  }

  const run = async (name: string, a: Record<string, unknown>, origin: Origin, signal?: AbortSignal): Promise<string> => {
    switch (name) {
      case "list_projects": {
        const { projects, threads } = await bootstrap()
        if (!projects.length) return "No projects yet: add_project adds one."
        return projects.map((p) => `- ${p.id} "${p.name}": ${p.path} · ${threads.filter((t) => t.projectId === p.id).length} threads`).join("\n")
      }
      case "add_project": {
        const p = await call("POST", "projects", { path: a["path"], name: a["name"], create: a["create"] === true, git: a["git"] === true }) as Project & { git?: unknown }
        return `Added project ${p.id} "${p.name}" at ${p.path}${p.git ? ` (git: ${typeof p.git === "string" ? p.git : json(p.git)})` : ""}.`
      }
      case "list_threads": {
        const { projects, threads } = await bootstrap()
        const only = a["project"] !== undefined ? await projectOf(a["project"]) : undefined
        let metas: ReadonlyArray<ThreadMeta> = threads
        if (typeof a["query"] === "string" && a["query"].trim()) {
          const hits = await call("GET", `search/${encodeURIComponent(a["query"].trim())}`) as ReadonlyArray<{ id?: string; threadId?: string }>
          const ids = hits.map((h) => h.threadId ?? h.id)
          metas = ids.flatMap((id) => threads.filter((t) => t.id === id))
        } else metas = [...threads].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))
        metas = metas.filter((m) => (!only || m.projectId === only.id) && (a["includeSettled"] === true || m.settled !== true || m.status === "running"))
        const limit = typeof a["limit"] === "number" ? a["limit"] : 30
        const shown = metas.slice(0, limit)
        if (!shown.length) return "No threads match."
        const rows = await Promise.all(shown.map(async (m) => {
          const asks = m.status === "running" ? pendingOf(await thread(m.id)).length : 0
          return threadLine(m, projects, asks)
        }))
        return [...rows, metas.length > shown.length ? `(${metas.length - shown.length} more; raise limit to see them)` : ""].filter(Boolean).join("\n")
      }
      case "read_thread": {
        const t = await thread(a["threadId"])
        const { projects } = await bootstrap()
        const last = typeof a["last"] === "number" ? a["last"] : 60
        const items = last > 0 ? t.items.slice(-last) : t.items
        const asks = pendingOf(t)
        const head = [
          `# ${t.title}`,
          threadLine(t, projects, asks.length).slice(2),
          t.waiting?.length ? `Waiting to run after this turn:\n${t.waiting.map((w) => `- ${w.text}`).join("\n")}` : "",
          items.length < t.items.length ? `(${t.items.length - items.length} earlier entries left out; last: 0 shows all)` : ""
        ].filter(Boolean).join("\n")
        const tail = asks.length ? `Waiting for an approval:\n${asks.map((p) => approvalLine(t, p)).join("\n")}` : ""
        return [head, ...items.map((i) => itemText(i, a["full"] === true)), tail].filter(Boolean).join("\n\n")
      }
      case "start_thread": {
        const project = await projectOf(a["project"])
        const message = typeof a["message"] === "string" ? a["message"].trim() : ""
        if (!message) throw new ToolError("give the thread its first message")
        const text = withFiles(message, a["files"])
        const w = a["worktree"]
        const t = await call("POST", "threads", {
          projectId: project.id,
          ...(a["provider"] ? { provider: a["provider"] } : {}),
          ...(a["model"] ? { model: a["model"] } : {}),
          ...(a["effort"] ? { effort: a["effort"] } : {}),
          ...(a["access"] ? { access: a["access"] } : {}),
          ...(w && typeof w === "object" ? { worktree: w } : {})
        }, origin) as Thread
        if (typeof a["title"] === "string" && a["title"].trim()) await call("PATCH", `threads/${t.id}`, { title: a["title"] })
        try {
          await send(t, text, false)
        } catch (e) {
          // A thread that can't take its first message is no use to anyone: take it back.
          await api.call("DELETE", `threads/${t.id}`)
          throw e
        }
        const where = t.cwd ? ` in a worktree on ${t.branch ?? "a new branch"} (${t.cwd})` : ` in ${project.name} (${project.path})`
        const head = `Started thread ${t.id}${where}, ${t.provider}/${t.model}, access ${t.access}.`
        if (a["wait"] !== true) return `${head} It works on its own: call wait_for_thread for its reply.`
        return `${head}\n\n${await waitFor(t.id, a["timeoutSeconds"] as number | undefined, signal)}`
      }
      case "send_message": {
        const t = await thread(a["threadId"])
        const message = typeof a["message"] === "string" ? a["message"].trim() : ""
        if (!message) throw new ToolError("write a message first")
        const queued = await send(t, withFiles(message, a["files"]), a["compactFirst"] === true)
        const head = queued ? `Thread ${t.id} is working: the message waits and runs when its turn ends.` : `Sent to thread ${t.id}.`
        if (a["wait"] !== true) return `${head} Call wait_for_thread for its reply.`
        return `${head}\n\n${await waitFor(t.id, a["timeoutSeconds"] as number | undefined, signal)}`
      }
      case "wait_for_thread":
        return waitFor((await thread(a["threadId"])).id, a["timeoutSeconds"] as number | undefined, signal)
      case "stop_thread": {
        const t = await thread(a["threadId"])
        await call("POST", `threads/${t.id}/stop`, {})
        return `Stopping thread ${t.id}'s turn.`
      }
      case "list_approvals": {
        const ids = typeof a["threadId"] === "string" ? [a["threadId"]] : (await bootstrap()).threads.filter((m) => m.status === "running").map((m) => m.id)
        const all = (await Promise.all(ids.map(async (id) => { const t = await thread(id); return pendingOf(t).map((p) => approvalLine(t, p)) }))).flat()
        return all.length ? all.join("\n") : "No approvals waiting."
      }
      case "answer_approval": {
        const t = await thread(a["threadId"])
        if (typeof a["approvalId"] !== "string" || typeof a["allow"] !== "boolean") throw new ToolError("give approvalId and allow: true or false")
        const p = t.items.find((i) => i.id === a["approvalId"])
        if (!p || p.kind !== "permission") throw new ToolError(`thread ${t.id} has no approval ${a["approvalId"]}; list_approvals names those waiting`)
        await call("POST", `threads/${t.id}/permissions/${p.id}`, { allow: a["allow"], always: a["always"] === true })
        return `${a["allow"] ? (a["always"] ? "Allowed for the rest of the thread" : "Allowed") : "Denied"}: ${p.tool} ${p.detail}`.trimEnd()
      }
      case "update_thread": {
        const t = await thread(a["threadId"])
        const { threadId: _, ...patch } = a
        if (!Object.keys(patch).length) throw new ToolError("say what to change")
        const m = await call("PATCH", `threads/${t.id}`, patch) as ThreadMeta
        return threadLine(m, (await bootstrap()).projects, 0).slice(2)
      }
      case "delete_thread": {
        const t = await thread(a["threadId"])
        await call("DELETE", `threads/${t.id}`)
        return `Deleted thread ${t.id} ("${t.title}").`
      }
      case "list_models": {
        const { providers, limits, settings } = await bootstrap()
        return json({ defaults: { provider: settings.defaultProvider, access: settings.defaultAccess, claude: settings.claude }, providers, usageLimits: limits })
      }
      case "git_status":
        return json(await call("GET", `threads/${(await thread(a["threadId"])).id}/git`))
      case "git_diff": {
        const t = await thread(a["threadId"])
        if (typeof a["path"] !== "string") throw new ToolError("which file?")
        return ((await call("GET", `threads/${t.id}/git/diff/${encodeURIComponent(a["path"])}`)) as { diff: string }).diff
      }
      case "git_action": {
        const t = await thread(a["threadId"])
        const { threadId: _, action, write_message, ...body } = a
        if (typeof action !== "string" || !/^[a-z]+$/.test(action)) throw new ToolError("which action?")
        if (action === "commit" && write_message === true && !body["message"]) {
          body["message"] = ((await call("POST", `threads/${t.id}/git/message`, {})) as { message: string }).message
        }
        const r = await call("POST", `threads/${t.id}/git/${action}`, body) as { output?: string }
        return [`Done: ${action}${action === "commit" ? ` "${String(body["message"]).split("\n")[0]}"` : ""}.`, r.output ?? ""].filter(Boolean).join("\n")
      }
      case "list_branches":
        return json(await call("GET", `${await targetOf(a)}/branches`))
      case "switch_branch": {
        const at = await targetOf(a)
        const r = await call("POST", `${at}/branch`, { branch: a["branch"], create: a["create"] === true, ...(a["base"] ? { base: a["base"] } : {}) }) as { branch?: string }
        return `On ${r.branch ?? (r as ThreadMeta).branch ?? a["branch"]} now.`
      }
      case "move_to_worktree": {
        const t = await thread(a["threadId"])
        const { threadId: _, ...body } = a
        const m = await call("POST", `threads/${t.id}/worktree`, body) as ThreadMeta
        return m.cwd ? `Thread ${t.id} works in ${m.cwd} on ${m.branch ?? "?"} now, in a new session.` : `Thread ${t.id} works in its project's folder${m.branch ? ` on ${m.branch}` : ""} now.`
      }
      case "get_settings":
        return json((await bootstrap()).settings)
      case "update_settings": {
        const changes = a["changes"]
        if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new ToolError("changes: an object of the settings to change")
        const merged = deepMerge((await bootstrap()).settings, changes as Record<string, unknown>)
        const r = await call("PUT", "settings", merged) as { settings: Settings }
        return `Saved. Settings now:\n${json(r.settings)}`
      }
      case "evolution_status": {
        const s = await call("GET", "zero/state") as Record<string, unknown> & { log?: Array<{ line: string }>; genome?: { id: string; knobs: unknown } | null }
        const n = typeof a["logLines"] === "number" ? a["logLines"] : 40
        const { log = [], genome, ...rest } = s
        return json({ ...rest, genome: genome ? { id: genome.id, knobs: genome.knobs } : null, log: n ? log.slice(-n).map((l) => l.line) : undefined })
      }
      case "run_evolution": {
        const job = await call("POST", "zero/jobs", { kind: a["kind"], tasks: a["tasks"] ?? [], ...(a["generations"] !== undefined ? { generations: a["generations"] } : {}), ...(a["budgetUsd"] !== undefined ? { budgetUsd: a["budgetUsd"] } : {}), ...(a["reps"] !== undefined ? { reps: a["reps"] } : {}) })
        return `Started:\n${json(job)}\nevolution_status follows it.`
      }
      case "stop_evolution":
        await call("POST", "zero/jobs/stop", {})
        return "Stopping the run."
      default:
        throw new ToolError(`no tool ${name}`)
    }
  }

  return {
    call: async (name: string, args: unknown, origin: Origin, signal?: AbortSignal): Promise<ToolResult> => {
      if (!TOOLS.some((t) => t.name === name)) return fail(`no tool ${name}`)
      const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
      try {
        return ok(await run(name, a, origin, signal))
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e))
      }
    }
  }
}

/** `base` with `changes` laid over it, object by object. */
export const deepMerge = (base: unknown, changes: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(changes)) {
    const was = out[k]
    out[k] = v && typeof v === "object" && !Array.isArray(v) && was && typeof was === "object" && !Array.isArray(was) ? deepMerge(was, v as Record<string, unknown>) : v
  }
  return out
}

// ---------------------------------------------------------------- JSON-RPC

interface Rpc { readonly jsonrpc?: string; readonly id?: string | number | null; readonly method?: string; readonly params?: Record<string, unknown> }
type RpcReply = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

/**
 * One JSON-RPC message in, its answer out (undefined for a notification, or a client's answer to us).
 * `client`: who's asking, as it named itself at initialize.
 */
export const makeRpc = (api: Api) => {
  const tools = makeTools(api)
  return async (m: Rpc, client: string, signal?: AbortSignal): Promise<RpcReply | undefined> => {
    if (!m || typeof m !== "object" || typeof m.method !== "string") {
      // A client's answer to a request of ours (we make none), or junk.
      return m && typeof m === "object" && "id" in m && !("result" in m || "error" in m) ? { jsonrpc: "2.0", id: m.id ?? null, error: { code: -32600, message: "invalid request" } } : undefined
    }
    const notification = m.id === undefined
    const answer = (result: unknown): RpcReply | undefined => (notification ? undefined : { jsonrpc: "2.0", id: m.id ?? null, result })
    const error = (code: number, message: string): RpcReply | undefined => (notification ? undefined : { jsonrpc: "2.0", id: m.id ?? null, error: { code, message } })
    switch (m.method) {
      case "initialize":
        return answer(initializeResult(m.params?.["protocolVersion"]))
      case "ping":
        return answer({})
      case "tools/list":
        return answer({ tools: TOOLS })
      case "tools/call": {
        const name = m.params?.["name"]
        if (typeof name !== "string") return error(-32602, "tools/call needs a tool name")
        return answer(await tools.call(name, m.params?.["arguments"], { kind: "agent", device: client || "An agent" }, signal))
      }
      case "resources/list":
        return answer({ resources: [] })
      case "resources/templates/list":
        return answer({ resourceTemplates: [] })
      case "prompts/list":
        return answer({ prompts: [] })
      default:
        return m.method.startsWith("notifications/") ? undefined : error(-32601, `no method ${m.method}`)
    }
  }
}

// ---------------------------------------------------------------- the HTTP endpoint

export interface McpFile { readonly token: string; readonly port?: number; readonly url?: string }
export interface McpStatus {
  readonly enabled: boolean
  readonly port: number
  readonly listening: boolean
  readonly error?: string
  readonly url: string
  readonly token: string
  /** The stdio bridge, as a command: what an agent that starts its servers runs. */
  readonly bridge: { readonly command: string; readonly args: ReadonlyArray<string> }
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
export const newToken = (): string => randomBytes(24).toString("base64url")
const MAX_BODY = 4 * 1024 * 1024

/**
 * `api`, with the MCP endpoint around it, following the `mcp` settings. Its `call` also answers
 * `GET mcp` (an McpStatus, for Settings) and `POST mcp/token` (a new token: every agent must be
 * given it again). `bridge`: the stdio bridge's path, for the status's command.
 */
export const withMcp = async (api: Api, { home, bridge }: { readonly home: string; readonly bridge: string }): Promise<Api> => {
  const file = `${home}/mcp.json`
  const read = (): Partial<McpFile> => { try { return JSON.parse(readFileSync(file, "utf8")) as McpFile } catch { return {} } }
  let token = typeof read().token === "string" && read().token!.length >= 24 ? read().token! : newToken()
  let server: Server | undefined
  let on: Settings["mcp"] = { enabled: false, port: 0 }
  let error: string | undefined
  const save = () => {
    const port = server ? on.port : undefined
    writeFileSync(file, JSON.stringify({ token, ...(port ? { port, url: `http://127.0.0.1:${port}/mcp` } : {}) }, null, 2), { mode: 0o600 })
  }
  const rpc = makeRpc(api)
  /** Who each session is: the name its client gave at initialize. */
  const sessions = new Map<string, string>()

  const reply = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "cache-control": "no-store", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers })
    res.end(body !== undefined ? JSON.stringify(body) : undefined)
  }
  const rpcError = (res: ServerResponse, status: number, message: string) => reply(res, status, { jsonrpc: "2.0", id: null, error: { code: -32000, message } })

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://zero")
    // Only this machine's agents: never a page in a browser, nor a name that only resolves here (DNS rebinding).
    const host = String(req.headers.host ?? "")
    if (!new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\]):${on.port}$`).test(host)) return rpcError(res, 403, "wrong host")
    if (req.headers.origin) return rpcError(res, 403, "not from a browser page")
    if (url.pathname !== "/mcp" && url.pathname !== "/") return rpcError(res, 404, "the MCP endpoint is /mcp")
    const auth = String(req.headers.authorization ?? "")
    if (!same(auth, `Bearer ${token}`)) return rpcError(res, 401, "this needs zero's MCP token: Settings › Agents shows it")
    const sid = String(req.headers["mcp-session-id"] ?? "")
    if (req.method === "DELETE") { sessions.delete(sid); return reply(res, 200) }
    if (req.method !== "POST") return reply(res, 405, undefined, { allow: "POST, DELETE" })
    const chunks: Array<Buffer> = []
    let size = 0
    for await (const c of req) {
      size += (c as Buffer).length
      if (size > MAX_BODY) return rpcError(res, 413, "that request is too big")
      chunks.push(c as Buffer)
    }
    let body: unknown
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { return reply(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) }
    const batch = Array.isArray(body)
    const messages = (batch ? body : [body]) as Array<Rpc>
    // A session is named at initialize; it only says who's calling, so an unknown one is no reason to refuse.
    let session = sid
    const init = messages.find((m) => m?.method === "initialize")
    if (init) {
      session = randomBytes(16).toString("hex")
      const info = init.params?.["clientInfo"] as { name?: unknown; title?: unknown } | undefined
      sessions.set(session, String(info?.title ?? info?.name ?? "An agent").slice(0, 80))
      if (sessions.size > 200) sessions.delete(sessions.keys().next().value!)
    }
    const client = sessions.get(session) ?? "An agent"
    const headers: Record<string, string> = init ? { "mcp-session-id": session } : {}
    // A client that hangs up stops its waits.
    const abort = new AbortController()
    res.on("close", () => abort.abort())
    const asks = messages.some((m) => m && typeof m.method === "string" && m.id !== undefined)
    if (!asks) {
      await Promise.all(messages.map((m) => rpc(m, client, abort.signal)))
      return reply(res, 202, undefined, headers)
    }
    // A long call (a wait) answers as an event stream when the client takes one: pings keep it open.
    const streams = String(req.headers.accept ?? "").includes("text/event-stream") && messages.some((m) => m?.method === "tools/call")
    if (streams) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", ...headers })
      const ping = setInterval(() => res.write(": ping\n\n"), 15_000)
      const answers = (await Promise.all(messages.map((m) => rpc(m, client, abort.signal)))).filter((x) => x !== undefined)
      clearInterval(ping)
      for (const a of answers) res.write(`event: message\ndata: ${JSON.stringify(a)}\n\n`)
      return res.end()
    }
    const answers = (await Promise.all(messages.map((m) => rpc(m, client, abort.signal)))).filter((x) => x !== undefined)
    return reply(res, 200, batch ? answers : answers[0], headers)
  }

  const stop = () => new Promise<void>((done) => {
    const s = server
    server = undefined
    if (!s) return done()
    s.close(() => done())
    s.closeAllConnections()
  })
  const start = (port: number) => new Promise<void>((done) => {
    const s = createServer((req, res) => {
      handle(req, res).catch((e) => {
        if (!res.headersSent) rpcError(res, 500, String(e instanceof Error ? e.message : e))
        else res.end()
      })
    })
    // Waits run long: no timeout on a request being answered.
    s.requestTimeout = 0
    s.once("error", (e: NodeJS.ErrnoException) => {
      error = e.code === "EADDRINUSE" ? `port ${port} is taken; pick another` : `can't listen on 127.0.0.1:${port}: ${e.message}`
      done()
    })
    s.listen(port, "127.0.0.1", () => {
      server = s
      error = undefined
      done()
    })
  })
  let queue = Promise.resolve()
  const apply = (next: Settings["mcp"]) => (queue = queue.then(async () => {
    if (next.enabled === on.enabled && next.port === on.port && (server !== undefined || !next.enabled || error !== undefined)) return
    on = next
    await stop()
    error = undefined
    if (next.enabled) await start(next.port)
    save()
  }))
  api.subscribe((event, data) => {
    const m = (data as Partial<Settings> | undefined)?.mcp
    if (event === "settings" && m) void apply(m)
  })
  await apply(api.settings().mcp)
  save()

  const status = async (): Promise<McpStatus> => {
    await queue
    return {
      enabled: on.enabled,
      port: on.port,
      listening: server !== undefined,
      ...(error ? { error } : {}),
      url: `http://127.0.0.1:${on.port}/mcp`,
      token,
      bridge: { command: "node", args: [bridge] }
    }
  }

  return {
    ...api,
    call: async (method, path, body, origin): Promise<Reply> => {
      const parts = path.split("/").filter(Boolean)
      if (parts[0] !== "mcp") return api.call(method, path, body, origin)
      if (method === "GET" && parts.length === 1) return { status: 200, body: await status() }
      if (method === "POST" && parts[1] === "token" && parts.length === 2) {
        token = newToken()
        save()
        return { status: 200, body: await status() }
      }
      return { status: 404, body: { error: "not found" } }
    },
    close: async () => {
      await queue
      await stop()
      await api.close()
    }
  }
}
