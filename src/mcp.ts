/**
 * zero's MCP server over stdio, for agents that start their MCP servers as a command:
 *
 *   claude mcp add --scope user zero-app -- node <zero>/src/mcp.ts
 *
 * A bridge, not a second zero: each JSON-RPC message from stdin goes to the running app's endpoint
 * (src/app/Mcp.ts, http://127.0.0.1:<port>/mcp, its port and token in <ZERO_HOME>/mcp.json), and its
 * answer comes back on stdout. While the app isn't running it still answers initialize and tools/list,
 * so the agent sees zero's tools, and a tool call says to open zero. It needs only Node.
 */
import { readFileSync } from "node:fs"
import { request } from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { initializeResult, TOOLS } from "./app/Mcp.ts"

const home = process.env["ZERO_HOME"] ?? join(homedir(), ".zero")
const DOWN = "zero isn't running, or its MCP server is off. Open the zero app (Settings › Agents turns the server on), then try again."

interface Endpoint { readonly port: number; readonly token: string }
const endpoint = (): Endpoint | undefined => {
  try {
    const f = JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")) as { port?: unknown; token?: unknown }
    return typeof f.port === "number" && typeof f.token === "string" ? { port: f.port, token: f.token } : undefined
  } catch {
    return undefined
  }
}

let session = ""
const write = (x: unknown) => process.stdout.write(`${JSON.stringify(x)}\n`)

/** POST one message to the app: its answer (undefined for a notification), or "down" when nothing answers. */
const forward = (raw: string, at: Endpoint) =>
  new Promise<unknown | "down">((resolve) => {
    const req = request({
      host: "127.0.0.1",
      port: at.port,
      path: "/mcp",
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${at.token}`,
        "content-length": Buffer.byteLength(raw),
        ...(session ? { "mcp-session-id": session } : {})
      }
    }, (res) => {
      const sid = res.headers["mcp-session-id"]
      if (typeof sid === "string") session = sid
      const chunks: Array<Buffer> = []
      res.on("data", (c: Buffer) => chunks.push(c))
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        if (res.statusCode === 202 || !text) return resolve(undefined)
        try { resolve(JSON.parse(text)) } catch { resolve("down") }
      })
      res.on("error", () => resolve("down"))
    })
    req.on("error", () => resolve("down"))
    req.end(raw)
  })

/** What the bridge says itself while the app is down. */
const offline = (m: { id?: unknown; method?: unknown; params?: Record<string, unknown> }) => {
  if (m.id === undefined) return undefined
  const id = m.id
  if (m.method === "initialize") return { jsonrpc: "2.0", id, result: initializeResult(m.params?.["protocolVersion"]) }
  if (m.method === "ping") return { jsonrpc: "2.0", id, result: {} }
  if (m.method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } }
  if (m.method === "tools/call") return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: DOWN }], isError: true } }
  return { jsonrpc: "2.0", id, error: { code: -32000, message: DOWN } }
}

const handle = async (line: string) => {
  if (!line.trim()) return
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) }
  const at = endpoint()
  const answer = at ? await forward(line, at) : "down"
  if (answer !== "down") {
    if (answer === undefined) return
    // A 401 or 403 from the app says why (a new token): as the answer to each request in it.
    const err = (answer as { error?: unknown; id?: unknown }).error
    if (!Array.isArray(answer) && err && (answer as { id?: unknown }).id === null) {
      for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
        const id = (m as { id?: unknown })?.id
        if (id !== undefined) write({ jsonrpc: "2.0", id, error: err })
      }
      return
    }
    for (const a of Array.isArray(answer) ? answer : [answer]) write(a)
    return
  }
  for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
    const a = offline((m ?? {}) as Parameters<typeof offline>[0])
    if (a) write(a)
  }
}

// Messages are handled side by side: a long wait doesn't hold up a ping.
createInterface({ input: process.stdin }).on("line", (line) => void handle(line))
