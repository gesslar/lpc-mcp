#!/usr/bin/env node

import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js"
import {StdioServerTransport} from "@modelcontextprotocol/sdk/server/stdio.js"
import * as z from "zod/v4"
import {spawn} from "child_process"
import * as rpc from "vscode-jsonrpc/node"
import path from "path"
import os from "os"
import fs from "fs/promises"
import {createHash} from "crypto"
import {createRequire} from "module"
import {fileURLToPath} from "url"
import {URI} from "vscode-uri"
import {Transform} from "stream"
import pkg from "../package.json" with {type: "json"}

/**
 * Works out how to launch the LPC language server bundled in @lpc-lang/core.
 *
 * The server refuses to watch any file whose path contains "/node_modules/",
 * which includes its own bundled efun definitions when it is installed from
 * npm. Hover and diagnostics then come back empty. Until that is fixed
 * upstream, run it through a symlink that lives outside node_modules and tell
 * node to keep the symlink path instead of resolving it.
 *
 * @returns {Promise<{lspPath: string, nodeArgs: Array<string>, env: object}>} Launch details
 */
async function resolveBundledServer() {
  const realPath = fileURLToPath(import.meta.resolve("@lpc-lang/core/src/server.js"))
  const segment = `${path.sep}node_modules${path.sep}`

  if(!realPath.includes(segment)) {
    return {lspPath: realPath, nodeArgs: [], env: process.env}
  }

  const packageRoot = path.resolve(path.dirname(realPath), "..")
  const cacheRoot = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache")
  const cacheDir = path.join(cacheRoot, "lpc-mcp")
  const hash = createHash("sha256").update(packageRoot).digest("hex").slice(0, 12)
  const link = path.join(cacheDir, `core-${hash}`)

  await fs.mkdir(cacheDir, {recursive: true})

  // Create first and only look at what is there if that fails, so that two
  // instances starting together never delete each other's link.
  const realRoot = await fs.realpath(packageRoot)

  try {
    await fs.symlink(packageRoot, link, "junction")
  } catch(error) {
    if(error.code !== "EEXIST") {
      throw error
    }

    const existing = await fs.realpath(link).catch(() => null)

    // Replace only something that is verifiably not our link
    if(existing !== realRoot) {
      await fs.rm(link, {recursive: true, force: true})
      await fs.symlink(packageRoot, link, "junction").catch(retryError => {
        if(retryError.code !== "EEXIST") {
          throw retryError
        }
      })
    }
  }

  // Through the symlink the server can no longer find its own dependencies by
  // walking up the directory tree, so hand node the real lookup chain.
  const lookupPaths = createRequire(realPath).resolve.paths("vscode-uri") ?? []
  const nodePath = [...lookupPaths, process.env.NODE_PATH]
    .filter(Boolean)
    .join(path.delimiter)

  return {
    lspPath: path.join(link, "src", "server.js"),
    nodeArgs: ["--preserve-symlinks", "--preserve-symlinks-main"],
    env: {...process.env, NODE_PATH: nodePath},
  }
}

/**
 * Builds a file URI the way the language server does. The server only
 * publishes diagnostics for a document whose URI matches its own form, which
 * on Windows means a lower-case drive letter and an encoded colon.
 *
 * @param {string} filePath - An absolute file path
 * @returns {string} The file URI
 */
function toUri(filePath) {
  return URI.file(filePath).toString()
}

/**
 * Reduces a file URI to a key that is the same however the URI was written.
 * The language server reports URIs in its own form (on Windows, a lower-case
 * drive letter and an encoded colon), which would otherwise never match ours.
 *
 * @param {string} uri - A file URI
 * @returns {string} A comparable key
 */
function uriKey(uri) {
  try {
    const filePath = path.normalize(fileURLToPath(uri))

    return process.platform === "win32" ? filePath.toLowerCase() : filePath
  } catch {
    return uri
  }
}

class LPCMCPServer {
  constructor() {
    this.server = new McpServer(
      {
        name: pkg.name,
        version: pkg.version,
      },
      {
        capabilities: {
          tools: {},
        },
      }
    )

    this.lspProcess = null
    this.lspConnection = null
    this.diagnosticsCache = new Map() // Map of file URI -> diagnostics array
    this.openDocuments = new Map() // Map of URI -> insertion order (LRU tracking)
    this.openDocumentsMaxSize = 10 // Maximum number of documents to keep open
    this.diagnosticsWaiters = new Map() // Map of file URI -> {resolve, timer}
    this.setupTools()
  }

