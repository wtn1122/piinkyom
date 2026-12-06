import express from "express";
import cors from "cors";
import qrcode from "qrcode";
import pino from "pino";
import { mkdir, rm, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import * as baileysNs from "@whiskeysockets/baileys";

// Baileys changes its export shape between versions (CommonJS vs ESM). Read
// every helper from the namespace first, then from its default export, so a
// version bump never brings the server down with "makeWASocket is not a function".
const baileysDefault = baileysNs.default;
const pick = (key) => baileysNs[key] ?? baileysDefault?.[key];
const makeWASocket =
  pick("makeWASocket") ||
  (typeof baileysDefault === "function" ? baileysDefault : baileysDefault?.default);
const useMultiFileAuthState = pick("useMultiFileAuthState");
const DisconnectReason = pick("DisconnectReason");
const fetchLatestBaileysVersion = pick("fetchLatestBaileysVersion");
const downloadMediaMessage = pick("downloadMediaMessage");
const Browsers = pick("Browsers");

if (typeof makeWASocket !== "function") {
  throw new TypeError("Baileys socket export could not be loaded");
}

const PORT = process.env.PORT || 3000;
const SERVICE_TOKEN = process.env.SERVICE_TOKEN || "change-me";
// مجلد التخزين: يجرّب AUTH_DIR ثم /data/auth ثم مجلد داخل المشروع.
// هكذا لا يتوقف السيرفر أبداً بخطأ EACCES (مثل Render بدون قرص /data).
import { access, constants as fsConstants } from "node:fs/promises";
async function pickWritableDir() {
  const candidates = [process.env.AUTH_DIR, "/data/auth", "/var/data/auth", path.join(process.cwd(), "data", "auth"), path.join("/tmp", "wa-data", "auth")].filter(Boolean);
  for (const dir of candidates) {
    try {
      await mkdir(dir, { recursive: true });
      await access(dir, fsConstants.W_OK);
      return dir;
    } catch (e) {
      console.warn("storage dir not usable:", dir, e?.code || e?.message);
    }
  }
  throw new Error("no writable storage directory");
}
const AUTH_DIR = await pickWritableDir();
const DATA_DIR = path.dirname(AUTH_DIR);
const INBOX_FILE = path.join(DATA_DIR, "inbox.json");
const MEDIA_DIR = path.join(DATA_DIR, "media");
console.log("storage directory:", DATA_DIR);
const MAX_PER_CHAT = 500;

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


/* ===================== صندوق الوارد: حفظ كل الرسائل ===================== */
let inbox = {};
let saveTimer = null;
async function loadInbox() {
  try { inbox = JSON.parse(await readFile(INBOX_FILE, "utf8")) || {}; } catch { inbox = {}; }
}
function saveInbox() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try { await writeFile(INBOX_FILE, JSON.stringify(inbox)); } catch (e) { console.error("inbox save", e); }
  }, 1500);
}
// يفكّ كل أغلفة الرسائل (مؤقتة، عرض مرة واحدة، مستند بتعليق، معدّلة...)
function unwrap(m) {
  let x = m?.message || {};
  for (let i = 0; i < 5; i++) {
    const inner = x.ephemeralMessage?.message || x.viewOnceMessage?.message || x.viewOnceMessageV2?.message || x.viewOnceMessageV2Extension?.message || x.documentWithCaptionMessage?.message || x.editedMessage?.message || x.deviceSentMessage?.message;
    if (!inner) break;
    x = inner;
  }
  return x;
}
function msgText(m) {
  const x = unwrap(m);
  return x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || x.documentMessage?.caption || x.documentMessage?.fileName ||
    x.buttonsResponseMessage?.selectedDisplayText || x.listResponseMessage?.title || x.templateButtonReplyMessage?.selectedDisplayText ||
    (x.imageMessage ? "📷 صورة" : "") || (x.videoMessage ? "🎬 فيديو" : "") || (x.audioMessage ? "🎤 رسالة صوتية" : "") || (x.stickerMessage ? "ملصق" : "") ||
    (x.locationMessage ? "📍 موقع" : "") || (x.contactMessage ? "👤 جهة اتصال" : "") || (x.reactionMessage?.text ? "تفاعل " + x.reactionMessage.text : "") || "";
}
function isImage(m) { return !!unwrap(m).imageMessage; }

