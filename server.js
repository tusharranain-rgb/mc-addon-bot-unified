import express from "express";
import { createServer } from "http";
import https from "https";
import http from "http";
import { Server } from "socket.io";
import mineflayer from "mineflayer";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { createRequire } from "module";

// Import Sonar bypass modules if available in root directory
import bypassDynamic from "./bypass-dynamic.js";
import bypassMineflayer from "./bypass-mineflayer.js";

const customRequire = typeof require !== "undefined" ? require : createRequire(import.meta.url);

let pathfinderPkg = null;
let pathfinder = null;
let Movements = null;
let goals = null;

try {
  pathfinderPkg = customRequire("mineflayer-pathfinder");
  pathfinder = pathfinderPkg?.pathfinder;
  Movements = pathfinderPkg?.Movements;
  goals = pathfinderPkg?.goals;
} catch (e) {
  console.log("[Notice] mineflayer-pathfinder package not installed.");
}

let minecraftData = null;
try {
  minecraftData = customRequire("minecraft-data");
} catch (e) {
  console.log("[Notice] minecraft-data package not installed.");
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: "*" } });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const publicDir = path.join(__dirname, "public");
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}

const PORT = process.env.PORT || 3000;
const MAX_SLOTS = 100;
const DATA_FILE = path.join(__dirname, "bot-slots.json");
const AUTH_FILE = path.join(__dirname, "auth-data.json");
const LOGS_LIMIT = 500;

const inMemoryLogs = [];

function addGlobalLog(msg) {
  const timestamp = new Date().toISOString();
  const formatted = `[${timestamp}] ${msg}`;
  inMemoryLogs.push(formatted);
  if (inMemoryLogs.length > LOGS_LIMIT) inMemoryLogs.shift();
  console.log(msg);
}

const ENC_KEY = crypto.createHash("sha256")
  .update(process.env.SESSION_SECRET || "mc-afk-enc-key-change-me")
  .digest();

function encryptPass(text) {
  if (!text) return null;
  try {
    const iv = crypto.randomBytes(16);
    const c = crypto.createCipheriv("aes-256-cbc", ENC_KEY, iv);
    const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
    return iv.toString("hex") + ":" + enc.toString("hex");
  } catch {
    return null;
  }
}

function decryptPass(enc) {
  if (!enc) return null;
  if (!enc.includes(":")) return enc;
  try {
    const [ivHex, encHex] = enc.split(":");
    const d = crypto.createDecipheriv("aes-256-cbc", ENC_KEY, Buffer.from(ivHex, "hex"));
    return Buffer.concat([d.update(Buffer.from(encHex, "hex")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "kaiser";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin@kaiser";

function loadSlots() {
  try {
    if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  } catch {}
  return {};
}

function saveSlots(slots) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(slots, null, 2), "utf-8");
  } catch {}
}

let slotsData = loadSlots();

function getSlotData(id) {
  return slotsData[String(id)] ?? null;
}

function setSlotData(id, data) {
  slotsData[String(id)] = data;
  saveSlots(slotsData);
}

function deleteSlotData(id) {
  delete slotsData[String(id)];
  saveSlots(slotsData);
}

const botStates = new Map();

function freshState(slotId) {
  return {
    slotId,
    bot: null,
    reconnectTimer: null,
    shouldReconnect: false,
    isReconnecting: false,
    destroyed: true,
    reconnectAttempts: 0,
    startTime: Date.now(),
  };
}

function getState(slotId) {
  const id = String(slotId);
  if (!botStates.has(id)) botStates.set(id, freshState(id));
  return botStates.get(id);
}

function emitStatus(slotId) {
  const state = getState(slotId);
  const data = getSlotData(slotId);
  const status = {
    slotId: String(slotId),
    online: !!state.bot?.entity,
    reconnecting: state.isReconnecting,
    serverHost: data?.host ?? null,
  };
  io.emit("botStatus", status);
  return status;
}

function emitLog(slotId, sender, message) {
  const formatted = `[Slot ${slotId}] [${sender}] ${message}`;
  addGlobalLog(formatted);
  io.emit("botLog", { slotId: String(slotId), sender, message, timestamp: new Date().toISOString() });
}

function cancelReconnect(state) {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
}

function destroyBot(state) {
  if (state.destroyed) return;
  state.destroyed = true;
  const b = state.bot;
  state.bot = null;
  emitStatus(state.slotId);
  try { b?.quit?.(); } catch {}
  try { b?.end?.(); } catch {}
}

function scheduleReconnect(state) {
  cancelReconnect(state);
  if (!state.shouldReconnect) return;
  state.isReconnecting = true;
  emitStatus(state.slotId);
  const delay = 15000; // 15 seconds delay for Sonar bypass recovery
  state.reconnectAttempts++;
  emitLog(state.slotId, "[System]", `🔄 Reconnecting in ${delay / 1000}s...`);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.shouldReconnect) {
      const data = getSlotData(state.slotId);
      if (data) createMineflayerBot(state.slotId, data);
    }
  }, delay);
}

