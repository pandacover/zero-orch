import { spawn } from "node:child_process"
import { request } from "node:http"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Api, makeApi } from "../src/app/Api.ts"
import { deepMerge, itemText, TOOLS, withMcp } from "../src/app/Mcp.ts"
import { gate } from "../src/app/providers/Claude.ts"
import type { Provider, TurnInput } from "../src/app/providers/Provider.ts"
import { PROVIDERS } from "../src/app/Threads.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const BRIDGE = join(ROOT, "src", "mcp.ts")

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })

/** One line per message to the bridge, and its answers by id. */
const bridge = (home: string) => {
  const child = spawn(process.execPath, [BRIDGE], { env: { ...process.env, ZERO_HOME: home }, stdio: ["pipe", "pipe", "pipe"] })
  const answers = new Map<unknown, (x: any) => void>()
  let buffer = ""
  child.stdout.on("data", (c: Buffer) => {
    buffer += c.toString("utf8")
    let cut
    while ((cut = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, cut)
      buffer = buffer.slice(cut + 1)
      const m = JSON.parse(line)
      answers.get(m.id)?.(m)
    }
  })
  let n = 0
  return {
    ask: (method: string, params?: unknown) => new Promise<any>((resolve) => {
      const id = ++n
      answers.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`)
    }),
    close: () => child.kill()
  }
}

describe("zero's MCP server", () => {
  let home = ""
  let project = ""
  let api: Api
  let port = 0
  let token = ""
  const before = process.env["ZERO_HOME"]
  const real = PROVIDERS.claude
  /** The prompts the fake Claude was given. */
  const prompts: Array<string> = []

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "zero-mcp-"))
    project = mkdtempSync(join(tmpdir(), "zero-mcp-proj-"))
    process.env["ZERO_HOME"] = home
    // A fake Claude: "ask" asks to run a command first, and says what came of it.
    PROVIDERS.claude = {
      ...real,
      status: async () => ({ available: true, detail: "fake", models: ["claude-opus-5-5"], asks: true, tools: true }),
      turn: (async function*(input: TurnInput) {
        prompts.push(input.prompt)
        if (input.prompt.includes("ask")) {
          const verdict = await input.ask("Bash", "npm test", () => "ask")
          yield { type: "text", key: "m", delta: `The command was ${verdict}.\n` }
        } else {
          await new Promise((r) => setTimeout(r, 50))
          yield { type: "text", key: "m", delta: `You said: ${input.prompt}\n` }
        }
      }) as Provider["turn"]
    }
    const base = await makeApi({ root: ROOT, cli: join(ROOT, "src", "cli.ts") })
    port = await freePort()
    expect((await base.call("PUT", "settings", { ...base.settings(), titles: { auto: false, model: "x" }, mcp: { enabled: true, port } })).status).toBe(200)
    api = await withMcp(base, { home, bridge: BRIDGE })
    token = (JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")) as { token: string }).token
  })
  afterAll(async () => {
    await api.close()
    PROVIDERS.claude = real
    if (before === undefined) delete process.env["ZERO_HOME"]
    else process.env["ZERO_HOME"] = before
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  })

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify(body)
    })
  let id = 0
  const tool = async (name: string, args: Record<string, unknown> = {}, session = "") => {
    const r = await post({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }, session ? { "mcp-session-id": session } : {})
    const text = await r.text()
    // Tool calls may answer as an event stream: its one message.
    const m = JSON.parse(r.headers.get("content-type")?.includes("event-stream") ? /data: (.*)/.exec(text)![1]! : text)
    return m.result as { content: Array<{ text: string }>; isError?: boolean }
  }
  const said = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join("\n")

  it("says where it listens, and keeps the port and token for the bridge", async () => {
    const s = (await api.call("GET", "mcp")).body as { listening: boolean; url: string; token: string; bridge: { args: Array<string> } }
    expect(s).toMatchObject({ listening: true, url: `http://127.0.0.1:${port}/mcp`, token })
    expect(s.bridge.args).toEqual([BRIDGE])
    expect(JSON.parse(readFileSync(join(home, "mcp.json"), "utf8"))).toMatchObject({ port, token })
  })

  it("refuses requests without the token, from a browser page, or for another host", async () => {
    expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer nope" })).status).toBe(401)
    expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" })).status).toBe(403)
    const rebound = await new Promise<number>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { host: `evil.example:${port}`, authorization: `Bearer ${token}` } }, (res: any) => resolve(res.statusCode))
      req.end("{}")
    })
    expect(rebound).toBe(403)
    expect((await fetch(`http://127.0.0.1:${port}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405)
  })

  it("initializes, names the client's session, and lists its tools", async () => {
    const r = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-agent", version: "1" } } })
    expect(r.status).toBe(200)
    expect(r.headers.get("mcp-session-id")).toBeTruthy()
    expect(await r.json()).toMatchObject({ id: 1, result: { protocolVersion: "2025-03-26", serverInfo: { name: "zero" }, capabilities: { tools: {} } } })
    expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202)
    const list: any = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(TOOLS.map((t) => t.name))
    const unknown: any = await (await post({ jsonrpc: "2.0", id: 3, method: "nope" })).json()
    expect(unknown.error.code).toBe(-32601)
  })

  it("adds a project, starts a thread, and waits for its reply, as a person would", async () => {
    const init = await post({ jsonrpc: "2.0", id: 9, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-agent" } } })
    const session = init.headers.get("mcp-session-id")!
    expect(said(await tool("add_project", { path: project, name: "demo" }))).toMatch(/^Added project p_\w+ "demo"/)
    expect(said(await tool("list_projects"))).toContain(`"demo": ${project}`)

    const started = await tool("start_thread", { project: "demo", message: "hello there", title: "Greeting", access: "auto-edit", wait: true, timeoutSeconds: 30 }, session)
    expect(started.isError).toBeUndefined()
    expect(said(started)).toMatch(/Started thread t_\w+ in demo/)
    expect(said(started)).toContain("You said: hello there")
    const threadId = /thread (t_\w+)/.exec(said(started))![1]!

    // The thread is zero's like any other: in the list, with its title, access and who started it.
    const listed = said(await tool("list_threads", { project: "demo" }))
    expect(listed).toContain(`${threadId} "Greeting"`)
    expect(listed).toContain("access auto-edit")
    expect(listed).toContain("from test-agent (agent)")
    const read = said(await tool("read_thread", { threadId }))
    expect(read).toContain("### Message")
    expect(read).toContain("hello there")
    expect(read).toMatch(/\[turn done/)

    // A follow-up, attached file and all.
    const file = join(project, "notes.txt")
    writeFileSync(file, "some notes")
    const next = await tool("send_message", { threadId, message: "and this", files: [file], wait: true, timeoutSeconds: 30 })
    expect(said(next)).toContain("You said: and this")
    expect(prompts.at(-1)).toContain("notes.txt")
  })

  it("comes back from a wait when the thread needs an approval, and answers it", async () => {
    const started = said(await tool("start_thread", { project: "demo", message: "ask first", access: "ask", wait: true, timeoutSeconds: 30 }))
    expect(started).toContain("is waiting for an approval")
    expect(started).toContain("Bash npm test")
    const threadId = /thread (t_\w+)/.exec(started)![1]!
    const approvalId = /(ask_\w+)/.exec(started)![1]!
    expect(said(await tool("list_approvals"))).toContain(approvalId)
    expect(said(await tool("answer_approval", { threadId, approvalId, allow: true }))).toBe("Allowed: Bash npm test")
    expect(said(await tool("wait_for_thread", { threadId, timeoutSeconds: 30 }))).toContain("The command was allowed.")
    expect(said(await tool("list_approvals"))).toBe("No approvals waiting.")
  })

  it("says what's wrong instead of failing: an unknown project, thread or tool", async () => {
    const r = await tool("start_thread", { project: "nowhere", message: "hi" })
    expect(r.isError).toBe(true)
    expect(said(r)).toContain('no project "nowhere"')
    expect((await tool("read_thread", { threadId: "t_missing" })).isError).toBe(true)
    expect((await tool("no_such_tool")).isError).toBe(true)
  })

  it("changes settings by merging in only what's given", async () => {
    const r = said(await tool("update_settings", { changes: { claude: { effort: "max" } } }))
    expect(r).toContain('"effort": "max"')
    expect(api.settings().claude).toMatchObject({ effort: "max", enabled: true })
    expect(deepMerge({ a: { b: 1, c: 2 }, d: [1] }, { a: { b: 3 }, d: [2] })).toEqual({ a: { b: 3, c: 2 }, d: [2] })
  })

  it("is reachable through the stdio bridge, which still lists the tools while zero is closed", async () => {
    const b = bridge(home)
    try {
      expect((await b.ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bridge-test" } })).result.serverInfo.name).toBe("zero")
      expect((await b.ask("tools/call", { name: "list_projects", arguments: {} })).result.content[0].text).toContain('"demo"')
    } finally { b.close() }
    const closed = mkdtempSync(join(tmpdir(), "zero-mcp-closed-"))
    const off = bridge(closed)
    try {
      expect((await off.ask("tools/list")).result.tools.length).toBe(TOOLS.length)
      const r = (await off.ask("tools/call", { name: "list_projects", arguments: {} })).result
      expect(r.isError).toBe(true)
      expect(r.content[0].text).toContain("zero isn't running")
    } finally {
      off.close()
      rmSync(closed, { recursive: true, force: true })
    }
  })

  it("stops listening when Settings turns it off", async () => {
    await api.call("PUT", "settings", { ...api.settings(), mcp: { enabled: false, port } })
    expect(((await api.call("GET", "mcp")).body as { listening: boolean }).listening).toBe(false)
    await expect(fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST" })).rejects.toThrow()
  })
})

describe("the MCP server's pieces", () => {
  it("writes a thread's entries as text, tool outputs shortened", () => {
    const output = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")
    const short = itemText({ kind: "tool", id: "x", at: "", name: "Bash", detail: "ls", status: "done", output }, false)
    expect(short).toContain("[tool Bash: ls · done]")
    expect(short).toContain("(18 more lines)")
    expect(itemText({ kind: "tool", id: "x", at: "", name: "Bash", detail: "ls", status: "done", output }, true)).toContain("line 29")
    expect(itemText({ kind: "permission", id: "ask_1", at: "", tool: "Bash", detail: "rm x", state: "pending" }, false)).toBe("[approval ask_1 · pending: Bash rm x]")
  })

  it("gates another server's tools named like zero's thread tools as any other tool", () => {
    expect(gate("auto-edit", "/p", "mcp__zero__start_thread", {})).toBe("allow")
    expect(gate("auto-edit", "/p", "mcp__zero__answer_approval", {})).toBe("ask")
    expect(gate("read-only", "/p", "mcp__zero__answer_approval", {})).toBe("deny")
  })
})