// واتساب الحديث يرسل كثيراً من المحادثات بمعرّف @lid بدل رقم الهاتف.
// النسخ القديمة كانت تتجاهلها كلياً — وهذا سبب عدم ظهور الرسائل.
const lidMap = {}; // lid -> pn jid
function rememberLid(lid, pn) {
  if (lid && pn && lid.endsWith("@lid") && pn.endsWith("@s.whatsapp.net") && lidMap[lid] !== pn) { lidMap[lid] = pn; mergeLid(lid, pn); }
}
function mergeLid(lid, pn) {
  const a = inbox[lid]; if (!a) return;
  const b = inbox[pn] || { jid: pn, name: a.name, unread: 0, lastAt: 0, messages: [] };
  const ids = new Set(b.messages.map((m) => m.id));
  for (const m of a.messages) if (!ids.has(m.id)) b.messages.push(m);
  b.messages.sort((x, y) => x.at - y.at);
  b.unread = (b.unread || 0) + (a.unread || 0); b.lastAt = Math.max(b.lastAt, a.lastAt); b.name = b.name || a.name;
  inbox[pn] = b; delete inbox[lid]; saveInbox();
}
function chatJid(key) {
  let jid = key?.remoteJid || "";
  const alt = key?.remoteJidAlt || key?.senderPn || key?.participantPn || "";
  if (jid.endsWith("@lid")) {
    const pn = alt && alt.includes("@s.whatsapp.net") ? alt : alt && /^\d+$/.test(alt) ? alt + "@s.whatsapp.net" : lidMap[jid];
    if (pn) { rememberLid(jid, pn); jid = pn; }
  }
  if (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid")) return jid.replace(/:\d+@/, "@");
  return ""; // مجموعات، حالات، بث — نتجاهلها
}
function record(jid, entry, name, countUnread) {
  if (!inbox[jid]) inbox[jid] = { jid, name: "", unread: 0, lastAt: 0, messages: [] };
  const c = inbox[jid];
  if (name && !entry.fromMe) c.name = name;
  if (c.messages.some((m) => m.id === entry.id)) return;
  c.messages.push(entry);
  if (c.messages.length > 1 && entry.at < c.messages[c.messages.length - 2].at) c.messages.sort((a, b) => a.at - b.at);
  if (c.messages.length > MAX_PER_CHAT) c.messages = c.messages.slice(-MAX_PER_CHAT);
  c.lastAt = Math.max(c.lastAt, entry.at);
  if (!entry.fromMe && countUnread) c.unread = (c.unread || 0) + 1;
  saveInbox();
}
async function onMessages(messages, { live }) {
  for (const m of messages || []) {
    try {
      if (!m?.key?.id || !m.message) continue;
      if (m.message.protocolMessage || m.message.senderKeyDistributionMessage && Object.keys(m.message).length === 1) continue;
      const jid = chatJid(m.key);
      if (!jid) continue;
      const id = m.key.id;
      const at = Number(m.messageTimestamp?.low ?? m.messageTimestamp ?? 0) * 1000 || Date.now();
      const entry = { id, fromMe: !!m.key.fromMe, text: msgText(m), at };
      // الصور: تُنزَّل للرسائل الحية وآخر 3 أيام من السجل فقط (لتوفير المساحة)
      if (isImage(m) && (live || Date.now() - at < 3 * 86400000)) {
        try {
          const buf = await downloadMediaMessage(m, "buffer", {}, { reuploadRequest: sock?.updateMediaMessage, logger: pino({ level: "silent" }) });
          await mkdir(MEDIA_DIR, { recursive: true });
          await writeFile(path.join(MEDIA_DIR, id.replace(/[^A-Za-z0-9_-]/g, "") + ".jpg"), buf);
          entry.image = id.replace(/[^A-Za-z0-9_-]/g, "");
        } catch (e) { console.error("media", e?.message); }
      }
      if (!entry.text && !entry.image) continue;
      record(jid, entry, m.pushName || "", live);
    } catch (e) { console.error("message skipped", e?.message); }
  }
}
function onContacts(list) {
  for (const c of list || []) {
    if (c?.lid && c?.id) rememberLid(c.lid, c.id);
    if (c?.id?.endsWith?.("@lid") && c?.phoneNumber) rememberLid(c.id, c.phoneNumber.includes("@") ? c.phoneNumber : c.phoneNumber + "@s.whatsapp.net");
    const id = c?.id && inbox[c.id] ? c.id : lidMap[c?.id];
    const nm = c?.name || c?.notify || c?.verifiedName;
    if (id && inbox[id] && nm && !inbox[id].name) { inbox[id].name = nm; saveInbox(); }
  }
}
let historyStats = { batches: 0, messages: 0, lastAt: 0 };
await loadInbox();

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
  const { version } = await fetchLatestBaileysVersion();
  const nextSocket = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: "silent" }),
    // متصفح "Desktop" ضروري كي يرسل واتساب سجل المحادثات السابقة عند الربط
    browser: Browsers ? Browsers.macOS("Desktop") : ["Mac OS", "Desktop", "14.4.1"],
    markOnlineOnConnect: false,
    shouldSyncHistoryMessage: () => true,
    getMessage: async () => undefined,
  });
  sock = nextSocket;

  nextSocket.ev.on("creds.update", saveCreds);
  // كل الرسائل: الحية (notify) والمُلحقة (append) — لا نتجاهل أي نوع
  nextSocket.ev.on("messages.upsert", (u) => onMessages(u.messages, { live: u.type === "notify" }).catch(console.error));
  // سجل المحادثات السابقة يصل هنا بعد الربط
  nextSocket.ev.on("messaging-history.set", ({ messages, contacts }) => {
    onContacts(contacts);
    historyStats = { batches: historyStats.batches + 1, messages: historyStats.messages + (messages?.length || 0), lastAt: Date.now() };
    console.log("history batch", messages?.length || 0);
    onMessages(messages, { live: false }).catch(console.error);
  });
  nextSocket.ev.on("contacts.upsert", onContacts);
  nextSocket.ev.on("contacts.update", onContacts);
  nextSocket.ev.on("chats.phoneNumberShare", (u) => rememberLid(u?.lid, u?.jid));
  nextSocket.ev.on("connection.update", async (u) => {
    if (myGeneration !== generation) return;
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      lastQr = await qrcode.toDataURL(qr);
      connected = false;
    }
    if (connection === "open") {
      connected = true;
      lastQr = "";
      startupError = "";
      console.log("WhatsApp connected ✅");
    }
    if (connection === "close") {
      connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log("connection closed", code);
      if (code !== DisconnectReason.loggedOut) {
        reconnectTimer = setTimeout(() => start().catch(console.error), 5000);
      }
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
start().catch((e) => console.error("start failed", e));

function auth(req, res, next) {
  const h = req.headers.authorization || "";
  if (h !== "Bearer " + SERVICE_TOKEN) return res.status(401).json({ error: "unauthorized" });
  next();
}

app.get("/", (_req, res) => res.json({ ok: true, service: "whatsapp-notifier", version: "5.2.1", storage: DATA_DIR }));

app.get("/status", auth, (_req, res) => {
  res.json({
    ok: !startupError,
    connected,
    status: startupError ? "error" : connected ? "connected" : starting ? "starting" : "waiting",
    error: startupError || undefined,
    qr: lastQr || undefined,
    persistentAuth: !AUTH_DIR.startsWith("/tmp") && !AUTH_DIR.startsWith(process.cwd()),
    storage: DATA_DIR,
    serverVersion: "5.2.0",
    chats: Object.keys(inbox).length,
    history: historyStats,
  });
});

app.get("/qr", auth, (_req, res) => res.json({ qr: lastQr || null, connected }));

app.post("/send", auth, async (req, res) => {
  try {
    const { to, message } = req.body || {};
    if (!to || !message) return res.status(400).json({ error: "to & message required" });
    if (!sock || !connected) return res.status(503).json({ error: "whatsapp not connected" });
    const jid = String(to).includes("@") ? String(to) : String(to).replace(/\D/g, "") + "@s.whatsapp.net";
    const sent = await sock.sendMessage(jid, { text: String(message) });
    record(jid, { id: sent?.key?.id || String(Date.now()), fromMe: true, text: String(message), at: Date.now() }, "", false);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e?.message || "send failed" });
  }
});

