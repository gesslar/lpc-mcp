import assert from "node:assert/strict"
import path from "node:path"
import {after, afterEach, before, describe, it} from "node:test"
import {fileURLToPath} from "node:url"
import {Client} from "@modelcontextprotocol/sdk/client/index.js"
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const entry = path.resolve(here, "../src/index.js")
const mudlib = path.resolve(here, "fixtures/mudlib")
const valid = path.join(mudlib, "valid.c")
const broken = path.join(mudlib, "broken.c")

// The server writes URIs its own way, so compare the paths they point at.
const samePath = value => {
  const normal = path.normalize(value)

  return process.platform === "win32" ? normal.toLowerCase() : normal
}

// Positions are 0-indexed, as the tools expect.
const addDefinition = {line: 0, character: 4}
const addCall = {line: 5, character: 14}

describe("lpc-mcp", () => {
  /** @type {Client} */
  let client
  let serverLog = ""

  const call = async(name, args) => {
    const result = await client.callTool({name, arguments: args})

    return {text: result.content[0].text, isError: result.isError === true}
  }

  before(async() => {
    const env = {...process.env, LPC_WORKSPACE_ROOT: mudlib, LPC_LSP_TRACE: "1"}

    // Always exercise the bundled server, whatever the caller's shell has set.
    delete env.LPC_DEBUG
    delete env.LPC_LSP_PATH

    client = new Client({name: "lpc-mcp-tests", version: "0.0.0"})
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env,
      stderr: "pipe",
    })

    transport.stderr.on("data", chunk => {
      serverLog += chunk
    })

    await client.connect(transport)
  })

  // The server's log is the only clue when a test fails on another platform.
  afterEach(t => {
    if(!t.passed && serverLog) {
      console.log(serverLog)
      serverLog = ""
    }
  })

  after(async() => {
    await client?.close()
  })

  it("lists the four LPC tools", async() => {
    const {tools} = await client.listTools()

    assert.deepEqual(
      tools.map(tool => tool.name).sort(),
      ["lpc_definition", "lpc_diagnostics", "lpc_hover", "lpc_references"],
    )
  })

  it("reports a syntax error through lpc_diagnostics", async() => {
    const {text, isError} = await call("lpc_diagnostics", {file: broken})

    assert.equal(isError, false)
    assert.match(text, /Found 1 diagnostic/)
    assert.match(text, /\[Error\] Line 2:11 - Expression expected\./)
  })

  it("reports no diagnostics for a valid file", async() => {
    const {text, isError} = await call("lpc_diagnostics", {file: valid})

    assert.equal(isError, false)
    assert.match(text, /No diagnostics found/)
  })

  it("returns a signature through lpc_hover", async() => {
    const {text, isError} = await call("lpc_hover", {file: valid, ...addCall})

    assert.equal(isError, false)

    const hover = JSON.parse(text)

    assert.match(hover.contents.value, /int add\(int a, int b\)/)
  })

  it("finds the declaration through lpc_definition", async() => {
    const {text, isError} = await call("lpc_definition", {file: valid, ...addCall})

    assert.equal(isError, false)

    const locations = [JSON.parse(text)].flat()

    assert.equal(locations.length, 1)
    // The server may answer with a Location or a LocationLink.
    const [{uri, range, targetUri, targetSelectionRange}] = locations

    assert.equal(samePath(fileURLToPath(targetUri ?? uri)), samePath(valid))
    assert.equal((targetSelectionRange ?? range).start.line, addDefinition.line)
  })

  it("finds the declaration and the call through lpc_references", async() => {
    const {text, isError} = await call("lpc_references", {file: valid, ...addDefinition})

    assert.equal(isError, false)

    const lines = JSON.parse(text).map(location => location.range.start.line).sort()

    assert.deepEqual(lines, [addDefinition.line, addCall.line])
  })

  it("returns an error result for a file that does not exist", async() => {
    const {text, isError} = await call("lpc_hover", {
      file: path.join(mudlib, "missing.c"),
      line: 0,
      character: 0,
    })

    assert.equal(isError, true)
    assert.match(text, /ENOENT/)
  })
})
