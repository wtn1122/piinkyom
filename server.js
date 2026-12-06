import express from "express";
import cors from "cors";
import qrcode from "qrcode";
import pino from "pino";
import { mkdir, rm } from "node:fs/promises";
import * as baileysNs from "@whiskeysockets/baileys";

// \u0646\u0642\u0631\u0623 \u0643\u0644 \u0627\u0644\u0623\u0634\u0643\u0627\u0644 \u0627\u0644\u0645\u0645\u0643\u0646\u0629 \u0644\u062A\u0635\u062F\u064A\u0631 \u0627\u0644\u0645\u0643\u062A\u0628\u0629 (ESM / CommonJS) \u062D\u062A\u0649 \u0644\u0627 \u064A\u062A\u0639\u0637\u0644 \u0627\u0644\u0633\u064A\u0631\u0641\u0631 \u0628\u0639\u062F \u0627\u0644\u062A\u062D\u062F\u064A\u062B
const baileys = { ...(baileysNs.default && typeof baileysNs.default === "object" ? baileysNs.default : {}), ...baileysNs };
const makeWASocket =
  baileys.makeWASocket ||
  (typeof baileysNs.default === "function" ? baileysNs.default : baileysNs.default?.default);
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } = baileys;

if (typeof makeWASocket !== "function") {
  throw new TypeError("Baileys socket export could not be loaded");
}

const PORT = process.env.PORT || 3000;
const SERVICE_TOKEN = process.env.SERVICE_TOKEN || "change-me";
const AUTH_DIR = process.env.AUTH_DIR || "./auth";

if (SERVICE_TOKEN === "change-me") {
  console.error("SERVICE_TOKEN must be configured");
  process.exit(1);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

let sock = null;
let connected = false;
let lastQr = "";
let starting = null;
let reconnectTimer = null;
let generation = 0;
let startupError = "";
let lastReason = "";
let failCount = 0;

async function stopSocket() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = sock;
  sock = null;
  if (!current) return;
  try { current.ev.removeAllListeners(); } catch {}
  try { current.ws?.close(); } catch {}
  try { current.end?.(new Error("reinitialize")); } catch {}
}

async function start() {
  if (starting) return starting;
  const myGeneration = ++generation;
  startupError = "";
  starting = (async () => {
  await mkdir(AUTH_DIR, { recursive: true });
  await stopSocket();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  // \u0644\u0627 \u0646\u0633\u0645\u062D \u0644\u0641\u0634\u0644 \u062C\u0644\u0628 \u0627\u0644\u0625\u0635\u062F\u0627\u0631 \u0623\u0646 \u064A\u0648\u0642\u0641 \u0627\u0644\u0633\u064A\u0631\u0641\u0631 \u0628\u0627\u0644\u0643\u0627\u0645\u0644
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch (e) {
    console.warn("fetchLatestBaileysVersion failed, using bundled version", e?.message);
  }
  const nextSocket = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: "silent" }),
    browser: Browsers?.macOS ? Browsers.macOS("Desktop") : ["Mac OS", "Desktop", "10.15.7"],
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
    qrTimeout: 60000,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  sock = nextSocket;

  nextSocket.ev.on("creds.update", saveCreds);
  nextSocket.ev.on("connection.update", async (u) => {
    if (myGeneration !== generation) return;
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      lastQr = await qrcode.toDataURL(qr, { margin: 1, width: 360 });
      connected = false;
      lastReason = "qr";
      failCount = 0;
    }
    if (connection === "open") {
      connected = true;
      lastQr = "";
      startupError = "";
      lastReason = "connected";
      failCount = 0;
      console.log("WhatsApp connected \u2705");
    }
    if (connection === "close") {
      connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log("connection closed", code);
      lastReason = "closed:" + (code || "unknown");
      failCount++;
      // \u0627\u0644\u062C\u0644\u0633\u0629 \u0645\u0646\u062A\u0647\u064A\u0629 \u0623\u0648 \u062A\u0627\u0644\u0641\u0629 (401 / 403 / 405 / 500 \u0623\u0648 \u0641\u0634\u0644 \u0645\u062A\u0643\u0631\u0631 \u0628\u062F\u0648\u0646 QR):
      // \u0646\u062D\u0630\u0641 \u0627\u0644\u062C\u0644\u0633\u0629 \u0648\u0646\u0628\u062F\u0623 \u0645\u0646 \u062C\u062F\u064A\u062F \u062D\u062A\u0649 \u064A\u0638\u0647\u0631 \u0631\u0645\u0632 QR \u0628\u062F\u0644\u0627\u064B \u0645\u0646 \u0627\u0644\u062A\u0648\u0642\u0641 \u0644\u0644\u0623\u0628\u062F.
      const badSession =
        code === DisconnectReason.loggedOut ||
        code === DisconnectReason.badSession ||
        code === 403 || code === 405 || code === 500 ||
        (!lastQr && failCount >= 3);
      if (badSession) {
        console.log("session invalid \u2014 wiping auth to generate a fresh QR");
        lastQr = "";
        failCount = 0;
        rm(AUTH_DIR, { recursive: true, force: true }).catch(() => {});
      }
      reconnectTimer = setTimeout(() => start().catch(console.error), badSession ? 1500 : 4000);
    }
  });
  })();
  try {
    await starting;
  } catch (error) {
    startupError = error?.message || String(error);
    connected = false;
    console.error("start failed", error);
    throw error;
  } finally {
    starting = null;
  }
}
start().catch((e) => {
  console.error("start failed", e);
  reconnectTimer = setTimeout(() => start().catch(console.error), 10000);
});

function auth(req, res, next) {
  const h = req.headers.authorization || "";
  if (h !== "Bearer " + SERVICE_TOKEN) return res.status(401).json({ error: "unauthorized" });
  next();
}

app.get("/", (_req, res) => res.json({ ok: true, service: "whatsapp-notifier" }));

app.get("/status", auth, (_req, res) => {
  res.json({
    ok: !startupError,
    connected,
    status: startupError ? "error" : connected ? "connected" : starting ? "starting" : "waiting",
    error: startupError || undefined,
    qr: lastQr || undefined,
    reason: lastReason || undefined,
    persistentAuth: AUTH_DIR.startsWith("/var/data/") || AUTH_DIR.startsWith("/data/"),
  });
});

app.get("/qr", auth, (_req, res) => res.json({ qr: lastQr || null, connected }));

app.post("/send", auth, async (req, res) => {
  try {
    const { to, message } = req.body || {};
    if (!to || !message) return res.status(400).json({ error: "to & message required" });
    if (!sock || !connected) return res.status(503).json({ error: "whatsapp not connected" });
    const jid = String(to).replace(/\D/g, "") + "@s.whatsapp.net";
    await sock.sendMessage(jid, { text: String(message) });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e?.message || "send failed" });
  }
});

app.post("/logout", auth, async (_req, res) => {
  try {
    await sock?.logout();
  } catch {}
  generation++;
  await stopSocket();
  await rm(AUTH_DIR, { recursive: true, force: true });
  connected = false;
  lastQr = "";
  start().catch(console.error);
  res.json({ ok: true, message: "logged out; new QR is being generated" });
});

app.post("/restart", auth, async (_req, res) => {
  connected = false;
  lastQr = "";
  generation++;
  await stopSocket();
  start().catch(console.error);
  res.json({ ok: true, message: "connection reinitialized; saved session preserved" });
});

app.listen(PORT, () => console.log("listening on " + PORT));