app.get("/chats", auth, (_req, res) => {
  const list = Object.values(inbox)
    .map((c) => ({ jid: c.jid, name: c.name, unread: c.unread || 0, lastAt: c.lastAt, last: c.messages[c.messages.length - 1] || null, count: c.messages.length }))
    .sort((a, b) => b.lastAt - a.lastAt);
  res.json({ ok: true, chats: list });
});

app.get("/messages", auth, (req, res) => {
  const c = inbox[String(req.query.jid || "")];
  res.json({ ok: true, messages: c ? c.messages : [], name: c?.name || "" });
});

app.post("/read", auth, (req, res) => {
  const c = inbox[String(req.body?.jid || "")];
  if (c) { c.unread = 0; saveInbox(); }
  res.json({ ok: true });
});

// الصور: تُطلب بالتوكن في الرابط لأن وسم <img> لا يرسل ترويسات
app.get("/media/:id", async (req, res) => {
  if (req.query.token !== SERVICE_TOKEN) return res.status(401).end();
  const id = String(req.params.id).replace(/[^A-Za-z0-9_-]/g, "");
  try {
    const buf = await readFile(path.join(MEDIA_DIR, id + ".jpg"));
    res.set("content-type", "image/jpeg").set("cache-control", "private, max-age=86400").send(buf);
  } catch { res.status(404).end(); }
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
  await start();
  res.json({ ok: true, message: "logged out; new QR is being generated" });
});

app.post("/restart", auth, async (_req, res) => {
  connected = false;
  lastQr = "";
  await start();
  res.json({ ok: true, message: "connection reinitialized; saved session preserved" });
});

app.post("/clear", auth, async (_req, res) => {
  inbox = {};
  for (const k of Object.keys(lidMap)) delete lidMap[k];
  try { await writeFile(INBOX_FILE, "{}"); } catch {}
  await rm(MEDIA_DIR, { recursive: true, force: true }).catch(() => {});
  res.json({ ok: true, message: "inbox cleared" });
});

app.listen(PORT, () => console.log("listening on " + PORT));
