/**
 * Linux Sandbox Backend — iamakshay.com
 * =====================================
 * Spins up isolated Docker containers per user session via WebSocket.
 * Each user gets their own container; sessions auto-terminate after timeout.
 *
 * Requirements:
 *   - Node.js 18+
 *   - Docker installed and running on the VPS
 *   - Run: npm install && node server.js
 */

const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const Docker = require("dockerode");
const { v4: uuidv4 } = require("uuid");
const cors = require("cors");
const rateLimit = require("express-rate-limit");

// ─── Config ───────────────────────────────────────────────────────────────────

const CONFIG = {
  PORT: process.env.PORT || 3001,
  ALLOWED_ORIGIN: process.env.ALLOWED_ORIGIN || "https://iamakshay.com",
  SESSION_TIMEOUT_MS: 15 * 60 * 1000,   // 15 minutes per session
  MAX_SESSIONS: 20,                       // Max concurrent sandboxes
  DOCKER_IMAGE: "sandbox-base",          // Custom image (see Dockerfile)
  CONTAINER_MEM_LIMIT: "128m",           // Memory cap per container
  CONTAINER_CPU: 0.5,                    // CPU share (0.5 = half a core)
};

// ─── Setup ────────────────────────────────────────────────────────────────────

const app = express();
const server = http.createServer(app);
const docker = new Docker({ socketPath: "/var/run/docker.sock" });

/** sessionId → { container, ws, timer } */
const activeSessions = new Map();

// ─── Middleware ───────────────────────────────────────────────────────────────

app.use(cors({ origin: CONFIG.ALLOWED_ORIGIN }));
app.use(express.json());

// Rate-limit: max 5 new sessions per IP per 10 minutes
const limiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  message: { error: "Too many sessions created. Please try again later." },
});

// ─── REST Routes ─────────────────────────────────────────────────────────────

/** Health check */
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    activeSessions: activeSessions.size,
    maxSessions: CONFIG.MAX_SESSIONS,
  });
});

/** Create a new sandbox session — returns a sessionId for WS connection */
app.post("/session/create", limiter, async (req, res) => {
  if (activeSessions.size >= CONFIG.MAX_SESSIONS) {
    return res.status(503).json({
      error: "Sandbox is at capacity. Please try again in a few minutes.",
    });
  }

  const sessionId = uuidv4();

  try {
    const container = await docker.createContainer({
      Image: CONFIG.DOCKER_IMAGE,
      Tty: true,
      OpenStdin: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ["/bin/bash"],
      HostConfig: {
        Memory: parseMemory(CONFIG.CONTAINER_MEM_LIMIT),
        NanoCpus: Math.floor(CONFIG.CONTAINER_CPU * 1e9),
        NetworkMode: "sandbox-net",         // Isolated Docker network
        ReadonlyRootfs: false,
        AutoRemove: true,                   // Clean up container on exit
        CapDrop: ["ALL"],                   // Drop all Linux capabilities
        CapAdd: ["NET_RAW", "NET_ADMIN"],   // Allow nmap/networking tools
        SecurityOpt: ["no-new-privileges"], // Prevent privilege escalation
        PidsLimit: 100,                     // Limit process count
      },
    });

    await container.start();

    // Schedule auto-kill after timeout
    const timer = setTimeout(
      () => destroySession(sessionId, "Session timed out after 15 minutes"),
      CONFIG.SESSION_TIMEOUT_MS
    );

    activeSessions.set(sessionId, { container, timer, ws: null });

    console.log(`[+] Session created: ${sessionId} (total: ${activeSessions.size})`);
    res.json({ sessionId, timeoutMs: CONFIG.SESSION_TIMEOUT_MS });
  } catch (err) {
    console.error("Failed to create container:", err.message);
    res.status(500).json({ error: "Failed to start sandbox. Please try again." });
  }
});

// ─── WebSocket Terminal ───────────────────────────────────────────────────────

const wss = new WebSocket.Server({ server });

wss.on("connection", async (ws, req) => {
  // Extract sessionId from URL: ws://host/terminal?sessionId=xxx
  const url = new URL(req.url, `http://${req.headers.host}`);
  const sessionId = url.searchParams.get("sessionId");

  const session = activeSessions.get(sessionId);
  if (!session) {
    ws.send("\r\n\x1b[31mInvalid or expired session.\x1b[0m\r\n");
    return ws.close();
  }

  session.ws = ws;
  const { container } = session;

  let exec;
  try {
    // Attach an interactive bash exec to the running container
    exec = await container.exec({
      Cmd: ["/bin/bash"],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
    });
  } catch (err) {
    ws.send(`\r\n\x1b[31mFailed to attach to container: ${err.message}\x1b[0m\r\n`);
    return ws.close();
  }

  const stream = await exec.start({ hijack: true, stdin: true });

  // Container output → WebSocket
  stream.on("data", (chunk) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(chunk);
    }
  });

  stream.on("end", () => {
    destroySession(sessionId, "Shell exited");
  });

  // WebSocket input → Container stdin
  ws.on("message", (data) => {
    try {
      const msg = JSON.parse(data);
      if (msg.type === "input") {
        stream.write(msg.data);
      } else if (msg.type === "resize") {
        exec.resize({ h: msg.rows, w: msg.cols }).catch(() => {});
      }
    } catch {
      // Raw input fallback
      stream.write(data);
    }
  });

  ws.on("close", () => {
    destroySession(sessionId, "Client disconnected");
  });

  ws.on("error", (err) => {
    console.error(`WS error on session ${sessionId}:`, err.message);
    destroySession(sessionId, "WebSocket error");
  });

  console.log(`[~] Terminal attached: ${sessionId}`);
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function destroySession(sessionId, reason) {
  const session = activeSessions.get(sessionId);
  if (!session) return;

  activeSessions.delete(sessionId);
  clearTimeout(session.timer);

  if (session.ws?.readyState === WebSocket.OPEN) {
    session.ws.send(`\r\n\x1b[33m[Sandbox] ${reason}. Session ended.\x1b[0m\r\n`);
    session.ws.close();
  }

  try {
    await session.container.stop({ t: 2 });
  } catch {
    try { await session.container.kill(); } catch {}
  }

  console.log(`[-] Session destroyed: ${sessionId} (${reason})`);
}

function parseMemory(str) {
  const units = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
  const match = str.toLowerCase().match(/^(\d+)([kmg])$/);
  if (!match) return parseInt(str);
  return parseInt(match[1]) * units[match[2]];
}

// ─── Start ────────────────────────────────────────────────────────────────────

server.listen(CONFIG.PORT, () => {
  console.log(`\n🚀 Sandbox server running on port ${CONFIG.PORT}`);
  console.log(`   Allowed origin: ${CONFIG.ALLOWED_ORIGIN}`);
  console.log(`   Max sessions: ${CONFIG.MAX_SESSIONS}`);
  console.log(`   Session timeout: ${CONFIG.SESSION_TIMEOUT_MS / 60000} min\n`);
});

// Graceful shutdown
process.on("SIGTERM", async () => {
  console.log("Shutting down — destroying all sessions...");
  for (const [id] of activeSessions) await destroySession(id, "Server shutting down");
  server.close(() => process.exit(0));
});