  async startLSP() {
    let lspPath
    let nodeArgs = []
    let env = process.env

    // Check for debug mode
    const debugMode = process.env.LPC_DEBUG === "true" || process.env.LPC_DEBUG === "1"

    if(debugMode) {
      // In debug mode, prefer an explicit path if provided, otherwise use a path relative to the current working directory
      const envLspPath = process.env.LPC_LSP_PATH
      if(envLspPath && envLspPath.trim() !== "") {
        lspPath = envLspPath
        console.error("DEBUG MODE: Using local development server from LPC_LSP_PATH:", lspPath)
      } else {
        lspPath = path.resolve(process.cwd(), "out/server/src/server.js")
        console.error("DEBUG MODE: Using local development server relative to CWD:", lspPath)
      }
    } else {
      // Use the LPC language server from the @lpc-lang/core dependency
      ({lspPath, nodeArgs, env} = await resolveBundledServer())
    }

    console.error("Starting LPC Language Server from:", lspPath)

    // Spawn the LSP server
    // Redirect stderr to /dev/null to prevent log messages from contaminating JSON-RPC
    this.lspProcess = spawn("node", [...nodeArgs, lspPath, "--stdio"], {
      stdio: ["pipe", "pipe", "ignore"],
      env,
    })

    this.lspProcess.on("error", err => {
      console.error("LSP Process error:", err)
    })

    this.lspProcess.on("exit", code => {
      console.error("LSP Process exited with code:", code)
    })

    // Create a transform stream to filter out non-JSON-RPC output
    const cleanStream = new Transform({
      transform(chunk, encoding, callback) {
        const data = chunk.toString()
        // Filter out lines that don't look like JSON-RPC
        // JSON-RPC messages start with "Content-Length: "
        const lines = data.split("\n")
        const filtered = lines.filter(line => {
          const trimmed = line.trim()

          // Keep Content-Length headers and JSON lines
          return trimmed.startsWith("Content-Length:") ||
                 trimmed.startsWith("{") ||
                 trimmed === ""
        }).join("\n")

        if(filtered) {
          this.push(filtered)
        }

        callback()
      }
    })

    // Pipe stdout through the cleaner
    this.lspProcess.stdout.pipe(cleanStream)

    // Create JSON-RPC connection
    const reader = new rpc.StreamMessageReader(cleanStream)
    const writer = new rpc.StreamMessageWriter(this.lspProcess.stdin)
    this.lspConnection = rpc.createMessageConnection(reader, writer)

    this.lspConnection.onError(error => {
      console.error("LSP Connection error:", error)
    })

    this.lspConnection.onClose(() => {
      console.error("LSP Connection closed")
    })

    // Listen for diagnostic notifications
    this.lspConnection.onNotification("textDocument/publishDiagnostics", params => {
      console.error(`Received diagnostics for ${params.uri}: ${params.diagnostics.length} issues`)
      this.diagnosticsCache.set(uriKey(params.uri), params.diagnostics)

      // Resolve any pending waiter for this URI
      const waiter = this.diagnosticsWaiters.get(uriKey(params.uri))
      if(waiter) {
        clearTimeout(waiter.timer)
        this.diagnosticsWaiters.delete(uriKey(params.uri))
        waiter.resolve(params.diagnostics)
      }
    })

    // The server reports its own failures as log messages; surface the errors,
    // and everything else too when LPC_LSP_TRACE is set
    const traceLsp = process.env.LPC_LSP_TRACE === "true" || process.env.LPC_LSP_TRACE === "1"

    this.lspConnection.onNotification("window/logMessage", params => {
      if(params.type === 1) {
        console.error("LSP error:", params.message)
      } else if(traceLsp) {
        console.error("LSP:", params.message.trimEnd())
      }
    })

    // Start listening
    this.lspConnection.listen()

    console.error("Initializing LSP...")

    // Get workspace root from environment variable
    const workspaceRoot = process.env.LPC_WORKSPACE_ROOT || null
    const rootUri = workspaceRoot ? toUri(workspaceRoot) : null

    console.error("Using workspace root:", rootUri)

    // Initialize the LSP with timeout
    try {
      const initResult = await Promise.race([
        this.lspConnection.sendRequest("initialize", {
          processId: process.pid,
          rootUri: rootUri,
          capabilities: {
            textDocument: {
              hover: {dynamicRegistration: true},
              definition: {dynamicRegistration: true},
              references: {dynamicRegistration: true},
            },
          },
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("LSP init timeout")), 5000)
        ),
      ])

      console.error("LSP initialized:", JSON.stringify(initResult, null, 2))

      await this.lspConnection.sendNotification("initialized", {})

      console.error("LPC Language Server started successfully")
    } catch(error) {
      console.error("Failed to initialize LSP:", error)
      throw error
    }
  }

  async ensureDocumentOpen(uri, fileContent) {
    // Close the document first if already open, so the LSP re-processes it
    if(this.openDocuments.has(uri)) {
      await this.lspConnection.sendNotification("textDocument/didClose", {
        textDocument: {uri},
      })
      this.openDocuments.delete(uri)
      this.diagnosticsCache.delete(uriKey(uri))
    }

    // If we've reached the document limit, close the least recently used document
    if(this.openDocuments.size >= this.openDocumentsMaxSize) {
      const lruUri = this.openDocuments.keys().next().value
      await this.lspConnection.sendNotification("textDocument/didClose", {
        textDocument: {uri: lruUri},
      })
      this.openDocuments.delete(lruUri)
      this.diagnosticsCache.delete(uriKey(lruUri))
    }

    await this.lspConnection.sendNotification("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId: "lpc",
        version: 1,
        text: fileContent,
      },
    })
    this.openDocuments.set(uri, Date.now())
  }

  waitForDiagnostics(uri, timeoutMs = 5000) {
    // If we already have cached diagnostics from the notification firing
    // during ensureDocumentOpen, return them immediately
    const cached = this.diagnosticsCache.get(uriKey(uri))
    if(cached !== undefined) {
      return Promise.resolve(cached)
    }

    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.diagnosticsWaiters.delete(uriKey(uri))
        resolve(this.diagnosticsCache.get(uriKey(uri)) || [])
      }, timeoutMs)

      this.diagnosticsWaiters.set(uriKey(uri), {resolve, timer})
    })
  }

  setupTools() {
    // Register hover tool
    this.server.registerTool("lpc_hover", {
      description: "Get hover information (documentation) for a symbol at a specific position in an LPC file",
      inputSchema: z.object({
        file: z.string().describe("Absolute path to the LPC file"),
        line: z.number().describe("Line number (0-indexed)"),
        character: z.number().describe("Character position (0-indexed)"),
      }),
    }, async({file, line, character}) => {
      if(!this.lspConnection) {
        throw new Error("LSP not initialized")
      }

      const uri = toUri(file)

      try {
        const fs = await import("fs/promises")
        const fileContent = await fs.readFile(file, "utf-8")

        await this.ensureDocumentOpen(uri, fileContent)

        const result = await this.lspConnection.sendRequest(
          "textDocument/hover",
          {
            textDocument: {uri},
            position: {line, character},
          }
        )

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch(error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error.message}`,
            },
          ],
          isError: true,
        }
      }
    })

    // Register definition tool
    this.server.registerTool("lpc_definition", {
      description: "Go to definition of a symbol at a specific position in an LPC file",
      inputSchema: z.object({
        file: z.string().describe("Absolute path to the LPC file"),
        line: z.number().describe("Line number (0-indexed)"),
        character: z.number().describe("Character position (0-indexed)"),
      }),
    }, async({file, line, character}) => {
      if(!this.lspConnection) {
        throw new Error("LSP not initialized")
      }

      const uri = toUri(file)

      try {
        const fs = await import("fs/promises")
        const fileContent = await fs.readFile(file, "utf-8")

        await this.ensureDocumentOpen(uri, fileContent)

        const result = await this.lspConnection.sendRequest(
          "textDocument/definition",
          {
            textDocument: {uri},
            position: {line, character},
          }
        )

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch(error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error.message}`,
            },
          ],
          isError: true,
        }
      }
    })

    // Register references tool
    this.server.registerTool("lpc_references", {
      description: "Find all references to a symbol at a specific position in an LPC file",
      inputSchema: z.object({
        file: z.string().describe("Absolute path to the LPC file"),
        line: z.number().describe("Line number (0-indexed)"),
        character: z.number().describe("Character position (0-indexed)"),
      }),
    }, async({file, line, character}) => {
      if(!this.lspConnection) {
        throw new Error("LSP not initialized")
      }

      const uri = toUri(file)

      try {
        const fs = await import("fs/promises")
        const fileContent = await fs.readFile(file, "utf-8")

        await this.ensureDocumentOpen(uri, fileContent)

        const result = await this.lspConnection.sendRequest(
          "textDocument/references",
          {
            textDocument: {uri},
            position: {line, character},
            context: {includeDeclaration: true},
          }
        )

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch(error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error.message}`,
            },
          ],
          isError: true,
        }
      }
    })

    // Register diagnostics tool
    this.server.registerTool("lpc_diagnostics", {
      description: "Get diagnostics (errors, warnings, hints) for an LPC file. This reveals LPC language rules and syntax errors.",
      inputSchema: z.object({
        file: z.string().describe("Absolute path to the LPC file"),
      }),
    }, async({file}) => {
      if(!this.lspConnection) {
        throw new Error("LSP not initialized")
      }

      const uri = toUri(file)

      try {
        const fs = await import("fs/promises")
        const fileContent = await fs.readFile(file, "utf-8")

        await this.ensureDocumentOpen(uri, fileContent)

        const diagnostics = await this.waitForDiagnostics(uri)

        if(diagnostics.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "No diagnostics found for this file. The code appears to be valid.",
              },
            ],
          }
        }

        // Format diagnostics in a readable way
        const formatted = diagnostics.map(d => {
          const severity = ["Error", "Warning", "Information", "Hint"][d.severity - 1] || "Unknown"
          const line = d.range.start.line + 1 // Convert to 1-indexed
          const char = d.range.start.character + 1

          return `[${severity}] Line ${line}:${char} - ${d.message}`
        }).join("\n")

        return {
          content: [
            {
              type: "text",
              text: `Found ${diagnostics.length} diagnostic(s):\n\n${formatted}\n\nRaw diagnostics:\n${JSON.stringify(diagnostics, null, 2)}`,
            },
          ],
        }
      } catch(error) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${error.message}`,
            },
          ],
          isError: true,
        }
      }
    })
  }

  async run() {
    await this.startLSP()

    const transport = new StdioServerTransport()
    await this.server.connect(transport)

    console.error("LPC MCP Server running on stdio")
  }
}

const server = new LPCMCPServer()
server.run().catch(console.error)