function createMineflayerBot(slotId, cfg) {
  const state = getState(slotId);
  state.destroyed = false;

  const botOptions = {
    host: cfg.host,
    port: Number(cfg.port) || 25565,
    username: cfg.username,
    version: cfg.version && cfg.version !== "auto" ? cfg.version : false,
    auth: "offline",
    hideErrors: false,
    checkTimeoutInterval: 60_000,
  };

  const b = mineflayer.createBot(botOptions);
  state.bot = b;

  // Apply Sonar Bypass plugin if loaded
  try {
    if (typeof bypassMineflayer === "function") {
      bypassMineflayer(b);
      emitLog(slotId, "[Bypass]", "🛡️ Sonar Mineflayer Bypass injected successfully.");
    } else if (bypassMineflayer && typeof bypassMineflayer.inject === "function") {
      bypassMineflayer.inject(b);
      emitLog(slotId, "[Bypass]", "🛡️ Sonar Dynamic Bypass injected successfully.");
    }
  } catch (e) {
    emitLog(slotId, "[Bypass Error]", e.message);
  }

  if (pathfinder) {
    try { b.loadPlugin(pathfinder); } catch {}
  }

  b.once("spawn", () => {
    if (b !== state.bot) return;
    state.reconnectAttempts = 0;
    state.isReconnecting = false;
    emitStatus(slotId);
    emitLog(slotId, "[System]", `✅ Successfully joined ${cfg.host} with Sonar Bypass active!`);

    const rp = decryptPass(cfg.password);
    if (rp) {
      setTimeout(() => {
        if (b !== state.bot) return;
        try { b.chat(`/login ${rp}`); } catch {}
      }, 2000);
    }
  });

  b.on("chat", (username, message) => {
    if (b !== state.bot || username === b.username) return;
    emitLog(slotId, username, message);
  });

  b.on("message", (jsonMsg) => {
    if (b !== state.bot) return;
    const raw = jsonMsg.toString();
    if (raw.trim()) emitLog(slotId, "[Server]", raw);
  });

  b.on("kicked", (reason) => {
    if (b !== state.bot) return;
    emitLog(slotId, "[System]", `❌ Kicked: ${JSON.stringify(reason)}`);
    destroyBot(state);
    scheduleReconnect(state);
  });

  b.on("end", (reason) => {
    if (b !== state.bot) return;
    emitLog(slotId, "[System]", `🔌 Disconnected: ${reason}`);
    destroyBot(state);
    scheduleReconnect(state);
  });
}

function startSlot(slotId) {
  const data = getSlotData(slotId);
  if (!data?.registered) return { ok: false, error: "Slot not registered" };
  const state = getState(slotId);
  state.shouldReconnect = false;
  cancelReconnect(state);
  destroyBot(state);
  state.shouldReconnect = true;
  createMineflayerBot(slotId, data);
  return { ok: true };
}

function stopSlot(slotId) {
  const state = getState(slotId);
  state.shouldReconnect = false;
  cancelReconnect(state);
  destroyBot(state);
  emitStatus(slotId);
  return { ok: true };
}

app.get("/api/slots", (_req, res) => {
  const result = {};
  for (let i = 1; i <= MAX_SLOTS; i++) {
    const id = String(i);
    const data = slotsData[id] ?? null;
    const state = getState(id);
    result[id] = {
      registered: data?.registered ?? false,
      username: data?.username ?? null,
      host: data?.host ?? null,
      online: !!state.bot?.entity,
      reconnecting: state.isReconnecting,
    };
  }
  res.json(result);
});

app.post("/api/slot/:id/register", (req, res) => {
  const id = req.params.id;
  const { host, port, version, username, password } = req.body;
  if (!host || !username) {
    res.status(400).json({ error: "host and username required" });
    return;
  }
  setSlotData(id, {
    host,
    port: Number(port) || 25565,
    version: version || "auto",
    username,
    password: encryptPass(password),
    registered: true,
  });
  res.json({ ok: true });
});

app.post("/api/slot/:id/start", (req, res) => {
  res.json(startSlot(req.params.id));
});

app.post("/api/slot/:id/stop", (req, res) => {
  res.json(stopSlot(req.params.id));
});

app.get("/ping", (_req, res) => res.send("pong"));
app.get("/health", (_req, res) => res.json({ status: "ok", uptime: process.uptime() }));

app.get("/", (_req, res) => {
  res.send(`<h1>Minecraft Sonar Bypass Bot Active</h1><p><a href="/logs">View Logs</a></p>`);
});

app.get("/logs", (_req, res) => {
  res.send(`<pre>${inMemoryLogs.join("\n")}</pre><script>setTimeout(()=>location.reload(),3000);</script>`);
});

httpServer.listen(PORT, () => {
  addGlobalLog(`Server running on port ${PORT}`);
});
