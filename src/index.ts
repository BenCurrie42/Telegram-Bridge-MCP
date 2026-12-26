import "dotenv/config";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";
import { getSecurityConfig, getApi, resolveChat, installOutboundProxy, sendServiceMessage } from "./telegram.js";
import { clearCommandsOnShutdown } from "./shutdown.js";
import { BUILT_IN_COMMANDS, applySessionLogConfig, doTimelineDump } from "./built-in-commands.js";
import { stopPoller, drainPendingUpdates, waitForPollerExit } from "./poller.js";
import { startHealthCheck } from "./health-check.js";
import { setAuthHook } from "./session-gate.js";
import { touchSession } from "./session-manager.js";
import { createOutboundProxy } from "./outbound-proxy.js";
import { loadConfig, getSessionLogMode, sessionLogLabel, isDebugConfig } from "./config.js";
import { timelineSize } from "./message-store.js";
import { initDebugLog } from "./debug-log.js";
import { cleanupStalePins } from "./startup-pin-cleanup.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8")) as { name: string; version: string };
process.stderr.write(`[info] [${pkg.name}] v${pkg.version} starting...\n`);

// Initialize security config early so warnings surface at startup
getSecurityConfig();

// Load persistent MCP config
loadConfig();

// Initialize debug logging from config (or env var fallback)
initDebugLog(isDebugConfig());
if (isDebugConfig()) process.stderr.write("[info] debug logging enabled\n");

// Warn if TTS/STT remote hosts are using plain HTTP (credentials and audio exposed in transit)
if (process.env.TTS_HOST && !process.env.TTS_HOST.startsWith("https://")) {
  process.stderr.write("[warn] TTS_HOST is not using HTTPS — credentials and audio may be exposed in transit.\n");
}
if (process.env.STT_HOST && !process.env.STT_HOST.startsWith("https://")) {
  process.stderr.write("[warn] STT_HOST is not using HTTPS — credentials and audio may be exposed in transit.\n");
}

// Install the outbound proxy before any API calls
installOutboundProxy(createOutboundProxy);

// Apply session log config (wires up auto-dump if configured)
applySessionLogConfig();

// --- Transport setup ---

const httpPort = process.env.MCP_HTTP_PORT ? parseInt(process.env.MCP_HTTP_PORT, 10) : undefined;

let _shuttingDown = false;
let _httpServer: import("http").Server | undefined;

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    process.stderr.write(`[shutdown] received ${sig}\n`);
    if (_shuttingDown) return;
    _shuttingDown = true;
    stopPoller();
    _httpServer?.close();
    const shutdownSequence = (async () => {
      // Wait for the poll loop to finish (completes in-flight transcriptions)
      await waitForPollerExit();
      // Drain any updates received since the last poll iteration
      const drained = await drainPendingUpdates();
      if (drained > 0) process.stderr.write(`[shutdown] drained ${drained} pending update(s)\n`);
      // Dump session log before exit (if not disabled)
      if (getSessionLogMode() !== null && timelineSize() > 0) {
        try { await doTimelineDump(); } catch { /* best effort */ }
      }
      await sendServiceMessage("🔴 Offline").catch((e: unknown) => {
        process.stderr.write(`[shutdown] sendServiceMessage error: ${String(e)}\n`);
      });
    })();
    const timeout = new Promise<void>((r) => setTimeout(r, 10000));
    void Promise.race([shutdownSequence, timeout])
      .finally(() => clearCommandsOnShutdown().finally(() => process.exit(0)));
  });
}

if (httpPort) {
  // HTTP mode — multiple agents connect to one shared server process.
  // Each MCP client gets its own McpServer + transport instance; all share
  // module-level singletons (session_manager, message_store, etc.).
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { createServer: createHttpServer } = await import("http");
  const { randomUUID } = await import("crypto");

  type ActiveSession = { transport: InstanceType<typeof StreamableHTTPServerTransport> };
  const sessions = new Map<string, ActiveSession>();

  _httpServer = createHttpServer((req, res) => {
    // Each request runs in its own try/catch so a throw inside the SDK transport
    // (or createServer) surfaces as a 500 instead of an unhandledRejection that
    // crashes the whole process and drops every active session.
    void (async () => {
      if (req.url !== "/mcp") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      const existing = sessionId ? sessions.get(sessionId) : undefined;
      if (existing) {
        await existing.transport.handleRequest(req, res);
        return;
      }
      // New connection — create a dedicated McpServer + transport pair.
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          sessions.set(sid, { transport });
          process.stderr.write(`[http] session initialized: ${sid} (total: ${sessions.size})\n`);
        },
        onsessionclosed: (sid) => {
          sessions.delete(sid);
          process.stderr.write(`[http] session closed: ${sid} (total: ${sessions.size})\n`);
        },
      });
      const mcpServer = createServer();
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    })().catch((err: unknown) => {
      process.stderr.write(`[http] request handler error: ${String(err)}\n`);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("Internal error");
      } else {
        res.end();
      }
    });
  });

  // The streamable-HTTP transport holds a long-lived SSE GET open for the
  // duration of a session. Node's default requestTimeout (300s) would abort
  // that stream every 5 minutes, forcing the client to reconnect with a fresh
  // session id — the periodic "lost connection" symptom. Disable it. Safe
  // because the server only binds to 127.0.0.1 (no untrusted clients).
  _httpServer.requestTimeout = 0;
  _httpServer.headersTimeout = 0;
  _httpServer.keepAliveTimeout = 0;

  // Listen errors (e.g. EADDRINUSE when a previous instance still holds the
  // port) are emitted on the server object. Without a handler Node throws an
  // uncaught exception and crashes; here we log and exit non-zero so launchd
  // restarts after its throttle interval instead of tight-looping.
  _httpServer.on("error", (err: NodeJS.ErrnoException) => {
    process.stderr.write(`[http] server error: ${err.code ?? ""} ${err.message}\n`);
    if (err.code === "EADDRINUSE") {
      process.stderr.write(`[http] port ${httpPort} already in use — another instance is running. Exiting.\n`);
      process.exit(1);
    }
  });

  // Malformed client connections emit 'clientError'. Destroy the socket rather
  // than letting an unhandled socket error bubble up and crash the process.
  _httpServer.on("clientError", (_err, socket) => {
    if (!socket.destroyed) socket.destroy();
  });

  _httpServer.listen(httpPort, "127.0.0.1", () => {
    process.stderr.write(`[info] HTTP transport listening on http://127.0.0.1:${httpPort}/mcp\n`);
  });
} else {
  // Stdio mode — default, backward-compatible with /telegram skill and .mcp.json.
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// --- One-time startup tasks (same for both transport modes) ---

// Register built-in commands — best-effort, don't block startup.
void (async () => {
  const chatId = resolveChat();
  if (typeof chatId !== "number") return;
  try {
    await getApi().setMyCommands([...BUILT_IN_COMMANDS], {
      scope: { type: "chat", chat_id: chatId },
    });
  } catch { /* ignore */ }
})();

startHealthCheck();
setAuthHook(touchSession);
process.stderr.write("[info] health check started\n");

// Best-effort: unpin stale session announcement messages from a prior crashed run
void cleanupStalePins().catch(() => {});

// Best-effort startup notification — bypasses proxy (operational, not agent content)
const logStatus = sessionLogLabel();
void sendServiceMessage(`🟢 Online\nSession record: ${logStatus}\n/session to change settings`).catch(() => {});
