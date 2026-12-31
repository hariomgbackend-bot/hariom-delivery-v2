import express from "express";
import helmet from "helmet";
import compression from "compression";
import { sanitizeRequest } from "./middleware/sanitize.js";

import cors from "cors";
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import db from "./firestore.js";
import { storage } from "./storage.js";
import fetch from "node-fetch";
import multer from "multer";
import { ref, uploadBytes, getDownloadURL, deleteObject } from "firebase/storage";
import {  collection, addDoc, getDocs, Timestamp,
  doc, getDoc, updateDoc, deleteDoc,
  query, where, orderBy, setDoc, getCountFromServer, limit, runTransaction, increment, writeBatch, deleteField
} from "firebase/firestore";
import { createHash, createHmac } from "crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcrypt";
import dotenv from "dotenv";
import admin from "firebase-admin";
import { createRequire } from "module";
import path from "path";
import rateLimit from "express-rate-limit";
import cron from "node-cron";
import Groq from "groq-sdk";
import { createWorker } from "tesseract.js";
import sharp from "sharp";
import { readBarcodes } from "zxing-wasm/reader";
import whatsappRouter from "./routes/whatsapp.js";
import { createApp as createGbpApp } from "./gbp-server/dist/app.js";
import { searchPlace } from "./gbp-server/dist/services/places.js";

dotenv.config();

const require = createRequire(import.meta.url);
let serviceAccount;
try {
  serviceAccount = require("./firebase-service-account.json");
} catch (e) {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const JWT_SECRET       = process.env.JWT_SECRET;
const JWT_EXPIRY       = "8h";
const WHATSAPP_TOKEN   = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID  = process.env.PHONE_NUMBER_ID;
const FAST2SMS_API_KEY = process.env.FAST2SMS_API_KEY;
const OPENWEATHER_API_KEY = process.env.OPENWEATHER_API_KEY || "";

/* ntfy — a native alarm channel that rings even when staff.html is closed
   or the phone is locked. The topic name is the only secret; keep it random. */
const NTFY_URL   = (process.env.NTFY_URL || "https://ntfy.sh").replace(/\/+$/, "");
const NTFY_ENV_TOPIC = (process.env.NTFY_TOPIC || "").trim().replace(/[^A-Za-z0-9_-]/g, "");
/* No NTFY_TOPIC in the environment is not an error: derive a stable, secret
   topic from JWT_SECRET so the alarm works with zero configuration. Anyone
   without the JWT secret cannot guess the topic. Add NTFY_TOPIC only if you
   want to control the name. */
const NTFY_TOPIC = NTFY_ENV_TOPIC || (process.env.JWT_SECRET
  ? "hariom-" + createHmac("sha256", process.env.JWT_SECRET).update("ntfy-buzz-topic").digest("hex").slice(0, 20)
  : "");
const NTFY_TOPIC_SOURCE = NTFY_ENV_TOPIC ? "env" : (NTFY_TOPIC ? "derived" : "none");
const NTFY_TOKEN = (process.env.NTFY_TOKEN || "").trim();
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "https://hariom-delivery-v2.onrender.com").replace(/\/+$/, "");

const upload = multer({ storage: multer.memoryStorage() });
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const app = express();
app.set("trust proxy", 1); // Required on Render — sits behind a reverse proxy
app.use(cors({
  origin: (origin, callback) => {
    const allowed = [
      'https://hariom-delivery.onrender.com',
      'https://hariom-delivery-v2.onrender.com',
      'https://hariom-delivery.web.app'
    ];
    // Allow requests with no origin (same-origin, curl, Postman), any localhost
    // port for local development, and the custom domain — hariomelectronics.shop
    // plus any subdomain of it (e.g. enquiry.hariomelectronics.shop).
    const ownDomain = /^https:\/\/([a-z0-9-]+\.)*hariomelectronics\.shop$/i;
    if (!origin || allowed.includes(origin) || ownDomain.test(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      callback(null, true);
    } else {
      callback(new Error(`CORS: origin ${origin} not allowed`));
    }
  },
  credentials: true
}));
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression({
  // Server-Sent Events must go out uncompressed. gzip buffers the stream, so
  // the browser's EventSource stays in CONNECTING and never delivers an event.
  filter: (req, res) => {
    const ct = res.getHeader("Content-Type");
    if (typeof ct === "string" && ct.startsWith("text/event-stream")) return false;
    return compression.filter(req, res);
  }
}));
app.use(express.json({
  limit: "10mb",
  verify: (req, _res, buf) => { req.rawBody = buf.toString(); }
}));
app.use(sanitizeRequest);
app.use("/whatsapp", whatsappRouter);

// ── GBPilot (gbp-server) — same-process mount ──
app.use(createGbpApp());

/* ════════════════════════════════════════════════
   STATIC FILE SECURITY — block sensitive files/paths
   express.static(".") would otherwise serve source,
   secrets and dev artifacts. Anything not explicitly
   allowed below is 404'd before reaching static serving.
   (Frontend only legitimately needs HTML/CSS/JS/JSON
    manifests/icons and the two service workers.)
════════════════════════════════════════════════ */
const BLOCKED_EXACT = new Set([
  "/.env", "/server.js", "/bridge.js", "/watcher.js",
  "/firestore.js", "/storage.js", "/firebase.js",
  "/firebase.json", "/.firebaserc", "/firebase-service-account.json",
  "/package.json", "/package-lock.json", "/firestore.indexes.json",
  "/extraction-report.json", "/Hariom_Electronics_Sheet.xlsx", "/nul"
]);
const BLOCKED_PREFIXES = [
  "/.git/", "/node_modules/", "/scripts/", "/Bridge/", "/BridgePackage/",
  "/bridgeInstaller/", "/watcher-setup/", "/Working TDLs/", "/tallysync/",
  "/invoices/", "/.agents/", "/gbp-server/"
];
const BLOCKED_EXT = new Set([".log", ".zip", ".tgz", ".pem", ".key"]);

app.use((req, res, next) => {
  const p = req.path;
  if (
    BLOCKED_EXACT.has(p) ||
    BLOCKED_PREFIXES.some(prefix => p.startsWith(prefix)) ||
    BLOCKED_EXT.has(path.extname(p).toLowerCase()) ||
    /^\/_/.test(p) // leading-underscore dev/test artifacts
  ) {
    return res.status(404).end();
  }
  next();
});

/* ════════════════════════════════════════════════
   STATIC SERVING + CACHE HEADERS
   - Long-lived, revalidated cache for hashed/static
     assets (CSS/JS/icons/manifests) → repeat-visit speed
   - HTML kept "no-cache" so new deploys show instantly
════════════════════════════════════════════════ */
const LONG_CACHE_EXT = new Set([
  ".css", ".js", ".png", ".jpg", ".jpeg", ".svg",
  ".webp", ".woff2", ".ico", ".webmanifest", ".json"
]);
// Service workers must never be long-cached — the browser checks the
// registry on every update and a long max-age can delay activation of a
// fixed worker. Serve them with no-cache so fixes go live immediately.
const SW_FILES = ["./service-worker.js", "/service-worker.js", "./firebase-messaging-sw.js", "/firebase-messaging-sw.js", "./enquiry-sw.js", "/enquiry-sw.js"];

app.use(express.static(".", {
  setHeaders: (res, filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    if (SW_FILES.includes(filePath)) {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    } else if (LONG_CACHE_EXT.has(ext)) {
      res.setHeader(
        "Cache-Control",
        "public, max-age=86400, stale-while-revalidate=604800"
      );
    } else if (ext === ".html") {
      res.setHeader("Cache-Control", "no-cache");
    }
  }
}));

// ── GBPilot dashboard at /gbp/ ──
app.use("/gbp", express.static("gbp-server/public", {
  setHeaders: (res, filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    if (LONG_CACHE_EXT.has(ext)) {
      res.setHeader(
        "Cache-Control",
        "public, max-age=86400, stale-while-revalidate=604800"
      );
    } else if (ext === ".html") {
      res.setHeader("Cache-Control", "no-cache");
    }
  }
}));

/* The bare root serves the driver app — except on the public enquiry host,
   where it serves the enquiry form (so https://enquiry.<domain>/ works too).
   Set ENQUIRY_HOST="a.com,b.com" to pin extra hostnames; any "enquiry.*" host
   is recognised automatically. */
const ENQUIRY_HOSTS = (process.env.ENQUIRY_HOST || "")
  .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
function isEnquiryHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return ENQUIRY_HOSTS.includes(h) || /^enquiry\./i.test(h);
}

app.get("/", (req, res) => {
  if (isEnquiryHost(req.hostname)) return res.sendFile(path.join(process.cwd(), "enquiry.html"));
  res.sendFile(process.cwd() + "/driver_interface.html");
});

/* ════════════════════════════════════════════════
   NO-CACHE FOR DYNAMIC RESPONSES
   Every API/HTML response below this point must never be
   stored by the browser HTTP cache. Without this, browsers
   heuristically cache GET JSON (e.g. /service/tickets,
   /deliveries) and re-serve a stale "yesterday" snapshot on
   a plain reload (F5) — only a hard refresh (Ctrl+Shift+R)
   bypasses it. The service worker still provides offline
   caching for the app shell independently of this header.
════════════════════════════════════════════════════ */
app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
});

/* ════════════════════════════════════════════════
   IST DATE HELPER
════════════════════════════════════════════════ */
function todayIST() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().split("T")[0];
}

function statusForETA(etaString) {
  if (!etaString) return "pending";
  return etaString.slice(0, 10) > todayIST() ? "booked" : "pending";
}

/* ════════════════════════════════════════════════
   TALLY AUTO-ETA
   Tally has no delivery-date field, so when a DO is
   auto-created from the TDL push we need a sensible
   default the accountant can adjust afterwards:
     - now + 3 hours, normally
     - if it's already 7 PM (19:00) IST or later,
       push it to next day 11:30 AM instead
════════════════════════════════════════════════ */
function tallyAutoETA() {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(Date.now() + IST_OFFSET_MS); // UTC getters read as IST wall-clock
  let target;
  if (istNow.getUTCHours() >= 19) {
    target = new Date(istNow.getTime());
    target.setUTCDate(target.getUTCDate() + 1);
    target.setUTCHours(11, 30, 0, 0);
  } else {
    target = new Date(istNow.getTime() + 3 * 60 * 60 * 1000);
  }
  return target.toISOString().slice(0, 16); // "YYYY-MM-DDTHH:mm" IST wall-clock string
}

/* ════════════════════════════════════════════════
   SELF-PICKUP ETA — straight now + 3h, no 7 PM
   cutoff/next-day bump. A self-pickup customer can
   collect from the counter any time, even at night,
   so the auto-ETA shouldn't push them to "tomorrow".
════════════════════════════════════════════════ */
function selfPickupETA() {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(Date.now() + IST_OFFSET_MS);
  const target = new Date(istNow.getTime() + 3 * 60 * 60 * 1000);
  return target.toISOString().slice(0, 16);
}

/* ════════════════════════════════════════════════
   TALLY AUTO INVOICE NUMBER NORMALIZATION
   Tally sometimes pushes invoice numbers like
   "2026-27/2000188<Auto>" (or "&lt;Auto&gt;") when
   auto-numbering is on. The <Auto> marker just means Tally
   assigned the number itself — we strip the marker and keep
   the number as-is: "2026-27/2000188<Auto>" →
   "2026-27/2000188". (No +1 — the marker value is the number.)
   Only applies when the <Auto> marker is present; plain
   numbers like "2026-27/1002120" pass through untouched.
════════════════════════════════════════════════ */
function normalizeTallyInvoiceNumber(inv) {
  if (!inv) return inv;
  const s = String(inv).trim();
  // HTML-escaped <Auto> (from XML) or raw <Auto> (from JSON/TDL)
  if (!/<Auto>|&lt;Auto&gt;/i.test(s)) return s;

  // Strip the marker, keep the number as-is (no +1)
  return s.replace(/<Auto>|&lt;Auto&gt;/gi, "").trim();
}

/* ── Tally DO "serial / note" field ──
   The item description (Basicuserdescription → HARIOMSRNO) is used loosely:
   sometimes a serial, sometimes text like "Under Exchange", sometimes both.
   Split it into an alphanumeric serial (must contain a digit) and an
   exchange instruction. */
function parseTallySerialNote(raw, fallbackSerial) {
  const text = String(raw || "").trim();
  if (!text) return { serial: fallbackSerial || "", instruction: "none" };

  const exchange =
    /exchang|\bexch\b|\bund[.\-_ ]?exch/i.test(text) ||
    /\bold\s*(item|product|unit|machine|ac|fridge)\b/i.test(text) ||
    /\bbring\s*old\b/i.test(text);

  const tokens = text
    .split(/[\s,;:/|()\[\]]+/)
    .map(t => t.replace(/[^A-Za-z0-9-]/g, ""))
    .filter(Boolean);
  // A serial is a token with at least one digit and a reasonable length;
  // plain words ("Under", "Exchange") never qualify.
  const serialToken = tokens.find(t => t.length >= 5 && /[0-9]/.test(t));

  return {
    serial: serialToken ? serialToken.toUpperCase() : (fallbackSerial || ""),
    instruction: exchange ? "Bring Old exchange item" : "none",
  };
}

/* ════════════════════════════════════════════════
   CRON — 6:00 AM IST daily
   Flips booked → pending when delivery date arrives
════════════════════════════════════════════════ */
cron.schedule("30 0 * * *", async () => {
  try {
    const today = todayIST();
    console.log(`[CRON] booked→pending flip for ${today}`);
    const snap = await getDocs(query(collection(db, "deliveries"), where("status", "==", "booked")));
    let flipped = 0;
    for (const d of snap.docs) {
      const eta = d.data().estimated_delivery_time;
      if (eta && eta.slice(0, 10) <= today) {
        await updateDoc(doc(db, "deliveries", d.id), { status: "pending" });
        flipped++;
      }
    }
    console.log(`[CRON] Flipped ${flipped} deliveries`);
  } catch (err) {
    console.error("[CRON] error:", err.message);
  }
}, { timezone: "Asia/Kolkata" });

/* ════════════════════════════════════════════════
   STALE TICKET REMINDER — runs every day at 9am IST
   If any ticket has been open/assigned/in_progress
   for 48+ hours without update, push admin + accountant
════════════════════════════════════════════════ */
cron.schedule("0 9 * * *", async () => {
  try {
    const cutoff  = Timestamp.fromMillis(Date.now() - 48 * 60 * 60 * 1000);
    const snap    = await getDocs(query(
      collection(db, "service_tickets"),
      where("status", "in", ["new", "open"])
    ));
    const stale   = snap.docs.filter(d => {
      const upd = d.data().updated_at || d.data().created_at;
      return upd && upd.seconds < cutoff.seconds;
    });
    if (!stale.length) return;
    const title = `⚠ ${stale.length} Stale Service Ticket${stale.length > 1 ? "s" : ""}`;
    const body  = stale.slice(0, 3).map(d => {
      const t = d.data();
      return `${t.customer_name || t.phone} — ${t.type}`;
    }).join(", ") + (stale.length > 3 ? ` +${stale.length - 3} more` : "");
    await sendAccountantPush(title, body);
    console.log(`[CRON] Stale ticket reminder sent for ${stale.length} tickets`);
  } catch (err) {
    console.error("[CRON] stale ticket reminder error:", err.message);
  }
}, { timezone: "Asia/Kolkata" });


/* ════════════════════════════════════════════════
   TALLY LIVE BRIDGE
   GET  /tally/invoices
        → Proxies request to Tally's local HTTP server
          (localhost:9000 on accountant's machine).
          Works ONLY when server runs locally.
          On Render (remote), use the XML file import
          in accountant.html instead.
   POST /tally/pending
        → Accepts pre-parsed invoice data pushed by
          a local bridge script on accountant's PC.
          Stores in memory (max 50, auto-expire 10min).
   GET  /tally/pending
        → Returns pending invoices for accountant UI.
   DELETE /tally/pending/:invoice_number
        → Mark as consumed (imported into a delivery).
════════════════════════════════════════════════ */

// In-memory store for bridge-pushed invoices (no DB needed)
const _tallyPendingStore = new Map(); // invoiceNumber → { data, ts }
const TALLY_PENDING_TTL  = 10 * 60 * 1000; // 10 minutes

// Clean expired entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of _tallyPendingStore) {
    if (now - v.ts > TALLY_PENDING_TTL) _tallyPendingStore.delete(k);
  }
}, 5 * 60 * 1000);

// ── Proxy: tries to hit Tally on localhost:9000 ──
// Only useful when server is running on the same machine as Tally.
app.post("/tally/invoices", authenticate, authorize(["accountant","admin"]), async (req, res) => {
  const port = req.body?.port || 9000;
  const xml  = req.body?.xml  || `<ENVELOPE><HEADER><TALLYREQUEST>Export Data</TALLYREQUEST></HEADER><BODY><EXPORTDATA><REQUESTDESC><REPORTNAME>Day Book</REPORTNAME><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES></REQUESTDESC></EXPORTDATA></BODY></ENVELOPE>`;

  try {
    const tallyRes = await fetch(`http://localhost:${port}`, {
      method: "POST",
      headers: { "Content-Type": "text/xml" },
      body: xml,
      signal: AbortSignal.timeout(5000) // 5 second timeout
    });
    const text = await tallyRes.text();
    res.set("Content-Type", "text/xml").send(text);
  } catch (err) {
    // Tally not reachable — this is expected on Render
    res.status(503).json({
      error: "Tally not reachable",
      hint: "Tally must be open and running on the same machine as this server, or use the XML file import instead.",
      detail: err.message
    });
  }
});

// ── Bridge: accept invoice data pushed by local script ──
app.post("/tally/pending", authenticate, authorize(["accountant","admin"]), async (req, res) => {
  try {
    const invoices = req.body?.invoices;
    if (!Array.isArray(invoices) || invoices.length === 0) {
      return res.status(400).json({ error: "invoices array required" });
    }
    let added = 0;
    for (const inv of invoices.slice(0, 50)) { // max 50
      if (!inv.invoice_number) continue;
      _tallyPendingStore.set(inv.invoice_number, { data: inv, ts: Date.now() });
      added++;
    }
    res.json({ ok: true, added, total: _tallyPendingStore.size });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Get pending invoices ──
app.get("/tally/pending", authenticate, authorize(["accountant","admin"]), async (req, res) => {
  const now      = Date.now();
  const invoices = [];
  for (const [k, v] of _tallyPendingStore) {
    if (now - v.ts <= TALLY_PENDING_TTL) invoices.push(v.data);
  }
  invoices.sort((a, b) => (b.invoice_number || "").localeCompare(a.invoice_number || ""));
  res.json({ invoices, count: invoices.length });
});

// ── Mark as consumed ──
app.delete("/tally/pending/:invoice_number", authenticate, authorize(["accountant","admin"]), async (req, res) => {
  const key = req.params.invoice_number;
  const existed = _tallyPendingStore.has(key);
  _tallyPendingStore.delete(key);
  res.json({ ok: true, existed });
});

/* ════════════════════════════════════════════════
   TALLY DEBUG STORE
   Captures the last 20 raw payloads received by
   POST /tally/voucher BEFORE any parsing.
   Completely isolated — zero impact on business logic.
════════════════════════════════════════════════ */
const TALLY_DEBUG_MAX = 20;
const _tallyDebugRing = []; // ring buffer, newest at index 0

function _tallyExtractDebugFromXml(xml = "") {
  const tagAll = (t) => {
    const re = new RegExp(`<${t}>([^<]*)</${t}>`, "gi");
    const out = []; let m;
    while ((m = re.exec(xml)) !== null) out.push(m[1].trim());
    return out;
  };
  const tag = (t) => tagAll(t)[0] || "";

  const anyTag = (...names) => names.map(tag).find(Boolean) || "";

  // Ticket payloads from all three TDL variants carry a type/serial/description
  // tag — complaint (HARIOMCF), demo-install (HARIOMIF), legacy (HARIOMTF).
  const isTicket =
    anyTag("HARIOMTFTYPE", "HARIOMCFTYPE", "HARIOMIFTYPE") ||
    anyTag("HARIOMTFSERIALNO", "HARIOMCFSERIALNO", "HARIOMIFSERIALNO") ||
    anyTag("HARIOMTFDESCRIPTION", "HARIOMCFDESCRIPTION", "HARIOMIFDESCRIPTION");

  const route = isTicket ? "/tally/ticket" : "/tally/voucher";

  const invoice_number =
    anyTag("HARIOMTFVOUCHERNO", "HARIOMCFVOUCHERNO", "HARIOMIFVOUCHERNO") ||
    tag("HARIOMFVOUCHERNO") ||
    null;

  const customer_name =
    anyTag("HARIOMTFPARTY", "HARIOMCFPARTY", "HARIOMIFPARTY") ||
    tag("HARIOMFPARTY") ||
    null;

  const items = tagAll("HARIOMTFITEM").concat(tagAll("HARIOMCFITEM")).concat(tagAll("HARIOMIFITEM"));
  const voucherItems = tagAll("HARIOMFITEM");

  return {
    route,
    payload_kind: "raw_xml",
    invoice_number,
    customer_name,
    item_count: items.length || voucherItems.length || null,
    ticket_type: anyTag("HARIOMTFTYPE", "HARIOMCFTYPE", "HARIOMIFTYPE") || null,
    priority: anyTag("HARIOMTFPRIORITY", "HARIOMCFPRIORITY", "HARIOMIFPRIORITY") || null,
    serial_number: anyTag("HARIOMTFSERIALNO", "HARIOMCFSERIALNO", "HARIOMIFSERIALNO") || null,
  };
}

function _tallyDebugCapture(rawBody, meta = {}) {
  const bodyStr = JSON.stringify(rawBody);
  const xml = rawBody?._raw_xml_or_text_body || "";
  const xmlMeta = xml ? _tallyExtractDebugFromXml(xml) : {};
  const entry = {
    received_at:    new Date().toISOString(),
    payload_bytes:  Buffer.byteLength(bodyStr, "utf8"),
    route:          meta.route || xmlMeta.route || null,
    payload_kind:   xml ? "raw_xml" : "json",
    // Quick field sniffs — purely informational, no parsing side-effects
    invoice_number: (
      xmlMeta.invoice_number ||
      rawBody?.tallymessage?.[0]?.vouchernumber  ||
      rawBody?.tallymessage?.[0]?.VOUCHERNUMBER  ||
      rawBody?.vouchernumber || rawBody?.VOUCHERNUMBER || null
    ),
    customer_name: (
      xmlMeta.customer_name ||
      rawBody?.tallymessage?.[0]?.partymailingname ||
      rawBody?.tallymessage?.[0]?.partyledgername  ||
      rawBody?.tallymessage?.[0]?.partyname        ||
      rawBody?.partymailingname || rawBody?.partyledgername ||
      rawBody?.partyname || null
    ),
    item_count: (
      xmlMeta.item_count ??
      rawBody?.tallymessage?.[0]?.allinventoryentries?.length ??
      rawBody?.allinventoryentries?.length ?? null
    ),
    ticket_type:   xmlMeta.ticket_type || null,
    priority:      xmlMeta.priority || null,
    serial_number: xmlMeta.serial_number || null,
    payload: rawBody   // raw object as-received
  };
  _tallyDebugRing.unshift(entry);
  if (_tallyDebugRing.length > TALLY_DEBUG_MAX) _tallyDebugRing.pop();
  console.log(
    `[tally/debug] captured payload — route=${entry.route ?? "?"} invoice=${entry.invoice_number ?? "?"} bytes=${entry.payload_bytes}`
  );
}

// GET /tally/debug → latest single payload
app.get("/tally/debug", (req, res) => {
  if (_tallyDebugRing.length === 0) {
    return res.json({ ok: true, message: "No payloads received yet", payload: null });
  }
  res.json({ ok: true, ...(_tallyDebugRing[0]) });
});

// GET /tally/debug/history → last 20 payloads (newest first)
app.get("/tally/debug/history", (req, res) => {
  res.json({ ok: true, count: _tallyDebugRing.length, history: _tallyDebugRing });
});

// DELETE /tally/debug/history → clear the ring buffer
app.delete("/tally/debug/history", (req, res) => {
  _tallyDebugRing.length = 0;
  res.json({ ok: true, message: "Debug history cleared" });
});

// ── Tally TDL push: accept raw Tally voucher JSON, or XML from the
//    classic "HTTP Post" TDL action ──
// Called directly by Tally TDL button (no browser auth possible).
// Auth: optional static key in x-tally-key header or body.api_key
// Set TALLY_PUSH_KEY in .env — if unset, endpoint is open (LAN use only).
//
// NOTE: the global express.json() middleware above only parses
// bodies whose Content-Type is application/json. For any other
// Content-Type (e.g. the XML that TallyPrime's classic "HTTP Post"
// action sends), express.json() leaves req.body as {} WITHOUT
// consuming the request stream — so a second, route-specific parser
// below can still read the raw bytes. This lets this one endpoint
// accept either JSON (from HTTPRequest/JSONEx) or raw XML/text
// (from HTTP Post) without changing global middleware or any other
// route.
app.post(
  "/tally/voucher",
  express.text({ type: () => true, limit: "10mb" }),
  (req, res, next) => {
    // If express.json() already populated a real object (truthy,
    // non-empty), keep it as-is. Otherwise req.body here is the
    // raw text express.text() just read off the stream.
    const alreadyParsedJson =
      req.body && typeof req.body === "object" && Object.keys(req.body).length > 0;

    if (!alreadyParsedJson && typeof req.body === "string" && req.body.length) {
      const rawText = req.body;
      try {
        req.body = JSON.parse(rawText);
      } catch {
        // Not JSON (e.g. Tally's XML) — keep the raw text so the
        // debug capture below can still show exactly what arrived.
        req.body = { _raw_xml_or_text_body: rawText };
      }
    }
    next();
  },
  async (req, res) => {
  try {
    const TALLY_PUSH_KEY = process.env.TALLY_PUSH_KEY;
    if (TALLY_PUSH_KEY) {
      const provided = req.headers["x-tally-key"] || req.body?.api_key;
      if (provided !== TALLY_PUSH_KEY) {
        return res.status(401).json({ error: "Invalid API key" });
      }
    }

    // ── DEBUG CAPTURE (raw, before any transformation) ──
    _tallyDebugCapture(req.body, { route: "/tally/voucher" });

    // ── HANDLE TDL XML PUSH (Tally button sends raw XML) ──
    // DIRECT-CREATE: the moment Tally pushes this, the DO(s) are created
    // straight in Firestore — no accountant import step required.
    // ETA and driver aren't in the TDL payload, so sensible defaults are
    // used (see tallyAutoETA + "Unassigned" driver); the accountant fixes
    // these up — along with delivery instructions / freight — afterwards
    // from Edit Delivery.
    if (req.body?._raw_xml_or_text_body) {
      const xml = req.body._raw_xml_or_text_body;

      // Extract all values for a repeating tag (Tally repeats all fields per item row)
      const tagAll = (t) => {
        const re = new RegExp(`<${t}>([^<]*)</${t}>`, "gi");
        const out = []; let m;
        while ((m = re.exec(xml)) !== null) out.push(m[1].trim());
        return out;
      };
      const tag = (t) => tagAll(t)[0] || "";

      const voucher_number = normalizeTallyInvoiceNumber(tag("HARIOMFVOUCHERNO"));
      const customer_name  = tag("HARIOMFPARTY");
      const raw_address    = tag("HARIOMFADDRESS");
      const mobile         = tag("HARIOMFMOBILE"); // ledger's mobile — always the primary phone
      const store_branch   = tag("HARIOMFSTOREBRANCH");
      const godown         = tag("HARIOMFGODOWN");

      // The address line often has a second number written in manually
      // (e.g. a delivery contact) — that one becomes the alternate.
      const phonesInAddr  = raw_address.match(/\b[6-9]\d{9}\b/g) || [];
      const clean_address = raw_address.replace(/,?\s*[6-9]\d{9}/g, "").trim();
      const addrPhone     = phonesInAddr[0] || "";

      // PRIMARY: ledger mobile wins. Falls back to an explicit HARIOMFPHONE
      // tag, then to whatever number was found in the address, if neither exists.
      const phone     = mobile || tag("HARIOMFPHONE") || addrPhone || "";
      // ALTERNATE: the address-line number, as long as it isn't the same as primary.
      const alt_phone = (addrPhone && addrPhone !== phone) ? addrPhone : (phonesInAddr[1] || "");

      // Items repeat per row — zip the arrays
      const items = tagAll("HARIOMFITEM");
      const qtys  = tagAll("HARIOMFQTY");
      const amts  = tagAll("HARIOMFAMT");
      // Per-line serial/note (HariomSRNo → HARIOMSRNO)
      const srNotes = tagAll("HARIOMSRNO").length
        ? tagAll("HARIOMSRNO")
        : tagAll("HARIOMFSRNO");

      // Self-pickup flag — primary source is the ?selfpickup= query param
      // (set inline in HariomDoAction right before HTTP Post fires, so
      // there's no risk of the value getting lost crossing into the
      // separate Report context that builds the XML body). Falls back to
      // the HARIOMFSELFPICKUP XML tag for older TDL versions.
      const selfPickupParam = (req.query.selfpickup || req.query.selfPickup || "").toString().trim();
      const is_self_pickup = selfPickupParam
        ? /^yes$/i.test(selfPickupParam)
        : /^yes$/i.test(tag("HARIOMFSELFPICKUP").trim());

      if (!voucher_number) {
        res.status(400);
res.set("Content-Type", "text/xml");

return res.send(`
<RESPONSE>
    <STATUS>0</STATUS>
    <MESSAGE>Voucher Number Missing</MESSAGE>
</RESPONSE>
`);
      }
      if (items.length === 0) {
        return res.status(400).json({ error: "No items found in voucher XML — nothing to create" });
      }

      // ── Idempotency: if Tally retries the HTTP Post (flaky LAN/connection),
      //    don't create duplicate DOs for the same voucher ──
      const dupeSnap = await getDocs(query(
        collection(db, "deliveries"),
        where("invoice_number", "==", voucher_number),
        where("source", "==", "tally_tdl"),
        limit(1)
      ));
      if (dupeSnap.size > 0) {
          console.log("[tally/voucher TDL XML] duplicate push ignored:", voucher_number);

          res.set("Content-Type", "text/xml");

          return res.send(`
          <RESPONSE>
          <STATUS>1</STATUS>
          <MESSAGE>Duplicate Voucher</MESSAGE>
          </RESPONSE>
        `);
}

      // ── Default ETA: self-pickup → now + 3h always.
      //    Regular DO → now + 3h, or next-day 11:30 AM if it's 7 PM+ IST ──
      const estimated_delivery_time = is_self_pickup ? selfPickupETA() : tallyAutoETA();

      // ── Driver: Tally has no driver info — park on "Unassigned" for dispatch ──
      const assigned_driver_id   = await getUnassignedDriverId();
      const assigned_driver_name = "UNASSIGNED";

      const batchId = items.length > 1
        ? `batch_${Date.now()}_${Math.random().toString(36).slice(2,7)}`
        : null;

      // Resolve storeId from Tally's store_branch (Alandi/Dhanore)
      const storeId = store_branch ? await resolveStoreIdCached(store_branch) : "store_a";

      const createdIds = [];
      for (let i = 0; i < items.length; i++) {
        // Parse quantity — expand each item into individual DOs
        const rawQty = parseInt((qtys[i] || "1").replace(/[^0-9]/g, ""), 10) || 1;
        const rate = parseFloat((amts[i] || "0").replace(/,/g, "")) || 0;
        // Per-unit rate = total rate / qty (distribute evenly across units)
        const perUnitRate = rawQty > 0 ? rate / rawQty : rate;
        // If qty > 1, all units share one batch_id; otherwise no batch
        const unitBatchId = rawQty > 1
          ? `batch_${Date.now()}_${Math.random().toString(36).slice(2,7)}`
          : batchId;

        for (let u = 1; u <= rawQty; u++) {
          // Serial / note from the item description: a serial stays a serial,
          // "Under Exchange" becomes a driver instruction, both can coexist.
          const parsedNote = parseTallySerialNote(srNotes[i] || "", "");
          const unitSerial = parsedNote.serial
            ? (rawQty > 1 ? `${parsedNote.serial}/${u}` : parsedNote.serial)
            : (rawQty > 1 ? `${u}/${rawQty}` : "");
          const docRef = await addDoc(collection(db, "deliveries"), {
            customer_name:           customer_name || "Unknown",
            phone:                   phone || "",
            alternate_phone:         alt_phone || "",
            address:                 clean_address || "",
            product_name:            (items[i] || "").toUpperCase(),
            product_serial_number:   unitSerial,
            invoice_number:          voucher_number,
            batch_id:                unitBatchId,
            priority:                "normal",
            estimated_delivery_time,
            assigned_driver_id,
            assigned_driver_name,
            driver_instructions:     parsedNote.instruction,
            freight_charged:         false,
            freight_amount:          "",
            freight_set_by:          "",
            is_self_pickup:          is_self_pickup,
            sold_by_id:              "",
            sold_by_name:            "Others",
            sale_price:              perUnitRate,
            source:                  "tally_tdl",
            storeId:                 storeId,
            pickup_from:             godown || "",
            created_timestamp:       Timestamp.now(),
            status:                  statusForETA(estimated_delivery_time)
          });
          createdIds.push(docRef.id);
        }
      }

      console.log(
        "[tally/voucher TDL XML] DO auto-created:", voucher_number, "|",
        customer_name, "|", items.length, "item(s) |", createdIds.length,
        "DO(s) | ETA:", estimated_delivery_time,
        "| self_pickup:", is_self_pickup,
        "| store_branch:", store_branch,
        "| godown:", godown
      );
      // Detailed qty split log (helps spot mismatches when Tally sends qty > 1)
      console.log(
        "[tally/voucher TDL XML] qty split:", voucher_number, "→",
        items.map((it, idx) => `${it}=${(qtys[idx] || "1")}`).join(", ")
      );

      // Background notifications — don't block the response back to Tally
      (async () => {
        try {
          if (phone) {
            // WhatsApp/SMS stubs removed
          }
          await sendAccountantPush(
            "🧾 New DO from Tally",
            `${customer_name} — ${items.length} item(s) — confirm driver, ETA & freight`
          );
        } catch (bgErr) {
          console.warn("[tally/voucher TDL XML] notification error:", bgErr.message);
        }
      })();

      res.set("Content-Type", "text/xml");

      return res.send(`
        <RESPONSE>
        <STATUS>1</STATUS>
        <MESSAGE>Delivery Order Created</MESSAGE>
        </RESPONSE>
        `);
    }

    // ── HANDLE NEW TDL JSON PUSH (HTTP Request with Plain JSON / JSONTag fields) ──
    // New TDL sends: { invoice_no, customer_name, bill_date, secret_key }
    // This is a header-only push (no line items) — creates a single DO
    if (req.body?.invoice_no) {
      const b              = req.body;
      const voucher_number = normalizeTallyInvoiceNumber(b.invoice_no || "");
      const customer_name  = b.customer_name || "Unknown";
      const bill_date      = b.bill_date || "";

      if (!voucher_number) {
        return res.status(400).json({ error: "Could not extract voucher number from TDL JSON" });
      }

      // Idempotency check
      const dupeSnap = await getDocs(query(
        collection(db, "deliveries"),
        where("invoice_number", "==", voucher_number),
        where("source", "==", "tally_tdl"),
        limit(1)
      ));
      if (dupeSnap.size > 0) {
        console.log("[tally/voucher TDL JSON-new] duplicate push ignored:", voucher_number);
        return res.json({
          ok: true, invoice_number: voucher_number, customer: customer_name,
          ids: [dupeSnap.docs[0].id], duplicate: true
        });
      }

      const estimated_delivery_time = tallyAutoETA();
      const assigned_driver_id   = await getUnassignedDriverId();
      const assigned_driver_name = "Unassigned";
      const storeBranch = req.body?.store_branch || req.body?.HARIOMFSTOREBRANCH || "";
      const storeId = storeBranch ? await resolveStoreIdCached(storeBranch) : "store_a";

      const docRef = await addDoc(collection(db, "deliveries"), {
        customer_name,
        storeId,
        phone:                   "",
        alternate_phone:         "",
        address:                 "",
        product_name:            "",
        product_serial_number:   "",
        invoice_number:          voucher_number,
        batch_id:                null,
        priority:                "normal",
        estimated_delivery_time,
        assigned_driver_id,
        assigned_driver_name,
        driver_instructions:     "none",
        freight_charged:         false,
        freight_amount:          "",
        freight_set_by:          "",
        is_self_pickup:          false,
        sold_by_id:              "",
        sold_by_name:            "Others",
        sale_price:              0,
        source:                  "tally_tdl",
        created_timestamp:       Timestamp.now(),
        status:                  statusForETA(estimated_delivery_time)
      });

      console.log("[tally/voucher TDL JSON-new] DO created:", voucher_number);

      (async () => {
        try {
          await sendAccountantPush(
            "🧾 New DO from Tally",
            `${customer_name} — confirm driver, ETA & freight`
          );
        } catch (bgErr) {
          console.warn("[tally/voucher TDL JSON-new] notification error:", bgErr.message);
        }
      })();

      return res.json({
        ok: true,
        invoice_number: voucher_number,
        customer: customer_name,
        ids: [docRef.id],
        estimated_delivery_time
      });
    }

    // ── HANDLE JSON PUSH (Postman / bridge script) ──
    // Accept full Tally envelope { tallymessage: [...] } or bare voucher object
    const raw     = req.body;
    const voucher = raw?.tallymessage?.[0] ?? raw;
    if (!voucher || typeof voucher !== "object") {
      return res.status(400).json({ error: "No voucher data found" });
    }

    // Invoice number
    const invoice_number = normalizeTallyInvoiceNumber(
      voucher.vouchernumber || voucher.VOUCHERNUMBER || ""
    );

    // Customer name
    const name =
      voucher.partymailingname ||
      voucher.partyledgername  ||
      voucher.partyname        ||
      voucher.basicbuyername   ||
      "Unknown";

    // Address array: strings only, last phone-pattern string extracted as phone
    const addrArr = (
      Array.isArray(voucher.address)            ? voucher.address :
      Array.isArray(voucher.basicbuyeraddress)  ? voucher.basicbuyeraddress : []
    ).filter(x => typeof x === "string");

    let phone = null, alt_phone = null;
    const addrStrings = [];
    for (const s of addrArr) {
      if (/^[6-9]\d{9}$/.test(s.trim())) {
        if (!phone) phone = s.trim();
        else if (!alt_phone) alt_phone = s.trim();
      } else {
        addrStrings.push(s);
      }
    }
    const address = addrStrings.join(", ").trim();

    // Date: "20260601" -> "2026-06-01"
    const rawDate = voucher.date || voucher.effectivedate || "";
    const invoice_date = rawDate.length === 8
      ? rawDate.slice(0,4) + "-" + rawDate.slice(4,6) + "-" + rawDate.slice(6,8)
      : rawDate;

    // Products from allinventoryentries
    const products = (voucher.allinventoryentries || []).map(item => {
      const qtyRaw = item.actualqty || item.billedqty || "1";
      const qty    = parseFloat(qtyRaw.replace(/[^0-9.]/g, "")) || 1;
      const rateRaw = item.inclvatrate || item.rate || "";
      const rate   = parseFloat(rateRaw.replace(/\/.*$/, "").replace(/,/g, "")) || null;
      return {
        name: item.stockitemname || item.STOCKITEMNAME || "Unknown item",
        qty,
        rate
      };
    });

    // Total: absolute value of the negative party ledger entry
    let totalAmount = null;
    const partyEntry = (voucher.ledgerentries || []).find(e => e.ispartyledger);
    if (partyEntry?.amount) totalAmount = Math.abs(parseFloat(partyEntry.amount));

    if (!invoice_number) {
      return res.status(400).json({ error: "Could not extract invoice number" });
    }

    const mapped = {
      invoice_number, name, phone, alt_phone,
      address, products, totalAmount,
      narration:    voucher.narration || "",
      invoice_date, source: "tally_tdl",
      pushed_at:    new Date().toISOString()
    };

    _tallyPendingStore.set(invoice_number, { data: mapped, ts: Date.now() });
    console.log("[tally/voucher JSON] stored:", invoice_number, "|", products.length, "item(s)");
    res.json({ ok: true, invoice_number, customer: name, items: products.length });

  } catch (err) {
    console.error("[tally/voucher]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Tally TDL push: create a Service Ticket directly from the
//    "Send Ticket" button on the Sales Voucher (mirrors /tally/voucher) ──
// Called directly by Tally TDL button (no browser auth possible).
// Auth: same static key as /tally/voucher, via x-tally-key header.
app.post(
  "/tally/ticket",
  express.text({ type: () => true, limit: "10mb" }),
  (req, res, next) => {
    const alreadyParsedJson =
      req.body && typeof req.body === "object" && Object.keys(req.body).length > 0;

    if (!alreadyParsedJson && typeof req.body === "string" && req.body.length) {
      const rawText = req.body;
      try {
        req.body = JSON.parse(rawText);
      } catch {
        req.body = { _raw_xml_or_text_body: rawText };
      }
    }
    next();
  },
  async (req, res) => {
    const xmlEscape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

    try {
      const TALLY_PUSH_KEY = process.env.TALLY_PUSH_KEY;
      if (TALLY_PUSH_KEY) {
        const provided = req.headers["x-tally-key"] || req.body?.api_key;
        if (provided !== TALLY_PUSH_KEY) {
          res.set("Content-Type", "text/xml");
          return res.send(`
  <RESPONSE>
  <STATUS>0</STATUS>
  <MESSAGE>Invalid API key</MESSAGE>
  </RESPONSE>
  `);
        }
      }

      _tallyDebugCapture(req.body, { route: "/tally/ticket" });

      if (!req.body?._raw_xml_or_text_body) {
        res.set("Content-Type", "text/xml");
        return res.send(`
  <RESPONSE>
  <STATUS>0</STATUS>
  <MESSAGE>Expected raw XML body from Tally HTTP Post</MESSAGE>
  </RESPONSE>
  `);
      }

      const xml = req.body._raw_xml_or_text_body;

      const tagAll = (t) => {
        const re = new RegExp(`<${t}>([^<]*)</${t}>`, "gi");
        const out = []; let m;
        while ((m = re.exec(xml)) !== null) out.push(m[1].trim());
        return out;
      };
      const tag = (t) => tagAll(t)[0] || "";
      // Ticket payloads arrive from complaint (HARIOMCF*), demo-install
      // (HARIOMIF*), or legacy (HARIOMTF*) TDLs — accept all three.
      const anyTag = (...names) => names.map(tag).find(Boolean) || "";
      const anyItem = () =>
        tagAll("HARIOMTFITEM").concat(tagAll("HARIOMCFITEM")).concat(tagAll("HARIOMIFITEM"));

      const voucher_number = anyTag("HARIOMTFVOUCHERNO", "HARIOMCFVOUCHERNO", "HARIOMIFVOUCHERNO");
      let customer_name  = anyTag("HARIOMTFPARTY", "HARIOMCFPARTY", "HARIOMIFPARTY");
      const raw_address    = anyTag("HARIOMTFADDRESS", "HARIOMCFADDRESS", "HARIOMIFADDRESS");
      const mobile         = anyTag("HARIOMTFMOBILE", "HARIOMCFMOBILE", "HARIOMIFMOBILE");
      const store_branch   = anyTag("HARIOMTFSTOREBRANCH", "HARIOMCFSTOREBRANCH", "HARIOMIFSTOREBRANCH");

      const phonesInAddr  = raw_address.match(/\b[6-9]\d{9}\b/g) || [];
      const clean_address = raw_address.replace(/,?\s*[6-9]\d{9}/g, "").trim();
      const addrPhone     = phonesInAddr[0] || "";

      const phone     = mobile || anyTag("HARIOMTFPHONE", "HARIOMCFPHONE", "HARIOMIFPHONE") || addrPhone || "";
      const alt_phone = (addrPhone && addrPhone !== phone) ? addrPhone : (phonesInAddr[1] || "");

      const serial_number = anyTag("HARIOMTFSERIALNO", "HARIOMCFSERIALNO", "HARIOMIFSERIALNO");

      let type = (anyTag("HARIOMTFTYPE", "HARIOMCFTYPE", "HARIOMIFTYPE") || "complaint").toLowerCase();
      if (!["installation", "complaint"].includes(type)) type = "complaint";

      let priority = (anyTag("HARIOMTFPRIORITY", "HARIOMCFPRIORITY", "HARIOMIFPRIORITY") || "normal").toLowerCase();
      if (!["normal", "high"].includes(priority)) priority = "normal";

      const description =
        anyTag("HARIOMTFDESCRIPTION", "HARIOMCFDESCRIPTION", "HARIOMIFDESCRIPTION") ||
        (type === "installation" ? "Demo-installation" : "Not working");

      if (!voucher_number) {
        res.set("Content-Type", "text/xml");
        return res.send(`
  <RESPONSE>
  <STATUS>0</STATUS>
  <MESSAGE>Voucher Number Missing</MESSAGE>
  </RESPONSE>
  `);
      }

      const itemNames = anyItem().map(s => String(s || "").toUpperCase().trim()).filter(Boolean);
      const serials   = tagAll("HARIOMTFSERIALNO")
        .concat(tagAll("HARIOMCFSERIALNO"))
        .concat(tagAll("HARIOMIFSERIALNO"));
      const lines = itemNames.length ? itemNames : [""];

      // Complaints are allowed to repeat — only demo-installations are deduped.
      // For an installation duplicate we don't hard-block: the copy is created
      // flagged as a possible duplicate and the service panel decides keep/discard.
      let claim = null;
      let duplicateOf = null;
      if (type === "installation") {
        const dedupKey = `tally:${voucher_number}:${type}:${lines.join("|")}:${serials.join("|")}`;
        claim = await claimTicketSlot(dedupKey, 30 * 60 * 1000);
        if (claim.duplicate) {
          const claimSnap = await getDoc(doc(db, "ticket_dedup", claim.id));
          const prev = claimSnap.exists() ? claimSnap.data() : {};
          if (prev.flag_ticket_id) {
            // One flagged copy per window is enough — later retries stay ignored.
            console.log("[tally/ticket] duplicate already flagged, ignoring retry:", voucher_number);
            res.set("Content-Type", "text/xml");
            return res.send(`
  <RESPONSE>
  <STATUS>1</STATUS>
  <MESSAGE>Duplicate Ticket Already Flagged</MESSAGE>
  </RESPONSE>
  `);
          }
          duplicateOf = claim.ticket_id || prev.ticket_id || null;
        }
      }

      const storeId = store_branch ? await resolveStoreIdCached(store_branch) : "";

      if (storeId && customer_name) {
        try {
          const storeSnap = await getDoc(doc(db, "stores", storeId));
          if (storeSnap.exists()) {
            const s = storeSnap.data();
            const matchKey = (s.key || "").toLowerCase();
            const matchName = (s.name || "").toLowerCase();
            const custLower = customer_name.toLowerCase();
            if (custLower === matchKey || custLower === matchName) {
              customer_name = `Hariom Electronics - ${s.name}`;
            }
          }
        } catch (e) {
          console.warn("[tally/ticket] store lookup for customer fix:", e.message);
        }
      }

      // One ticket per product line — a multi-item invoice must raise a ticket
      // for every item, not just the first.
      const createdIds = [];
      for (let i = 0; i < lines.length; i++) {
        const lineProduct = lines[i];
        const lineSerial  = serials[i] || (lines.length === 1 ? serial_number : "") || "";

        const newTicket = {
          type,
          status:                "open",
          linked_delivery_id:    null,
          customer_name:         customer_name || "Unknown",
          phone:                 phone || "",
          alternate_phone:       alt_phone || "",
          address:               clean_address || "",
          product_name:          lineProduct || "",
          serial_number:         lineSerial,
          description:           description,
          priority,
          brand:                 (await extractTicketBrand(lineProduct)) || null,
          created_by:            "tally_tdl",
          created_by_name:       "Auto Via Tally",
          created_by_role:       "accountant",
          raised_by_role:        "accountant",
          assigned_to:           null,
          created_at:            Timestamp.now(),
          resolved_at:           null,
          warranty_expiry:       null,
          purchase_date:         null,
          is_auto_created:       true,
          source:                "tally_tdl",
          storeId,
          tally_voucher_number:  voucher_number,
          brand_tracking_number: null,
          brand_request_status:  null,
          ...(duplicateOf && {
            possible_duplicate:    true,
            duplicate_of:          duplicateOf,
            duplicate_reviewed:    false,
            duplicate_detected_at: Timestamp.now(),
          }),
        };
        newTicket._search = computeSearchField(newTicket);
        newTicket._search_tokens = computeSearchTokens(newTicket);
        const docRef = await addDoc(collection(db, "service_tickets"), newTicket);
        createdIds.push(docRef.id);

        console.log(
          "[tally/ticket] Ticket auto-created:", voucher_number, "| item",
          i + 1, "/", lines.length, "|", lineProduct, "|", type, "| id:", docRef.id
        );
      }
      if (claim && claim.duplicate) {
        // Mark this push as flagged so retries don't create more copies, and
        // ask the service panel to keep or discard the duplicate.
        if (createdIds[0]) {
          setDoc(doc(db, "ticket_dedup", claim.id), { flag_ticket_id: createdIds[0] }, { merge: true }).catch(() => {});
        }
        (async () => {
          try {
            await sendServicePush(
              "⚠ Duplicate demo-installation detected",
              `${customer_name || phone} — ${lines.filter(Boolean).slice(0, 3).join(", ") || "Product"} — keep or discard in Tickets`
            );
          } catch (e) { console.warn("[tally/ticket dup push]", e.message); }
        })();
      } else {
        linkTicketToClaim(claim, createdIds[0]);
      }

      (async () => {
        try {
          const label = lines.filter(Boolean).slice(0, 3).join(", ") || "Product";
          await sendServicePush(
            `🔧 New ${type === "installation" ? "Demo-Installation" : "Complaint"} Ticket` +
              (lines.length > 1 ? ` (${lines.length} items)` : ""),
            `${customer_name || phone} — ${label} — from Tally`
          );
        } catch (e) { console.warn("[tally/ticket push]", e.message); }
      })();

      res.set("Content-Type", "text/xml");
      return res.send(`
  <RESPONSE>
  <STATUS>1</STATUS>
  <MESSAGE>Service Ticket Created</MESSAGE>
  </RESPONSE>
  `);

    } catch (err) {
      console.error("[tally/ticket]", err.message);
      res.set("Content-Type", "text/xml");
      return res.send(`
  <RESPONSE>
  <STATUS>0</STATUS>
  <MESSAGE>${xmlEscape(err.message || "Service Ticket Failed")}</MESSAGE>
  </RESPONSE>
  `);
    }
  }
);

/* ════════════════════════════════════════════════
   PRODUCT NORMALIZE
   POST /product/normalize
   Body: { canonical: "WM SAMSUNG WW80TA046AB1 (FL)", variants: ["WM SAMSUNG WW80TA046AB1","WM SAMSUNG WW80 TA046AB1"] }
   — Renames product_name on all matching deliveries
   — Updates tally_products names array
════════════════════════════════════════════════ */
app.post("/product/normalize", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { canonical, variants } = req.body;
    if (!canonical || !Array.isArray(variants) || !variants.length) {
      return res.status(400).json({ error: "canonical and variants array required" });
    }

    const canonicalClean = canonical.trim().toUpperCase();
    const variantSet     = new Set(variants.map(v => v.trim().toUpperCase()));

    let deliveries_updated = 0;

    // ── 1. Rename product_name in all matching deliveries ──
    const snap = await getDocs(collection(db, "deliveries"));
    const batch_updates = [];

    snap.docs.forEach(d => {
      const pn = (d.data().product_name || "").trim().toUpperCase();
      if (variantSet.has(pn) && pn !== canonicalClean) {
        batch_updates.push(
          updateDoc(doc(db, "deliveries", d.id), { product_name: canonical.trim() })
        );
        deliveries_updated++;
      }
    });

    // Execute in batches of 20
    for (let i = 0; i < batch_updates.length; i += 20) {
      await Promise.all(batch_updates.slice(i, i + 20));
    }

    // ── 2. Update tally_products — remove variants, ensure canonical exists ──
    const tallyRef  = doc(db, "tally_products", "index");
    const tallySnap = await getDoc(tallyRef);
    if (tallySnap.exists()) {
      const names    = tallySnap.data().names || [];
      const variantSetRaw = new Set(variants.map(v => v.trim().toUpperCase()));
      // Keep names that are NOT the variants (case-insensitive), add canonical if missing
      const filtered = names.filter(n => {
        const u = n.trim().toUpperCase();
        return !variantSetRaw.has(u) || u === canonicalClean;
      });
      // Ensure canonical is in the list
      if (!filtered.map(n => n.trim().toUpperCase()).includes(canonicalClean)) {
        filtered.push(canonical.trim());
      }
      await setDoc(tallyRef, { names: filtered, count: filtered.length }, { merge: true });
    }

    console.log(`[product/normalize] Canonical: "${canonical.trim()}" | Variants renamed: ${variants.length} | Deliveries updated: ${deliveries_updated}`);
    res.json({ success: true, deliveries_updated, canonical: canonical.trim() });

  } catch (err) {
    console.error("/product/normalize error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   STARTUP MIGRATION — runs every deploy
   Flips any pending deliveries with future ETA → booked
   Safe to run repeatedly (only touches pending ones)
════════════════════════════════════════════════ */
async function runStartupMigration() {
  try {
    const migrationRef = doc(db, "_migrations", "startup_v2");
    const migrationSnap = await getDoc(migrationRef);
    if (migrationSnap.exists() && migrationSnap.data().done) {
      console.log("[MIGRATION] Already completed — skipping");
      return;
    }

    // ── Part 1: Deliveries — flip pending with future ETA → booked ──
    const today = todayIST();
    const snap = await getDocs(query(collection(db, "deliveries"), where("status", "==", "pending")));
    let migrated = 0;
    for (const d of snap.docs) {
      const eta = d.data().estimated_delivery_time;
      if (eta && eta.slice(0, 10) > today) {
        await updateDoc(doc(db, "deliveries", d.id), { status: "booked" });
        migrated++;
      }
    }
    if (migrated > 0) console.log(`[MIGRATION] Flipped ${migrated} pending → booked`);

    // ── Part 2: Service tickets — migrate legacy statuses to new system ──
    //   open / assigned / in_progress → new  (still active, not yet logged)
    //   resolved                      → logged (completed = logged with brand)
    // Safe to run repeatedly — only touches tickets still on old statuses
    const STATUS_MAP = {
      open:        "new",
      assigned:    "new",
      in_progress: "new",
      resolved:    "logged",
    };
    const ticketSnap = await getDocs(query(
      collection(db, "service_tickets"),
      where("status", "in", ["open", "assigned", "in_progress", "resolved"])
    ));
    let ticketsMigrated = 0;
    const ticketBatch = [];
    for (const d of ticketSnap.docs) {
      const oldStatus = d.data().status;
      const newStatus = STATUS_MAP[oldStatus];
      if (newStatus) {
        const updates = { status: newStatus, _migrated_from: oldStatus };
        // resolved → logged requires a brand_tracking_number placeholder
        // Use "MIGRATED" so the enforcement check doesn't block it
        if (newStatus === "logged" && !d.data().brand_tracking_number) {
          updates.brand_tracking_number = "MIGRATED";
          updates.notes = (d.data().notes ? d.data().notes + " | " : "") + "Status migrated from resolved";
        }
        ticketBatch.push(updateDoc(doc(db, "service_tickets", d.id), updates));
        ticketsMigrated++;
      }
    }
    // Execute in batches of 20
    for (let i = 0; i < ticketBatch.length; i += 20) {
      await Promise.all(ticketBatch.slice(i, i + 20));
    }
    if (ticketsMigrated > 0) {
      console.log(`[MIGRATION] Migrated ${ticketsMigrated} service tickets to new status system`);
    }

    // ── Part 3: Seed price_guide collection if empty ──
    const pgSnap = await getDocs(collection(db, "price_guide"));
    if (pgSnap.empty) {
      const SEED_DATA = [
        { productName: "LED SONY Bravia 43X74", mrp: 38990, mop: 35990, msp: 31000, slabId: "", mspEnabled: true },
        { productName: "LED SONY Bravia 55X80L", mrp: 58990, mop: 54990, msp: 46000, slabId: "", mspEnabled: true },
        { productName: "LED SONY Bravia 65X90L", mrp: 89990, mop: 84990, msp: 72000, slabId: "", mspEnabled: true },
        { productName: "LED LG 43UR7500", mrp: 34990, mop: 31990, msp: 28000, slabId: "", mspEnabled: true },
        { productName: "LED Samsung 43CU7700", mrp: 36990, mop: 33990, msp: 29000, slabId: "", mspEnabled: true },
        { productName: "REF HAIER HRF-618SS", mrp: 25990, mop: 23990, msp: 20000, slabId: "", mspEnabled: true },
        { productName: "REF Samsung 253L", mrp: 22990, mop: 20990, msp: 18000, slabId: "", mspEnabled: true },
        { productName: "REF LG 260L GL-I292RPZL", mrp: 27990, mop: 25990, msp: 21500, slabId: "", mspEnabled: true },
        { productName: "WM SAMSUNG WW80TA046AB1", mrp: 31990, mop: 29990, msp: 25000, slabId: "", mspEnabled: true },
        { productName: "WM LG FHM1207ZDL", mrp: 29990, mop: 27990, msp: 23000, slabId: "", mspEnabled: true },
        { productName: "AC SAMSUNG 1.5T AR18CYHYAWKN", mrp: 39990, mop: 37990, msp: 32000, slabId: "", mspEnabled: true },
        { productName: "AC LG 1.5T RS-Q19YNZE", mrp: 37990, mop: 35990, msp: 30000, slabId: "", mspEnabled: true },
      ];
      for (const item of SEED_DATA) {
        await addDoc(collection(db, "price_guide"), {
          ...item, updatedAt: Timestamp.now(), updatedBy: "system"
        });
      }
      console.log(`[SEED] Added ${SEED_DATA.length} price guide items`);
    }

    // ── Part 4: Seed default stores if empty ──
    const storeSnap = await getDocs(collection(db, "stores"));
    if (storeSnap.empty) {
      const defaultStores = [
        {
          key: "alandi",
          name: "Hari Om Electronics - Alandi",
          address: "Alandi Devachi, Datta Mandir Road, Near Cosmos Bank, Tal Khed Dist Pune 412105",
          phone: "8177896218",
          altPhone: "9822632095",
          lat: 18.675944044590487,
          lng: 73.89936424840164,
          radiusM: 150,
          created_at: Timestamp.now()
        },
        {
          key: "dhanore",
          name: "Hari Om Electronics - Dhanore",
          address: "Dhanore Phata, Markal Road, PCS Chawk, Near HP Petrol Pump, Tal Khed Dist Pune 412105",
          phone: "8177896218",
          altPhone: "9822632095",
          lat: 18.670170836867555,
          lng: 73.918399017174,
          radiusM: 150,
          created_at: Timestamp.now()
        }
      ];
      for (const s of defaultStores) {
        await addDoc(collection(db, "stores"), s);
      }
      console.log(`[SEED] Added ${defaultStores.length} default stores`);
    }

    // ── Part 5: Backfill missing/empty storeId on deliveries ──
    const allDelSnap = await getDocs(collection(db, "deliveries"));
    let backfilled = 0;
    const BATCH = 30;
    let updates = [];
    for (const d of allDelSnap.docs) {
      if (!d.data().storeId) {
        updates.push(updateDoc(doc(db, "deliveries", d.id), { storeId: "store_a" }));
        backfilled++;
        if (updates.length >= BATCH) {
          await Promise.all(updates);
          updates = [];
        }
      }
    }
    if (updates.length > 0) await Promise.all(updates);
    if (backfilled > 0) console.log(`[MIGRATION] Backfilled storeId → store_a on ${backfilled} deliveries`);

    await setDoc(migrationRef, { done: true, at: Timestamp.now() });
    console.log("[MIGRATION] Complete — marker saved");
  } catch (err) {
    console.error("[MIGRATION] error:", err.message);
  }
}

/* ════════════════════════════════════════════════
   PORTER SPECIAL DRIVER — seeds the "Porter" driver
   record (like "Unassigned") so Porter App deliveries
   can be assigned to it. PIN is set by admin via the
   normal driver-management UI after seeding.
   Runs every deploy; safe to repeat (idempotent).
════════════════════════════════════════════════ */
async function runPorterDriverMigration() {
  try {
    const migrationRef = doc(db, "_migrations", "porter_driver_v1");
    const migrationSnap = await getDoc(migrationRef);
    if (migrationSnap.exists() && migrationSnap.data().done) {
      return;
    }
    const snap = await getDocs(query(collection(db, "drivers"), where("driver_name", ">=", "p"), where("driver_name", "<", "q"), limit(20)));
    const found = snap.docs.find(d => d.data().driver_name?.trim().toLowerCase() === "porter");
    if (!found) {
      await addDoc(collection(db, "drivers"), {
        driver_name: "Porter",
        phone: "",
        vehicle_number: "",
        vehicle_make: "Porter App",
        vehicle_model: "",
        storeId: "",
        created_timestamp: Timestamp.now()
      });
      console.log("[MIGRATION] Seeded Porter special driver");
    }
    await setDoc(migrationRef, { done: true, at: Timestamp.now() });
  } catch (err) {
    console.error("[MIGRATION] Porter driver error:", err.message);
  }
}

/* ════════════════════════════════════════════════
   PORTER BACKFILL — marks deliveries already assigned
   to the "Porter" driver (but missing delivery_mode)
   as Porter so they behave like self-pickups.
   Runs every deploy; safe to repeat (idempotent).
════════════════════════════════════════════════ */
async function runPorterBackfillMigration() {
  try {
    const migrationRef = doc(db, "_migrations", "porter_backfill_v1");
    const migrationSnap = await getDoc(migrationRef);
    if (migrationSnap.exists() && migrationSnap.data().done) {
      return;
    }
    const porterDriverId = await getPorterDriverId();
    // Deliveries assigned to the Porter driver by name but lacking the Porter flag
    const snap = await getDocs(query(
      collection(db, "deliveries"),
      where("assigned_driver_id", "==", porterDriverId)
    ));
    let backfilled = 0;
    for (const d of snap.docs) {
      const data = d.data();
      if (data.delivery_mode !== "porter" || !data.is_self_pickup) {
        await updateDoc(doc(db, "deliveries", d.id), {
          delivery_mode:  "porter",
          is_self_pickup: true
        });
        backfilled++;
      }
    }
    console.log(`[MIGRATION] Porter backfill: flagged ${backfilled} deliveries`);
    await setDoc(migrationRef, { done: true, at: Timestamp.now() });
  } catch (err) {
    console.error("[MIGRATION] Porter backfill error:", err.message);
  }
}

/* ════════════════════════════════════════════════
   BRANDS SEED — seeds the brands collection from the
   canonical appliance brand list (same list used by
   purchase-ingestion.html / listmaker.html) when empty.
   Idempotent: only adds names that don't already exist,
   so admin edits / added brands are never clobbered.
════════════════════════════════════════════════ */
async function runBrandsSeedMigration() {
  try {
    const migrationRef = doc(db, "_migrations", "brands_seed_v1");
    const migrationSnap = await getDoc(migrationRef);
    if (migrationSnap.exists() && migrationSnap.data().done) {
      return;
    }

    const SEED_BRANDS = [
      "SAMSUNG","LG","WHIRLPOOL","HAIER","VOLTAS","LLOYD","PANASONIC","SONY",
      "BUSH","FOXSKY","NVY","TCL","SURYA","NOVEL","NAYAN","GODREJ","HITACHI",
      "DAIKIN","BLUE STAR","VIDEOCON","ONIDA","MI","REALME","ONEPLUS","OPPO",
      "VIVO","XIAOMI","INFINIX","TECHNO","MOTOROLA","NOKIA","ACER","DELL",
      "HP","LENOVO","ASUS","IFB","MARQ","CROMPTON","ORIENT","HAVELLS",
      "BAJAJ","USHA","BUTTERFLY","PRESTIGE","PHILIPS","BOSCH","BPL","AQUAGUARD",
      "EUREKA","KENT","LUMINOUS","SU-KAM","INVERTEX","MICROTEK","APC","ATHENZA",
      "AKAI","INTEX","KORYO","SYSTABUZZ","GREEN","ERGO"
    ];

    // Only add names that don't already exist (case-insensitive).
    const snap = await getDocs(collection(db, "brands"));
    const existing = new Set(snap.docs.map(d => (d.data().name || "").toUpperCase()));
    let added = 0;
    for (const name of SEED_BRANDS) {
      if (existing.has(name.toUpperCase())) continue;
      await addDoc(collection(db, "brands"), {
        name,
        installation_method: "whatsapp",
        notes: "Auto-seeded brand list",
        created_at: Timestamp.now()
      });
      added++;
    }

    console.log(`[MIGRATION] Brands seed: added ${added} brands (${snap.size} already existed)`);
    invalidateRefCache("brands");
    await setDoc(migrationRef, { done: true, at: Timestamp.now() });
  } catch (err) {
    console.error("[MIGRATION] Brands seed error:", err.message);
  }
}

/* ════════════════════════════════════════════════
   RATE LIMITING
   - Global limiter: 200 req / 15 min per IP (generous for internal use)
   - Driver PIN limiter: 10 attempts / 15 min per IP (brute-force protection)
   - Admin login limiter: 10 attempts / 15 min per IP
════════════════════════════════════════════════ */

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,                // raised: multiple pages + auto-refresh + staff/driver apps share this
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: "Too many requests. Please wait a few minutes." }
});

// Generous limiter for high-frequency read endpoints (deliveries list, auto-refresh)
const readLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: "Too many requests." }
});

// Write limiter for create/update delivery actions
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: "Too many requests. Please slow down." }
});

const pinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: "Too many PIN attempts. Please wait 15 minutes." }
});

const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: "Too many login attempts. Please wait 15 minutes." }
});

// Public customer-enquiry form — unauthenticated, so keep it tight
const publicEnquiryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: "Too many submissions. Please try again later." }
});

// Public enquiry photo uploads — the shared `upload` has no size cap; this one does.
// Old clients post a single "photo"; the current form posts up to 6 "photos".
const enquiryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 6 }
});
const enquiryFiles = (req, res, next) => {
  enquiryUpload.fields([
    { name: "photo",  maxCount: 1 },
    { name: "photos", maxCount: 6 }
  ])(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") return res.status(400).json({ error: "Each photo must be under 5 MB." });
      if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE")
        return res.status(400).json({ error: "Too many photos." });
      return res.status(400).json({ error: "Could not read the photos." });
    }
    next();
  });
};

/* ── Validate + sanitise an admin-saved enquiry-form config ── */
function sanitizeEnquiryConfig(body) {
  const b = body || {};
  const seen = new Set();
  const categories = [];

  /* sanitizeRequest() HTML-escapes every string before it reaches us, so
     decode the entities back — labels such as 32" must be stored verbatim. */
  const decode = s => String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  const clean = (s, max) => decode(s).trim().slice(0, max);

  for (const c of (Array.isArray(b.categories) ? b.categories : []).slice(0, 30)) {
    const key = clean(c?.key, 20);
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(key) || seen.has(key.toUpperCase())) continue;
    seen.add(key.toUpperCase());

    const label_en = clean(c?.label_en, 60);
    if (!label_en) continue;

    const brands = [...new Set(
      (Array.isArray(c.brands) ? c.brands : [])
        .map(x => clean(x, 40).toUpperCase())
        .filter(Boolean)
    )].slice(0, 40);

    const variants = (Array.isArray(c.variants) ? c.variants : [])
      .slice(0, 20)
      .map(v => ({
        value:    clean(v?.value, 20),
        label_en: clean(v?.label_en, 20),
        label_mr: clean(v?.label_mr, 20),
      }))
      .filter(v => v.value);

    const iconRaw = clean(c?.icon, 40);

    categories.push({
      key,
      label_en,
      label_mr: clean(c?.label_mr, 60) || label_en,
      icon: /^[a-z0-9_-]{1,40}$/i.test(iconRaw) ? iconRaw : "category",
      enabled: c?.enabled !== false,
      brands,
      variants,
    });
  }

  if (!categories.some(c => c.enabled)) {
    throw new Error("Add at least one enabled category");
  }

  const ex = b.exchange || {};
  let maxPhotos = Number(ex.max_photos);
  if (!Number.isFinite(maxPhotos)) maxPhotos = 3;
  maxPhotos = Math.min(6, Math.max(1, Math.round(maxPhotos)));

  return {
    version: 2,
    categories,
    exchange: {
      enabled: ex.enabled !== false,
      max_photos: maxPhotos,
      photo_required: ex.photo_required === true,
    },
  };
}

// Apply global limiter to all routes
app.use(globalLimiter);

/* ════════════════════════════════════════════════
   TRANSLITERATION — Google Input Tools
   POST /transliterate  { text }
   Proxies to Google's free Input Tools API (en→mr)
   No Python, no ML library — just a fetch call.
════════════════════════════════════════════════ */
app.post("/transliterate", async (req, res) => {
  const { text } = req.body;
  if (!text || !text.trim()) return res.json({ result: "" });

  try {
    const words = text.trim().split(/\s+/);
    const results = [];

    for (const word of words) {
      if (!word) continue;
      // Google Input Tools endpoint — same API used by Google Translate virtual keyboard
      const url = `https://inputtools.google.com/request?text=${encodeURIComponent(word)}&itc=mr-t-i0-und&num=1&cp=0&cs=1&ie=utf-8&oe=utf-8&app=test`;
      const r = await fetch(url, { headers: { "Accept": "application/json" } });
      const data = await r.json();
      // Response shape: ["SUCCESS", [["word", ["transliterated", ...], ...]]]
      const suggestion = data?.[1]?.[0]?.[1]?.[0];
      results.push(suggestion || word);
    }

    res.json({ result: results.join(" ") });
  } catch (err) {
    console.warn("[transliterate]", err.message);
    res.json({ result: text }); // graceful fallback — return original text
  }
});

const XLIT_PHRASE_CACHE = new Map();
const XLIT_PHRASE_CACHE_MAX = 5000;
const XLIT_WORD_CACHE = new Map();
const XLIT_WORD_CACHE_MAX = 5000;
const XLIT_HAS_DEVANAGARI = /[\u0900-\u097F]/;
const xlitSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/* Translate one English phrase to Marathi via Google Translate (gtx).
   Returns "" on failure so the caller can retry / use the next engine. */
async function fetchWithTimeout(url, options = {}, ms = 2500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...options, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}

/* Run fn over items with a concurrency cap, preserving order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function translatePhrase(text) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=mr&dt=t&q=${encodeURIComponent(text)}`;
  const r = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 2500);
  if (!r.ok) return "";
  const data = await r.json();
  const out = Array.isArray(data?.[0])
    ? data[0].map(seg => (Array.isArray(seg) && seg[0]) || "").join("")
    : "";
  return out.trim();
}

/* Second engine (Groq) for phrases Google Translate failed on. One batched call;
   returns an array aligned to `sources` ("" = no usable result). */
async function translateWithGroq(sources) {
  const out = new Array(sources.length).fill("");
  if (!sources.length || !process.env.GROQ_API_KEY) return out;
  try {
    const completion = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "You convert Indian delivery data from English to Marathi. " +
            "Rules: (1) Personal names, society/building names, brands and place names must be written phonetically in Devanagari — transliterate them, never translate their meaning. " +
            "(2) Translate location/relationship words (near, opposite, behind, road, lane, street, temple, mandir, bank, bus stand, water tank, etc.) into natural Marathi with correct Marathi word order/postpositions, e.g. 'near temple' -> 'मंदिराजवळ', 'behind SBI bank' -> 'SBI बँकेच्या मागे'. " +
            "(3) Keep numbers and flat/plot numbers unchanged. " +
            "(4) Every English word must appear in Devanagari script in the output — no Latin letters may remain. " +
            'Return ONLY JSON of the form {"translations": ["...", ...]} with exactly one item per input, in the same order.'
        },
        { role: "user", content: JSON.stringify({ inputs: sources }) }
      ]
    });
    const raw = completion?.choices?.[0]?.message?.content || "";
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.translations) ? parsed.translations : [];
    list.forEach((v, i) => {
      if (i < out.length && typeof v === "string" && XLIT_HAS_DEVANAGARI.test(v)) out[i] = v.trim();
    });
  } catch (err) {
    console.warn("[transliterate-batch] Groq fallback failed:", err.message);
  }
  return out;
}

/* Phonetic transliteration of one Latin token via Google Input Tools.
   This is the guaranteed-conversion path from the original system. */
async function transliterateWord(word) {
  const core = String(word == null ? "" : word);
  if (!core || !/[A-Za-z]/.test(core)) return core;
  if (XLIT_WORD_CACHE.has(core)) return XLIT_WORD_CACHE.get(core);

  for (let attempt = 0; attempt < 1; attempt++) {
    try {
      const url = `https://inputtools.google.com/request?text=${encodeURIComponent(core)}&itc=mr-t-i0-und&num=3&cp=0&cs=1&ie=utf-8&oe=utf-8&app=test`;
      const r = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 2000);
      const data = await r.json();
      const candidates = data?.[1]?.[0]?.[1] || [];
      if (candidates.length) {
        let best = candidates[0];
        // Preserve a trailing 'a' sound: Megha -> मेघा, not मेघ.
        if (/a$/i.test(core) && !/[ाआ]$/.test(best)) {
          const withAa = candidates.find(c => /[ाआ]$/.test(c));
          if (withAa) best = withAa;
        }
        if (XLIT_WORD_CACHE.size >= XLIT_WORD_CACHE_MAX) XLIT_WORD_CACHE.clear();
        XLIT_WORD_CACHE.set(core, best);
        return best;
      }
    } catch (_) { /* retry */ }
    await xlitSleep(100);
  }
  return core;
}

/* Transliterate a whole English string word-by-word (never leaves Latin).
   Words are converted in parallel: a serial loop here was what made the first
   Marathi render take 20+ seconds when Google was slow. */
async function transliterateWhole(text) {
  const parts = String(text == null ? "" : text).split(/(\s+)/);
  const words = [];
  for (const part of parts) {
    if (!part || !/[A-Za-z]/.test(part)) continue;
    const m = part.match(/^([^A-Za-z]*)([A-Za-z][A-Za-z&.'-]*)([^A-Za-z]*)$/);
    words.push(m ? m[2] : part);
  }
  const unique = [...new Set(words)];
  const pairs = await mapLimit(unique, 8, async w => [w, await transliterateWord(w)]);
  const map = new Map(pairs);

  return parts.map(part => {
    if (!part || !/[A-Za-z]/.test(part)) return part;
    const m = part.match(/^([^A-Za-z]*)([A-Za-z][A-Za-z&.'-]*)([^A-Za-z]*)$/);
    if (!m) return map.get(part) || part;
    return m[1] + (map.get(m[2]) || m[2]) + m[3];
  }).join("");
}

/* Replace any Latin tokens left inside an already-translated string. */
async function devanagarify(text) {
  const src = String(text == null ? "" : text);
  const tokens = [...new Set(src.match(/[A-Za-z][A-Za-z&.'-]*/g) || [])];
  if (!tokens.length) return src;
  const pairs = await mapLimit(tokens, 8, async tok => [tok, await transliterateWord(tok)]);
  const map = new Map(pairs);
  return src.replace(/[A-Za-z][A-Za-z&.'-]*/g, tok => map.get(tok) || tok);
}

function cachePhrase(src, out) {
  if (XLIT_PHRASE_CACHE.size >= XLIT_PHRASE_CACHE_MAX) XLIT_PHRASE_CACHE.clear();
  XLIT_PHRASE_CACHE.set(src, out);
}

/* Google Translate. `fast` is for the interactive batch path: one attempt,
   no backoff — Groq and word-level transliteration are the fallbacks there.
   The single-phrase endpoint keeps the slower retry ladder. */
async function translateOne(src, fast = false) {
  if (!src.trim() || !/[A-Za-z]/.test(src)) return src;   // already Marathi / nothing to do
  if (XLIT_PHRASE_CACHE.has(src)) return XLIT_PHRASE_CACHE.get(src);

  const backoff = fast ? [0] : [200, 700, 1500];
  for (let attempt = 0; attempt < backoff.length; attempt++) {
    let result = "";
    try { result = await translatePhrase(src); } catch (_) { result = ""; }
    if (result && XLIT_HAS_DEVANAGARI.test(result)) return result;
    if (backoff[attempt]) await xlitSleep(backoff[attempt]);
  }
  return "";
}

/* Cross-device cache: translations are computed once and stored, so a new
   driver (or a server restart) never pays the translation cost again. */
const xlitDocId = text => createHash("sha1").update(text).digest("hex");
const XLIT_DB = "marathi_texts";

/* Batch conversion for display-time Marathi DO data (names / addresses).
   POST /transliterate-batch { texts: [] } → { results: [] }

   Pipeline: Google Translate → Groq → word-by-word transliteration.
   Any Latin fragments left inside a translated result are also transliterated.
   The end result is ALWAYS Devanagari (even if a phonetic spelling is imperfect),
   because a converted-but-imperfect label is more useful than English text. */
app.post("/transliterate-batch", async (req, res) => {
  const texts = Array.isArray(req.body?.texts) ? req.body.texts : [];
  if (!texts.length) return res.json({ results: [] });

  const startedAt = Date.now();
  const unique = [...new Set(texts.map(tx => String(tx == null ? "" : tx)))].filter(Boolean);
  const resolved = new Map();
  const missing = [];

  // Pass 0: memory + persistent cache, in parallel. Most requests after the
  // first driver are answered here without touching a translation engine.
  // The cache lookup is time-boxed: a cold Firestore connection must not hold
  // up the first Marathi render.
  await Promise.all(unique.map(async src => {
    if (!/[A-Za-z]/.test(src)) { resolved.set(src, src); return; }
    if (XLIT_PHRASE_CACHE.has(src)) { resolved.set(src, XLIT_PHRASE_CACHE.get(src)); return; }
    const budget = Math.max(300, 2000 - (Date.now() - startedAt));
    const snap = await Promise.race([
      getDoc(doc(db, XLIT_DB, xlitDocId(src))).catch(() => null),
      xlitSleep(budget).then(() => null),
    ]);
    const mr = snap && snap.exists() ? String(snap.data().mr || "") : "";
    if (mr && XLIT_HAS_DEVANAGARI.test(mr)) {
      resolved.set(src, mr);
      cachePhrase(src, mr);
      return;
    }
    missing.push(src);
  }));

  const persisted = new Set();
  function persist() {
    for (const src of missing) {
      if (persisted.has(src)) continue;
      const out = resolved.get(src);
      if (!out || out === src) continue;
      persisted.add(src);
      cachePhrase(src, out);
      setDoc(doc(db, XLIT_DB, xlitDocId(src)), {
        text: src.slice(0, 300),
        mr: out,
        updatedAt: Timestamp.now(),
      }, { merge: true }).catch(() => {});
    }
  }

  async function runPipeline() {
    // Pass 1: Google Translate for misses — concurrency 8, no retry backoff.
    const failed = [];
    let cursor = 0;
    async function worker() {
      while (cursor < missing.length) {
        const src = missing[cursor++];
        const out = await translateOne(src, true);
        if (out) resolved.set(src, out);
        else failed.push(src);
        await xlitSleep(10);
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(8, missing.length) }, () => worker())
    );

    // Pass 2: Groq for whatever Translate missed (one batched call)
    if (failed.length) {
      const groqOut = await translateWithGroq(failed);
      groqOut.forEach((v, i) => { if (v) resolved.set(failed[i], v); });
    }

    // Pass 3: guarantee conversion — transliterate anything still missing
    for (const src of missing) {
      if (resolved.has(src)) continue;
      let out = "";
      try { out = await transliterateWhole(src); } catch (_) { out = ""; }
      if (out) resolved.set(src, out);
    }

    // Pass 4: fill any Latin fragments left inside translated results
    for (const [src, out] of [...resolved.entries()]) {
      if (!/[A-Za-z]/.test(out)) continue;
      try { resolved.set(src, await devanagarify(out)); } catch (_) {}
    }
    persist();
  }

  // Never make the driver wait on a stalled translation engine: give the
  // pipeline a short budget, answer with whatever is ready, and let the rest
  // finish in the background (cached for the next render).
  const pipeline = runPipeline().catch(() => {});
  const remaining = Math.max(500, 4500 - (Date.now() - startedAt));
  await Promise.race([pipeline, xlitSleep(remaining)]);
  persist();
  pipeline.then(persist).catch(() => {});

  const pending = missing.filter(src => !resolved.has(src));
  res.json({
    results: texts.map(tx => resolved.get(String(tx == null ? "" : tx)) || String(tx ?? "")),
    pending,
  });
});

/* ════════════════════════════════════════════════
   ASSIGN DELIVERY (Unassigned dispatcher)
   POST /assignDelivery/:id
   Body: { driver_id, driver_name }
   Updates assigned driver + sends push to new driver
════════════════════════════════════════════════ */
app.post("/assignDelivery/:id", authenticate, async (req, res) => {
  try {
    const { driver_id, driver_name } = req.body;
    if (!driver_id || !driver_name) return res.status(400).json({ error: "driver_id and driver_name required" });

    const deliveryRef = doc(db, "deliveries", req.params.id);
    const snap = await getDoc(deliveryRef);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });

    // Assigning to the Porter driver makes this a Porter delivery (self-pickup-style).
    // Assigning away from Porter clears the Porter mode so it behaves like a normal delivery.
    const isPorterDriverName = (driver_name || "").toLowerCase() === "porter";
    const update = {
      assigned_driver_id:   driver_id,
      assigned_driver_name: driver_name
    };
    if (isPorterDriverName) {
      update.delivery_mode  = "porter";
      update.is_self_pickup = true;
    } else {
      update.delivery_mode  = "";
      update.is_self_pickup = false;
    }

    await updateDoc(deliveryRef, update);

    invalidateDeliveriesCache();
    res.json({ success: true });

    // Push notification to newly assigned driver — in background
    (async () => {
      try {
        const driverSnap = await getDoc(doc(db, "drivers", driver_id));
        if (!driverSnap.exists()) return;
        const { pushToken } = driverSnap.data();
        if (!pushToken) return;
        const d = snap.data();
        await sendPushToToken(
          pushToken,
          "🚚 New Delivery Assigned",
          `${d.customer_name || ""} — ${d.address || ""}`,
          doc(db, "drivers", driver_id),
          "pushToken"
        );
      } catch (bgErr) {
        console.warn("[assignDelivery] push error:", bgErr.message);
      }
    })();
  } catch (err) {
    console.error("/assignDelivery error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   CORRECT DELIVERY (admin — edit SR + photos)
   POST /correctDelivery/:id  (multipart/form-data)
   Fields: serial_number?, loaded_photo?, delivered_photo?
   Replaces old photos in Firebase Storage, updates Firestore
════════════════════════════════════════════════ */
app.post("/correctDelivery/:id", authenticate, authorize(["admin"]), upload.fields([
  { name: "loaded_photo", maxCount: 1 },
  { name: "delivered_photo", maxCount: 1 },
  { name: "loaded_photo_outdoor", maxCount: 1 },
  { name: "delivered_photo_outdoor", maxCount: 1 }
]), async (req, res) => {
  try {
    const deliveryRef = doc(db, "deliveries", req.params.id);
    const snap = await getDoc(deliveryRef);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });

    const current = snap.data();
    const updates = {};

    // SR number
    if (req.body.serial_number !== undefined) {
      updates.product_serial_number = req.body.serial_number.trim();
    }

    // Loaded photo replacement
    if (req.files?.loaded_photo?.[0]) {
      // Delete old photo from storage
      if (current.photo_loaded_url) {
        try {
          const oldPath = decodeURIComponent(
            current.photo_loaded_url.split("/o/")[1].split("?")[0].replace(/%2F/g, "/")
          );
          await adminBucket.file(oldPath).delete().catch(() => {});
        } catch (err) { console.error("Failed to delete old loaded photo:", err.message); }
      }
      const storageRef = ref(storage, "delivery_proofs_loaded/" + Date.now() + "_corrected");
      await uploadBytes(storageRef, req.files.loaded_photo[0].buffer, { contentType: req.files.loaded_photo[0].mimetype });
      updates.photo_loaded_url = await getDownloadURL(storageRef);
    }

    // Loaded outdoor photo replacement (AC)
    if (req.files?.loaded_photo_outdoor?.[0]) {
      if (current.photo_loaded_outdoor_url) {
        try {
          const oldPath = decodeURIComponent(
            current.photo_loaded_outdoor_url.split("/o/")[1].split("?")[0].replace(/%2F/g, "/")
          );
          await adminBucket.file(oldPath).delete().catch(() => {});
        } catch (err) { console.error("Failed to delete old loaded outdoor photo:", err.message); }
      }
      const storageRef = ref(storage, "delivery_proofs_loaded/" + Date.now() + "_corrected_outdoor");
      await uploadBytes(storageRef, req.files.loaded_photo_outdoor[0].buffer, { contentType: req.files.loaded_photo_outdoor[0].mimetype });
      updates.photo_loaded_outdoor_url = await getDownloadURL(storageRef);
    }

    // Delivered photo replacement
    if (req.files?.delivered_photo?.[0]) {
      if (current.photo_delivered_url) {
        try {
          const oldPath = decodeURIComponent(
            current.photo_delivered_url.split("/o/")[1].split("?")[0].replace(/%2F/g, "/")
          );
          await adminBucket.file(oldPath).delete().catch(() => {});
        } catch (err) { console.error("Failed to delete old delivered photo:", err.message); }
      }
      const storageRef = ref(storage, "delivery_proofs_delivered/" + Date.now() + "_corrected");
      await uploadBytes(storageRef, req.files.delivered_photo[0].buffer, { contentType: req.files.delivered_photo[0].mimetype });
      updates.photo_delivered_url = await getDownloadURL(storageRef);
    }

    // Delivered outdoor photo replacement (AC)
    if (req.files?.delivered_photo_outdoor?.[0]) {
      if (current.photo_delivered_outdoor_url) {
        try {
          const oldPath = decodeURIComponent(
            current.photo_delivered_outdoor_url.split("/o/")[1].split("?")[0].replace(/%2F/g, "/")
          );
          await adminBucket.file(oldPath).delete().catch(() => {});
        } catch (err) { console.error("Failed to delete old delivered outdoor photo:", err.message); }
      }
      const storageRef = ref(storage, "delivery_proofs_delivered/" + Date.now() + "_corrected_outdoor");
      await uploadBytes(storageRef, req.files.delivered_photo_outdoor[0].buffer, { contentType: req.files.delivered_photo_outdoor[0].mimetype });
      updates.photo_delivered_outdoor_url = await getDownloadURL(storageRef);
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "Nothing to update" });
    }

    await updateDoc(deliveryRef, updates);
    invalidateDeliveriesCache();
    res.json({ success: true, updated: Object.keys(updates) });
  } catch (err) {
    console.error("/correctDelivery error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   AUTH MIDDLEWARE
════════════════════════════════════════════════ */

function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: "No token provided" });
  const token = authHeader.split(" ")[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

function authorize(allowedRoles) {
  return (req, res, next) => {
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    next();
  };
}

// ── Multi-store middleware & helpers ──

function requireStoreAccess(req, res, next) {
  if (req.user.isSuperAdmin) return next();
  if (req.user.storeId) return next();
  return res.status(403).json({ error: "No store access" });
}

function addStoreFilter(constraints, user, fieldName = "storeId", req) {
  const storeOverride = req?.query?.store;
  if (storeOverride === "all" || storeOverride === "") return;
  if (storeOverride && storeOverride !== "own") {
    constraints.push(where(fieldName, "==", storeOverride));
    return;
  }
  if (user.isSuperAdmin) return;
  if (user.storeId) constraints.push(where(fieldName, "==", user.storeId));
}

async function resolveStoreName(storeId) {
  if (!storeId) return null;
  try {
    const snap = await getDoc(doc(db, "stores", storeId));
    return snap.exists() ? snap.data().name : null;
  } catch { return null; }
}

async function resolveStoreId(tallyStoreName) {
  if (!tallyStoreName) return null;
  try {
    const snap = await getDocs(query(collection(db, "stores"), where("name", "==", tallyStoreName)));
    return snap.empty ? null : snap.docs[0].id;
  } catch { return null; }
}

/* ── Activity Log Helper ── */
async function logActivity({ action, entityType, entityId, label, details, req }) {
  try {
    await addDoc(collection(db, "activity_log"), {
      action,
      entityType,
      entityId: entityId || "",
      label: label || "",
      details: details || "",
      performedBy: req.user?.uid || "",
      performedByName: req.user?.name || req.user?.username || "",
      performedByRole: req.user?.role || "",
      storeId: req.user?.storeId || "",
      timestamp: Timestamp.now()
    });
  } catch (err) {
    console.error("logActivity error:", err.message);
  }
}

/* ════════════════════════════════════════════════
   WHATSAPP — disabled (not in use)
════════════════════════════════════════════════ */
async function sendWhatsapp(phone, message) { /* disabled */ }

/* ════════════════════════════════════════════════
   SMS — disabled (not in use)
════════════════════════════════════════════════ */
async function sendSMS(phone, message) { /* disabled */ }

/* ════════════════════════════════════════════════
   PUSH HELPER — with automatic stale token cleanup
════════════════════════════════════════════════ */

async function sendPushToToken(token, title, body, docRef = null, tokenField = null) {
  try {
    const response = await admin.messaging().send({
      token,
      notification: { title: String(title), body: String(body) },
      data: { title: String(title), body: String(body) }
    });
    console.log("Push sent:", response);
    return true;
  } catch (err) {
    console.warn("Push failed:", err.message);

    // Auto-cleanup stale/invalid tokens from Firestore
    const isStale =
      err.code === "messaging/registration-token-not-registered" ||
      err.code === "messaging/invalid-registration-token" ||
      err.message?.includes("Requested entity was not found") ||
      err.message?.includes("registration-token-not-registered") ||
      err.message?.includes("InvalidRegistration") ||
      err.message?.includes("NotRegistered");

    if (isStale && docRef && tokenField) {
      try {
        await updateDoc(docRef, { [tokenField]: null });
        console.log(`Cleaned up stale push token from ${tokenField}`);
      } catch (cleanupErr) {
        console.warn("Token cleanup failed:", cleanupErr.message);
      }
    }
    return false;
  }
}

/* Staff buzzer push.
   Web push cannot carry a custom sound — Chrome/iOS play the system
   notification tone — but a high-urgency, renotifying notification with
   vibration is the loudest a web app is allowed to be while closed or
   locked. FCM's webpush.notification options are applied by the browser
   itself, so they work even when the page is gone. */
async function sendStaffBuzzPush(token, message, by, docRef = null) {
  const title = "🔔 Buzzer";
  const body  = `${message} — ${by}`;
  try {
    await admin.messaging().send({
      token,
      notification: { title, body },
      data: { title, body, type: "buzz" },
      webpush: {
        headers: { Urgency: "high", TTL: "300" },
        notification: {
          title,
          body,
          icon: "/icons/icon-192x192.png",
          badge: "/icons/icon-72x72.png",
          vibrate: [400, 150, 400, 150, 600],
          tag: "buzz",
          renotify: true,
          requireInteraction: true,
          silent: false
        }
      }
    });
    return true;
  } catch (err) {
    console.warn("Staff buzz push failed:", err.message);
    const isStale =
      err.code === "messaging/registration-token-not-registered" ||
      err.code === "messaging/invalid-registration-token" ||
      err.message?.includes("Requested entity was not found") ||
      err.message?.includes("registration-token-not-registered") ||
      err.message?.includes("InvalidRegistration") ||
      err.message?.includes("NotRegistered");
    if (isStale && docRef) {
      try { await updateDoc(docRef, { pushToken: null }); } catch (_) {}
    }
    return false;
  }
}

/* Publish the buzz to ntfy.
   The ntfy app owns its notification channel, so unlike web push this rings
   with an alarm sound and can override Do Not Disturb on Android — and it
   still arrives when the browser is closed or the phone is locked. */
async function sendNtfyBuzz(message, by) {
  if (!NTFY_TOPIC) return false;
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(`${NTFY_URL}/${encodeURIComponent(NTFY_TOPIC)}`, {
      method: "POST",
      headers: {
        // ASCII only — HTTP headers cannot carry emoji.
        "Title":    "Buzzer - staff needed",
        "Priority": "urgent",
        "Tags":     "rotating_light",
        "Click":    `${PUBLIC_BASE_URL}/staff.html`,
        ...(NTFY_TOKEN ? { Authorization: `Bearer ${NTFY_TOKEN}` } : {})
      },
      body: `${message} — ${by}`,
      signal: ctrl.signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.warn("[ntfy] publish failed:", res.status, text.slice(0, 200));
      return false;
    }
    return true;
  } catch (err) {
    console.warn("[ntfy] publish error:", err.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function sendAccountantPush(title, body) {
  try {
    const settingsRef  = doc(db, "settings", "accountant");
    const settingsSnap = await getDoc(settingsRef);
    if (!settingsSnap.exists()) return;

    const { pushToken } = settingsSnap.data();
    if (!pushToken) return;

    await sendPushToToken(pushToken, title, body, settingsRef, "pushToken");
  } catch (err) {
    console.warn("sendAccountantPush error:", err.message);
  }
}

/* ════════════════════════════════════════════════
   ADMIN LOGIN — Firebase Auth with env-var fallback
════════════════════════════════════════════════ */

app.post("/admin/login", adminLoginLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: "Email and password required" });
  try {
    // Try Firebase Auth first (migrated admin)
    const staffSnap = await getDocs(query(
      collection(db, "staff_users"),
      where("email", "==", email.toLowerCase().trim()),
      where("role", "==", "admin")
    ));
    if (!staffSnap.empty) {
      const staffData = staffSnap.docs[0].data();
      if (staffData.active === false) return res.status(403).json({ error: "Account deactivated" });
      // Verify the password before issuing anything — an email match alone is not auth
      const match = await bcrypt.compare(password, staffData.passwordHash || "");
      if (!match) return res.status(401).json({ error: "Invalid credentials" });
      const token = jwt.sign(
        { role: "admin", isSuperAdmin: true, email: email.toLowerCase().trim() },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRY }
      );
      return res.json({ success: true, token, role: "admin", isSuperAdmin: true });
    }
    // Fallback: env-var auth (pre-migration)
    if (email === process.env.ADMIN_EMAIL && password === process.env.ADMIN_PASSWORD) {
      const token = jwt.sign(
        { role: "admin", isSuperAdmin: true, email: email.toLowerCase().trim() },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRY }
      );
      return res.json({ success: true, token, role: "admin", isSuperAdmin: true });
    }
    return res.status(401).json({ error: "Invalid credentials" });
  } catch (err) {
    console.error("/admin/login error:", err.message);
    res.status(500).json({ error: "Login failed" });
  }
});

/* ════════════════════════════════════════════════
   VERIFY FIREBASE TOKEN
════════════════════════════════════════════════ */

app.post("/api/verify-firebase-token", async (req, res) => {
  try {
    const { idToken, storeId } = req.body;
    if (!idToken) return res.status(400).json({ error: "idToken required" });
    const decoded = await admin.auth().verifyIdToken(idToken);
    const email = decoded.email?.toLowerCase().trim();
    if (!email) return res.status(401).json({ error: "No email in token" });
    const staffSnap = await getDocs(query(
      collection(db, "staff_users"),
      where("email", "==", email)
    ));
    if (staffSnap.empty) return res.status(401).json({ error: "User not found" });
    const staffDoc = staffSnap.docs[0];
    const staffData = staffDoc.data();
    if (staffData.active === false) return res.status(403).json({ error: "Account deactivated" });
    if (!["admin", "accountant"].includes(staffData.role)) {
      return res.status(403).json({ error: "Invalid role" });
    }
    // Self-assign store for unassigned accountant
    let effectiveStoreId = staffData.storeId || "";
    if (staffData.role === "accountant" && !effectiveStoreId && storeId) {
      await updateDoc(doc(db, "staff_users", staffDoc.id), { storeId });
      effectiveStoreId = storeId;
    }
    const payload = {
      role: staffData.role,
      email,
      staffId: staffDoc.id,
      name: staffData.name || ""
    };
    if (staffData.role === "admin") {
      payload.isSuperAdmin = true;
    } else {
      const storeName = effectiveStoreId ? await resolveStoreName(effectiveStoreId) : null;
      payload.storeId = effectiveStoreId || "";
      payload.storeName = storeName || "";
    }
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRY });
    res.json({
      success: true,
      token,
      role: staffData.role,
      isSuperAdmin: payload.isSuperAdmin || false,
      storeId: payload.storeId || "",
      storeName: payload.storeName || "",
      name: staffData.name || ""
    });
  } catch (err) {
    console.error("/api/verify-firebase-token error:", err.message);
    res.status(401).json({ error: "Invalid token" });
  }
});

/* ════════════════════════════════════════════════
   STORES — public list
════════════════════════════════════════════════ */

app.get("/api/stores", async (req, res) => {
  console.log("[PUBLIC STORES] hit at line 1648");
  try {
    const snap = await getDocs(collection(db, "stores"));
    const result = snap.docs.map(d => ({ id: d.id, key: d.data().key || "", name: d.data().name, address: d.data().address || "", phone: d.data().phone || "", altPhone: d.data().altPhone || "" }));
    console.log("[PUBLIC STORES] returning", result.length, "stores, first:", JSON.stringify(result[0]));
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   ACCOUNTANT LOGIN — Firebase Auth with env-var fallback
════════════════════════════════════════════════ */

app.post("/accountant/login", adminLoginLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: "Email and password required" });
  try {
    // Try Firestore first (migrated accountant)
    const staffSnap = await getDocs(query(
      collection(db, "staff_users"),
      where("email", "==", email.toLowerCase().trim()),
      where("role", "==", "accountant")
    ));
    if (!staffSnap.empty) {
      const staffDoc = staffSnap.docs[0];
      const staffData = staffDoc.data();
      if (staffData.active === false) return res.status(403).json({ error: "Account deactivated" });
      // Verify the password before issuing anything — an email match alone is not auth.
      // purchase-ingestion.html logs in through this endpoint, so it must stay working.
      const match = await bcrypt.compare(password, staffData.passwordHash || "");
      if (!match) return res.status(401).json({ error: "Invalid credentials" });
      const storeName = staffData.storeId ? await resolveStoreName(staffData.storeId) : null;
      const token = jwt.sign(
        {
          role: "accountant",
          storeId: staffData.storeId || "",
          storeName: storeName || "",
          email: email.toLowerCase().trim(),
          staffId: staffDoc.id,
          name: staffData.name || ""
        },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRY }
      );
      return res.json({ success: true, token, role: "accountant", storeId: staffData.storeId || "", storeName: storeName || "", name: staffData.name || "" });
    }
    // Fallback: env-var auth (pre-migration)
    if (password === process.env.ACCOUNTANT_PASSWORD) {
      const token = jwt.sign({ role: "accountant", isSuperAdmin: false, storeId: "", storeName: "" }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
      return res.json({ success: true, token, role: "accountant", storeId: "", storeName: "" });
    }
    return res.status(401).json({ error: "Invalid credentials" });
  } catch (err) {
    console.error("/accountant/login error:", err.message);
    res.status(500).json({ error: "Login failed" });
  }
});

/* ════════════════════════════════════════════════
   ACCOUNTANT CRUD — admin only
   GET    /admin/accountants
   POST   /admin/create-accountant
   PUT    /admin/accountant/:id
   DELETE /admin/accountant/:id
   PUT    /admin/transfer-user
════════════════════════════════════════════════ */

app.get("/admin/accountants", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const snap = await getDocs(query(
      collection(db, "staff_users"),
      where("role", "==", "accountant")
    ));
    res.json(snap.docs.map(d => {
      const { passwordHash, ...safe } = d.data();
      return { id: d.id, ...safe };
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/admin/create-accountant", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { name, email, password, storeId } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: "Name, email, and password required" });
    const existingSnap = await getDocs(query(
      collection(db, "staff_users"),
      where("email", "==", email.toLowerCase().trim())
    ));
    if (!existingSnap.empty) return res.status(409).json({ error: "Email already in use" });
    const userRecord = await admin.auth().createUser({
      email: email.toLowerCase().trim(),
      password,
      displayName: name
    });
    const docRef = await addDoc(collection(db, "staff_users"), {
      name,
      email: email.toLowerCase().trim(),
      role: "accountant",
      storeId: storeId || "",
      active: true,
      firebaseUid: userRecord.uid,
      created_at: Timestamp.now()
    });
    res.json({ success: true, id: docRef.id, firebaseUid: userRecord.uid });
  } catch (err) {
    console.error("/admin/create-accountant error:", err.message);
    if (err.code === "auth/email-already-exists") return res.status(409).json({ error: "Firebase account already exists" });
    res.status(500).json({ error: err.message });
  }
});

app.put("/admin/accountant/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const ref = doc(db, "staff_users", req.params.id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ error: "Accountant not found" });
    const { name, storeId, active } = req.body;
    const updates = {};
    if (name !== undefined) updates.name = name;
    if (storeId !== undefined) updates.storeId = storeId;
    if (active !== undefined) updates.active = active;
    if (Object.keys(updates).length === 0) return res.status(400).json({ error: "No fields to update" });
    await updateDoc(ref, updates);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/admin/accountant/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const ref = doc(db, "staff_users", req.params.id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ error: "Accountant not found" });
    await updateDoc(ref, { active: false });
    res.json({ success: true, message: "Accountant deactivated" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/admin/transfer-user", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { userId, userRole, newStoreId } = req.body;
    if (!userId || !newStoreId) return res.status(400).json({ error: "userId and newStoreId required" });
    const storeSnap = await getDoc(doc(db, "stores", newStoreId));
    if (!storeSnap.exists()) return res.status(404).json({ error: "Store not found" });
    let ref;
    if (userRole === "driver") {
      ref = doc(db, "drivers", userId);
    } else {
      ref = doc(db, "staff_users", userId);
    }
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ error: "User not found" });
    await updateDoc(ref, { storeId: newStoreId });
    res.json({ success: true, storeId: newStoreId, storeName: storeSnap.data().name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   TAGPRINT — TOKEN VERIFICATION
════════════════════════════════════════════════ */
app.post("/verify-token", (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ valid: false, error: "No token" });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!["admin", "accountant"].includes(decoded.role)) {
      return res.json({ valid: false, error: "Insufficient role" });
    }
    res.json({ valid: true, role: decoded.role, isSuperAdmin: decoded.isSuperAdmin || false, storeId: decoded.storeId || "", storeName: decoded.storeName || "" });
  } catch (err) {
    res.json({ valid: false, error: "Invalid or expired token" });
  }
});

/* ════════════════════════════════════════════════
   PRODUCTS / MAKES / MODELS
════════════════════════════════════════════════ */

app.get("/products", async (req, res) => {
  const cache = getRefCache("products");
  if (Date.now() < cache.expiry) return res.json(cache.data);
  const snapshot = await getDocs(collection(db, "products"));
  const data = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
  trackReads("products", snapshot.docs.length);
  cache.data = data; cache.expiry = Date.now() + cache.ttl;
  res.json(data);
});

app.post("/products", async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: "Name required" });
  const snapshot = await getDocs(query(collection(db, "products"), where("name", "==", name)));
  if (!snapshot.empty) return res.json({ exists: true });
  await addDoc(collection(db, "products"), { name });
  invalidateRefCache("products");
  res.json({ success: true });
});

app.get("/makes", async (req, res) => {
  const cache = getRefCache("makes");
  if (Date.now() < cache.expiry) return res.json(cache.data);
  const snapshot = await getDocs(collection(db, "makes"));
  const data = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
  trackReads("makes", snapshot.docs.length);
  cache.data = data; cache.expiry = Date.now() + cache.ttl;
  res.json(data);
});

app.post("/makes", async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: "Name required" });
  const snapshot = await getDocs(query(collection(db, "makes"), where("name", "==", name)));
  if (!snapshot.empty) return res.json({ exists: true });
  await addDoc(collection(db, "makes"), { name });
  invalidateRefCache("makes");
  res.json({ success: true });
});

app.get("/models", async (req, res) => {
  const cache = getRefCache("models");
  if (Date.now() < cache.expiry) return res.json(cache.data);
  const snapshot = await getDocs(collection(db, "models"));
  const data = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
  trackReads("models", snapshot.docs.length);
  cache.data = data; cache.expiry = Date.now() + cache.ttl;
  res.json(data);
});

app.post("/models", async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: "Name required" });
  const snapshot = await getDocs(query(collection(db, "models"), where("name", "==", name)));
  if (!snapshot.empty) return res.json({ exists: true });
  await addDoc(collection(db, "models"), { name });
  invalidateRefCache("models");
  res.json({ success: true });
});

/* ════════════════════════════════════════════════
   CREATE DELIVERY — with duplicate prevention
   Blocks identical customer+phone+product within 60 seconds
════════════════════════════════════════════════ */

app.post("/createDelivery", writeLimiter, authenticate, async (req, res) => {
  try {
    const data = req.body;
    const isPorter = data.delivery_mode === "porter";

    // Porter / self-pickup deliveries treat ETA as optional (server defaults to end-of-day)
    if (!isPorter && data.is_self_pickup !== true) {
      if (!data.estimated_delivery_time) return res.status(400).json({ error: "ETA is required" });
      if (new Date(data.estimated_delivery_time) < new Date()) {
        return res.status(400).json({ error: "ETA cannot be in the past" });
      }
    }

    // Duplicate check — same customer + phone + product in last 60 seconds
    if (data.customer_name && data.phone && data.product_name) {
      const since = Timestamp.fromMillis(Date.now() - 60_000);
      const dupeSnap = await getDocs(query(
        collection(db, "deliveries"),
        where("phone", "==", data.phone),
        where("product_name", "==", data.product_name),
        where("status", "in", ["pending", "booked"]),
        where("created_timestamp", ">=", since),
        limit(1)
      ));
      if (dupeSnap.size > 0) {
        return res.status(409).json({ error: "Duplicate delivery detected. This customer + product was just created. Please wait a moment." });
      }
    }

    // Auto-set storeId from user's store if not provided
    if (!data.storeId && req.user.storeId && !req.user.isSuperAdmin) {
      data.storeId = req.user.storeId;
    }

    if (isPorter) {
      // Porter App delivery — assign to the "Porter" special driver, behave like self-pickup
      if (!data.estimated_delivery_time) {
        const eod = new Date();
        eod.setHours(23, 59, 0, 0);
        data.estimated_delivery_time = eod.toISOString().slice(0, 16);
      }
      data.assigned_driver_id   = await getPorterDriverId();
      data.assigned_driver_name = "Porter";
      data.is_self_pickup       = true;
    }

    const docRef = await addDoc(collection(db, "deliveries"), {
      ...data,
      priority: data.priority || "normal",
      estimated_delivery_time: data.estimated_delivery_time || null,
      created_timestamp: Timestamp.now(),
      status: statusForETA(data.estimated_delivery_time)
    });

    // Push to assigned driver (skip Porter — it has no push token)
    if (data.assigned_driver_id && !isPorter) {
      const driverSnap = await getDoc(doc(db, "drivers", data.assigned_driver_id));
      if (driverSnap.exists()) {
        const { pushToken } = driverSnap.data();
        if (pushToken) {
          await sendPushToToken(
            pushToken,
            "🚚 New Delivery Assigned",
            `${data.customer_name || ""} - ${data.address || ""}`,
            doc(db, "drivers", data.assigned_driver_id),
            "pushToken"
          );
        }
      }
    }

    res.json({ success: true, id: docRef.id });
  } catch (error) {
    console.error("/createDelivery error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   CREATE MULTIPLE DELIVERIES (batch from one form)
════════════════════════════════════════════════ */
app.post("/createDeliveries", writeLimiter, authenticate, async (req, res) => {
  try {
    const { shared, products, requestId } = req.body;

    if (!shared || !products || !Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: "shared payload and products array required" });
    }
    const isSelfPickup = shared.is_self_pickup === true;
    const isPorter     = shared.delivery_mode === "porter";

    if (!isSelfPickup && !isPorter) {
      // Normal delivery — ETA and driver are required
      if (!shared.estimated_delivery_time) {
        return res.status(400).json({ error: "ETA is required" });
      }
      if (new Date(shared.estimated_delivery_time) < new Date()) {
        return res.status(400).json({ error: "ETA cannot be in the past" });
      }
    } else {
      // Self-pickup / Porter — assign to the special driver so it appears in dispatcher panel
      if (!shared.estimated_delivery_time) {
        const eod = new Date();
        eod.setHours(23, 59, 0, 0);
        shared.estimated_delivery_time = eod.toISOString().slice(0, 16);
      }
      if (isPorter) {
        // Porter App delivery — assign to the "Porter" special driver
        shared.assigned_driver_id   = await getPorterDriverId();
        shared.assigned_driver_name = "Porter";
        shared.is_self_pickup       = true;
      } else {
        // Look up the real "Unassigned" driver doc so dispatcher panel picks it up
        shared.assigned_driver_id   = await getUnassignedDriverId();
        shared.assigned_driver_name = "Unassigned";
      }
    }

    // Auto-set storeId from user's store if not provided
    if (!shared.storeId && req.user.storeId && !req.user.isSuperAdmin) {
      shared.storeId = req.user.storeId;
    }

    // ── Idempotency check ──────────────────────────────────────────────────
    // If client sends a requestId (UUID generated before first submit),
    // check if we already created deliveries for this exact request.
    // Handles the case where: server wrote to Firestore, then timed out
    // waiting for WhatsApp/SMS — client saw "network error" and retried.
    if (requestId) {
      const existingSnap = await getDocs(query(
        collection(db, "deliveries"),
        where("request_id", "==", requestId)
      ));
      if (!existingSnap.empty) {
        const existingIds = existingSnap.docs.map(d => d.id);
        console.log(`[createDeliveries] Duplicate requestId ${requestId} — returning existing ${existingIds.length} docs`);
        return res.json({ success: true, created: existingIds.length, ids: existingIds, duplicate: true });
      }
    }
    // ──────────────────────────────────────────────────────────────────────

    // Generate one batch_id shared across all deliveries in this group
    const batchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2,7)}`;

    const createdIds = [];

    for (const item of products) {
      const docData = {
        ...shared,
        product_name:          item.product_name          || "",
        product_serial_number: item.product_serial_number || "",
        invoice_number:        item.invoice_number        || "",
        pickup_from:           item.pickup_from           || "",
        batch_id:              products.length > 1 ? batchId : null,
        priority:              shared.priority || "normal",
        created_timestamp:     Timestamp.now(),
        status:                statusForETA(shared.estimated_delivery_time),
        // Store requestId so retry attempts can detect this was already created
        ...(requestId ? { request_id: requestId } : {})
      };

      const docRef = await addDoc(collection(db, "deliveries"), docData);
      createdIds.push(docRef.id);


    }

    // ✅ Respond immediately — notifications run in background (non-blocking)
    // This is the key fix: previously we awaited WhatsApp/SMS before responding,
    // causing timeouts on slow APIs which made the client think it failed.
    res.json({ success: true, created: createdIds.length, ids: createdIds, batch_id: batchId });

    // Background notifications — failures here don't affect the client
    (async () => {
      try {
        if (shared.assigned_driver_id && shared.delivery_mode !== "porter") {
          const driverSnap = await getDoc(doc(db, "drivers", shared.assigned_driver_id));
          if (driverSnap.exists()) {
            const { pushToken } = driverSnap.data();
            if (pushToken) {
              const summary = products.length > 1
                ? `${shared.customer_name} — ${products.length} items`
                : `${shared.customer_name} - ${products[0].product_name}`;
              await sendPushToToken(
                pushToken,
                products.length > 1 ? `🚚 ${products.length} New Deliveries Assigned` : "🚚 New Delivery Assigned",
                summary,
                doc(db, "drivers", shared.assigned_driver_id),
                "pushToken"
              );
            }
          }
        }
      } catch (bgErr) {
        console.warn("[createDeliveries] Background notification error:", bgErr.message);
      }
    })();

  } catch (error) {
    console.error("/createDeliveries error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   IN-MEMORY CACHE for /deliveries and /delivery-counts
════════════════════════════════════════════════ */

let deliveriesCache = { data: null, expiry: 0 };
const DELIVERIES_CACHE_TTL = 30_000; // 30 seconds
let deliveryCountsCache = { data: null, expiry: 0 };
const DELIVERY_COUNTS_CACHE_TTL = 30_000;
const serviceTicketsCaches = {};
const SERVICE_TICKETS_CACHE_TTL = 60_000;

function invalidateDeliveriesCache() {
  deliveriesCache = { data: null, expiry: 0 };
  deliveryCountsCache = { data: null, expiry: 0 };
  broadcastRefresh({ type: "delivery" });
}

function invalidateServiceTicketsCache() {
  Object.keys(serviceTicketsCaches).forEach(k => delete serviceTicketsCaches[k]);
}

/* ── Ticket dedup ──
   Firestore has no unique constraints, and the create paths can race (Tally
   retries, double taps, offline sync). claimTicketSlot atomically reserves a
   key in ticket_dedup for `windowMs`; a second create inside the window is
   rejected and gets the original ticket id back. */
async function claimTicketSlot(key, windowMs) {
  const id = createHash("sha1").update(String(key)).digest("hex");
  const refDoc = doc(db, "ticket_dedup", id);
  const now = Date.now();
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(refDoc);
    if (snap.exists()) {
      const prev = snap.data() || {};
      if (now - (prev.last_at || 0) < windowMs) {
        return { duplicate: true, ticket_id: prev.ticket_id || null, id };
      }
    }
    tx.set(refDoc, { key: String(key), last_at: now, ticket_id: null }, { merge: true });
    return { duplicate: false, ticket_id: null, id };
  });
}
function linkTicketToClaim(claim, ticketId) {
  if (!claim || claim.duplicate || !claim.id) return;
  setDoc(doc(db, "ticket_dedup", claim.id), { ticket_id: ticketId }, { merge: true }).catch(() => {});
}

// ── Read stats tracker — counts docs read per endpoint ──
const readStats = { started: Date.now(), endpoints: {} };
function trackReads(label, docCount) {
  if (!readStats.endpoints[label]) readStats.endpoints[label] = { calls: 0, docs: 0 };
  readStats.endpoints[label].calls++;
  readStats.endpoints[label].docs += docCount;
}

// Simple in-memory cache for reference data (small, rarely-changing collections)
const refCaches = {};
function getRefCache(key, ttl = 60000) {
  if (!refCaches[key]) refCaches[key] = { data: null, expiry: 0, ttl };
  return refCaches[key];
}
function invalidateRefCache(key) {
  if (refCaches[key]) refCaches[key].expiry = 0;
}

// ── Cached "Unassigned" driver ID (avoids full drivers collection scan on every Tally push) ──
let _unassignedDriverCache = { id: null, expiry: 0 };
const UNASSIGNED_DRIVER_CACHE_TTL = 300_000; // 5 minutes

async function getUnassignedDriverId() {
  if (Date.now() < _unassignedDriverCache.expiry && _unassignedDriverCache.id) {
    return _unassignedDriverCache.id;
  }
  try {
    const snap = await getDocs(query(collection(db, "drivers"), limit(200)));
    const found = snap.docs.find(d => d.data().driver_name?.trim().toLowerCase() === "unassigned");
    _unassignedDriverCache.id = found?.id || "unassigned";
    _unassignedDriverCache.expiry = Date.now() + UNASSIGNED_DRIVER_CACHE_TTL;
    return _unassignedDriverCache.id;
  } catch {
    return "unassigned";
  }
}

function invalidateUnassignedDriverCache() {
  _unassignedDriverCache = { id: null, expiry: 0 };
}

// ── Cached "Porter" special driver ID (mirrors Unassigned; used for Porter App deliveries) ──
let _porterDriverCache = { id: null, expiry: 0 };
const PORTER_DRIVER_CACHE_TTL = 300_000; // 5 minutes

async function getPorterDriverId() {
  if (Date.now() < _porterDriverCache.expiry && _porterDriverCache.id) {
    return _porterDriverCache.id;
  }
  try {
    const snap = await getDocs(query(collection(db, "drivers"), where("driver_name", ">=", "p"), where("driver_name", "<", "q"), limit(20)));
    const found = snap.docs.find(d => d.data().driver_name?.trim().toLowerCase() === "porter");
    _porterDriverCache.id = found?.id || "porter";
    _porterDriverCache.expiry = Date.now() + PORTER_DRIVER_CACHE_TTL;
    return _porterDriverCache.id;
  } catch {
    return "porter";
  }
}

function invalidatePorterDriverCache() {
  _porterDriverCache = { id: null, expiry: 0 };
}

// ── Cached storeId resolution (avoids stores collection query on every Tally push) ──
let _storeIdCache = { data: {}, expiry: 0 };
const STORE_ID_CACHE_TTL = 300_000; // 5 minutes

async function resolveStoreIdCached(tallyStoreName) {
  if (!tallyStoreName) return null;
  const cacheKey = tallyStoreName.toLowerCase();
  if (Date.now() < _storeIdCache.expiry && _storeIdCache.data[cacheKey] !== undefined) {
    return _storeIdCache.data[cacheKey];
  }
  try {
    // Match by key field (e.g., "dhanore" → store with key="dhanore")
    let snap = await getDocs(query(collection(db, "stores"), where("key", "==", cacheKey), limit(1)));
    let id = snap.empty ? null : snap.docs[0].id;

    // Fallback: match by full name (backward compat)
    if (!id) {
      snap = await getDocs(query(collection(db, "stores"), where("name", "==", tallyStoreName), limit(1)));
      id = snap.empty ? null : snap.docs[0].id;
    }

    _storeIdCache.data[cacheKey] = id;
    _storeIdCache.expiry = Date.now() + STORE_ID_CACHE_TTL;
    return id;
  } catch { return null; }
}

function invalidateStoreIdCache() {
  _storeIdCache = { data: {}, expiry: 0 };
}

async function countQuery(q) {
  const snap = await getCountFromServer(q);
  return snap.data().count || 0;
}

function startOfTodayISTTimestamp() {
  const istOffset = 5.5 * 3600000;
  const istNow = Date.now() + istOffset;
  const istMidnight = Math.floor(istNow / 86400000) * 86400000;
  return Timestamp.fromMillis(istMidnight - istOffset);
}

app.get("/delivery-counts", readLimiter, authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    if (!req.query.store && Date.now() < deliveryCountsCache.expiry) {
      return res.json(deliveryCountsCache.data);
    }

    const deliveriesRef = collection(db, "deliveries");
    const todayStart = startOfTodayISTTimestamp();
    const storeCond = [];
    addStoreFilter(storeCond, req.user, undefined, req);

    const [
      total, booked, pending, loaded, delivered, failed, closed, urgent, porterCount, manualCount, tallyTdlCount, importFileCount
    ] = await Promise.all([
      countQuery(query(deliveriesRef, ...storeCond)),
      countQuery(query(deliveriesRef, where("status", "==", "booked"), ...storeCond)),
      countQuery(query(deliveriesRef, where("status", "==", "pending"), ...storeCond)),
      countQuery(query(deliveriesRef, where("status", "==", "loaded"), ...storeCond)),
      countQuery(query(deliveriesRef, where("status", "==", "delivered"), ...storeCond)),
      countQuery(query(deliveriesRef, where("status", "==", "failed"), ...storeCond)),
      countQuery(query(deliveriesRef, where("status", "==", "closed"), ...storeCond)),
      countQuery(query(deliveriesRef, where("priority", "==", "urgent"), ...storeCond)),
      countQuery(query(deliveriesRef, where("delivery_mode", "==", "porter"), ...storeCond)),
      countQuery(query(deliveriesRef, where("created_timestamp", ">=", todayStart), where("source", "==", "manual"), ...storeCond)),
      countQuery(query(deliveriesRef, where("created_timestamp", ">=", todayStart), where("source", "==", "tally_tdl"), ...storeCond)),
      countQuery(query(deliveriesRef, where("created_timestamp", ">=", todayStart), where("source", "==", "import_file"), ...storeCond))
    ]);
    const todayTotal = manualCount + tallyTdlCount + importFileCount;

    const result = {
      total,
      all: total,
      booked,
      pending,
      loaded,
      delivered,
      failed,
      closed,
      urgent,
      porter: porterCount,
      today: todayTotal,
      sourceToday: { manual: manualCount, tally_tdl: tallyTdlCount, import_file: importFileCount }
    };

    trackReads("delivery-counts", 11);
    if (!req.query.store) deliveryCountsCache = { data: result, expiry: Date.now() + DELIVERY_COUNTS_CACHE_TTL };
    res.json(result);
  } catch (error) {
    console.error("/delivery-counts error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   INSTALLATION-TICKET FLAG for deliveries
   Attaches `installation_ticket_status` to each delivery so the
   accountant DO table can show whether a demo-installation ticket
   has been raised — without cross-checking the service panel.
   Matching: a linked_delivery_id is authoritative; otherwise a ticket
   must fall inside the DO's timeline window, match phone OR name, and
   have corroborating product info.
════════════════════════════════════════════════ */

const INSTALL_WINDOW_DAYS      = 14;
const INSTALL_LOOKBACK_MS      = 24 * 60 * 60 * 1000;      // 1 day before DO creation
const INSTALL_WINDOW_SCAN_CAP  = 90 * 24 * 60 * 60 * 1000; // skip fallback scan for DOs older than this

function normalizePhone(v) {
  let s = String(v || "").replace(/\D/g, "");
  if (s.length > 10) {
    if (s.startsWith("91")) s = s.slice(2);
    if (s.startsWith("0")) s = s.slice(1);
  }
  return s;
}

function normalizeName(v) {
  return String(v || "")
    .toLowerCase()
    .replace(/\b(mr|mrs|ms|smt|shri|shrimati|shree)\.?\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function productBucket(name) {
  const n = String(name || "").toUpperCase();
  if (/\bWM\b|WASHING/.test(n))               return "WASHING";
  if (/\bAC\b|AIR.?COND/.test(n))             return "AC";
  if (/\bREF\b|FRIDGE|REFRIG/.test(n))        return "REFRIG";
  const sizeMatch = n.match(/\b(\d{2,})\s*"/);
  if (sizeMatch && parseInt(sizeMatch[1], 10) >= 32 &&
      /\bLED\b|\bTV\b|TELEVISION/.test(n))    return "LED_TV";
  return "OTHER";
}

function significantTokens(v) {
  return String(v || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3);
}

function namesMatch(a, b) {
  const an = normalizeName(a), bn = normalizeName(b);
  if (!an || !bn) return false;
  if (an === bn || an.includes(bn) || bn.includes(an)) return true;
  const at = an.split(" ").filter(t => t.length >= 3);
  const bt = bn.split(" ").filter(t => t.length >= 3);
  if (!at.length || !bt.length) return false;
  // identical token sets even when order differs ("Amit Sharma" vs "Sharma Amit")
  if (at.length === bt.length && at.every(t => bt.includes(t))) return true;
  // meaningful overlap on longer names (>=3 tokens each, >=2 shared)
  return at.length >= 3 && bt.length >= 3 && at.filter(t => bt.includes(t)).length >= 2;
}

function phonesMatch(del, t) {
  const collect = vals => {
    const set = new Set();
    vals.forEach(v => { const n = normalizePhone(v); if (n && n.length >= 6) set.add(n); });
    return set;
  };
  const a = collect([del.phone, del.alternate_phone]);
  const b = collect([t.phone, t.alternate_phone]);
  if (!a.size || !b.size) return false;
  for (const p of a) if (b.has(p)) return true;
  return false;
}

function productMatches(delName, ticketName) {
  const db = productBucket(delName), tb = productBucket(ticketName);
  if (db === tb && db !== "OTHER") return true;
  const dt = significantTokens(delName);
  const tt = significantTokens(ticketName);
  if (!dt.length || !tt.length) return false;
  return dt.filter(t => tt.includes(t)).length >= 2;
}

function tsMs(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v.toDate === "function") return v.toDate().getTime();
  if (v.seconds) return v.seconds * 1000;
  const n = new Date(v).getTime();
  return isNaN(n) ? 0 : n;
}

function matchInstallationTicket(delivery, tickets) {
  const createdMs   = tsMs(delivery.created_timestamp);
  const resolvedMs  = tsMs(delivery.delivered_timestamp) || createdMs || 0;
  const windowStart = createdMs ? createdMs - INSTALL_LOOKBACK_MS : 0;
  const windowEnd   = resolvedMs ? resolvedMs + INSTALL_WINDOW_DAYS * 24 * 60 * 60 * 1000 : 0;
  let best = null, bestCreated = 0;
  for (const t of tickets) {
    if (t.type !== "installation") continue;
    const tm = tsMs(t.created_at);
    if (t.linked_delivery_id && t.linked_delivery_id === delivery.id) {
      if (!best || tm > bestCreated) { best = t; bestCreated = tm; }
      continue;
    }
    if (windowStart && tm < windowStart) continue;
    if (windowEnd && tm > windowEnd) continue;
    if (!phonesMatch(delivery, t) && !namesMatch(delivery.customer_name, t.customer_name)) continue;
    if (!productMatches(delivery.product_name, t.product_name)) continue;
    if (!best || tm > bestCreated) { best = t; bestCreated = tm; }
  }
  return best;
}

async function attachInstallationTicketStatus(deliveryList) {
  if (!Array.isArray(deliveryList) || !deliveryList.length) return;
  const ids = deliveryList.map(d => d.id).filter(Boolean);
  const ticketsById = new Map();

  const addTickets = docs => docs.forEach(s => {
    const data = s.data();
    if (data.type === "installation") ticketsById.set(s.id, { id: s.id, ...data });
  });

  // Exact link — authoritative (composite index already used elsewhere).
  for (let i = 0; i < ids.length; i += 30) {
    const chunk = ids.slice(i, i + 30);
    try {
      const snap = await getDocs(query(
        collection(db, "service_tickets"),
        where("linked_delivery_id", "in", chunk),
        where("type", "==", "installation")
      ));
      addTickets(snap.docs);
    } catch (e) { console.warn("[ticket flag] exact query:", e.message); }
  }

  // Fallback window scan — bounded to recent DOs so old pages stay cheap.
  let minCreated = Infinity, maxEnd = 0;
  deliveryList.forEach(d => {
    const c = tsMs(d.created_timestamp);
    if (c && c < minCreated) minCreated = c;
    const e = tsMs(d.delivered_timestamp) || c || 0;
    const end = e ? e + INSTALL_WINDOW_DAYS * 24 * 60 * 60 * 1000 : 0;
    if (end > maxEnd) maxEnd = end;
  });
  if (minCreated !== Infinity && minCreated > Date.now() - INSTALL_WINDOW_SCAN_CAP) {
    const start = new Date(minCreated - INSTALL_LOOKBACK_MS);
    try {
      const snap = await getDocs(query(
        collection(db, "service_tickets"),
        where("created_at", ">=", Timestamp.fromDate(start)),
        ...(maxEnd ? [where("created_at", "<=", new Timestamp(Math.floor(maxEnd / 1000), 0))] : [])
      ));
      addTickets(snap.docs);
    } catch (e) { console.warn("[ticket flag] window query:", e.message); }
  }

  const tickets = Array.from(ticketsById.values());
  deliveryList.forEach(d => {
    const m = matchInstallationTicket(d, tickets);
    d.installation_ticket_status = m ? m.status : null;
  });
}

/* ════════════════════════════════════════════════
   GET DELIVERIES
════════════════════════════════════════════════ */

app.get("/deliveries", readLimiter, authenticate, async (req, res) => {
  try {
    const { startDate, endDate, force, page, pageSize, search, status, priority, selfPickup, route, driver, ticketStatus } = req.query;
    const hasDateRange = startDate || endDate;
    const isPaginated = page !== undefined;
    const p = Math.max(1, parseInt(page) || 1);
    const ps = Math.min(200, Math.max(1, parseInt(pageSize) || 50));

    // Cache only applies to unfiltered, non-paginated requests (no store override)
    if (!force && !hasDateRange && !isPaginated && !search && !status && !priority && !selfPickup && !route && !driver && !ticketStatus && !req.query.store) {
      if (Date.now() < deliveriesCache.expiry) {
        return res.json(deliveriesCache.data);
      }
    }

    // Parse status filter early
    let parsedStatuses = [];
    if (status) {
      parsedStatuses = status.split(",").map(s => s.trim()).filter(Boolean);
    }

    // Build Firestore query with optional filters
    let q = collection(db, "deliveries");
    const constraints = [];
    addStoreFilter(constraints, req.user, undefined, req);

    if (hasDateRange) {
      if (startDate) {
        const s = new Date(startDate + "T00:00:00+05:30");
        constraints.push(where("created_timestamp", ">=", Timestamp.fromMillis(s.getTime())));
      }
      if (endDate) {
        const e = new Date(endDate + "T23:59:59+05:30");
        constraints.push(where("created_timestamp", "<=", Timestamp.fromMillis(e.getTime())));
      }
    }

    if (parsedStatuses.length === 1) {
      constraints.push(where("status", "==", parsedStatuses[0]));
    }

    if (priority) {
      constraints.push(where("priority", "==", priority));
    }

    if (selfPickup === "true") {
      constraints.push(where("is_self_pickup", "==", true));
    }

    if (req.query.porter === "true") {
      constraints.push(where("delivery_mode", "==", "porter"));
    }

    if (constraints.length > 0) {
      q = query(q, ...constraints);
    }

    // Get accurate total count (before limit, before text search)
    let totalCount = 0;
    if (isPaginated) {
      try {
        let countConstraints = [...constraints];
        if (parsedStatuses.length > 1) {
          countConstraints.push(where("status", "in", parsedStatuses.slice(0, 10)));
        }
        const countQ = countConstraints.length > 0
          ? query(collection(db, "deliveries"), ...countConstraints)
          : collection(db, "deliveries");
        const countSnap = await getCountFromServer(countQ);
        totalCount = countSnap.data().count;
      } catch (_) { /* fall back to deliveries.length */ }
    }

    // Execute query with pagination — single-status uses limit; multi-status fetches per status with limit
    let snapshot;
    if (isPaginated && !search) {
      if (parsedStatuses.length === 1) {
        q = query(q, orderBy("created_timestamp", "desc"), limit(p * ps));
        snapshot = await getDocs(q);
      } else if (parsedStatuses.length > 1) {
        const limitVal = p * ps;
        const statusSnaps = await Promise.all(
          parsedStatuses.map(s => getDocs(query(
            collection(db, "deliveries"),
            where("status", "==", s),
            ...constraints,
            orderBy("created_timestamp", "desc"),
            limit(limitVal)
          )))
        );
        const seen = new Set();
        const merged = [];
        statusSnaps.forEach(snap => {
          snap.docs.forEach(d => {
            if (!seen.has(d.id)) { seen.add(d.id); merged.push(d); }
          });
        });
        snapshot = { docs: merged, size: merged.length };
      } else {
        q = query(q, orderBy("created_timestamp", "desc"), limit(p * ps));
        snapshot = await getDocs(q);
      }
    } else {
      if (parsedStatuses.length > 1) {
        q = query(q, where("status", "in", parsedStatuses.slice(0, 10)));
      }
      snapshot = await getDocs(q);
    }
    let deliveries = snapshot.docs.map(d => {
      const data = d.data();
      if (!data.storeId) data.storeId = "store_a";
      return { id: d.id, ...data };
    });

    // Client-side text search (Firestore can't do partial text search).
    // Token-based and order-independent: every word the user types must appear
    // somewhere, so "Sharma Rahul", "rahul sharma" and "rahul 98" all work.
    if (search) {
      const norm = s => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      const tokens = String(search).toLowerCase().split(/\s+/).map(norm).filter(Boolean);

      const rows = deliveries.map(d => {
        const hay = [
          d.customer_name, d.alternate_phone, d.phone, d.product_name,
          d.address, d.area, d.product_serial_number, d.modelNo,
          d.invoice_number, d.sold_by_name, d.assigned_driver_name,
        ].map(v => String(v || "").toLowerCase()).join(" ");
        return {
          d, hay,
          compact: norm(hay),
          words: hay.split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3),
        };
      });

      // Damerau-ish: at most one insert / delete / substitute / adjacent swap.
      const withinOneEdit = (a, b) => {
        if (a === b) return true;
        if (Math.abs(a.length - b.length) > 1) return false;
        let i = 0, j = 0, edits = 0;
        while (i < a.length && j < b.length) {
          if (a[i] === b[j]) { i++; j++; continue; }
          if (++edits > 1) return false;
          if (a[i + 1] === b[j] && a[i] === b[j + 1]) { i += 2; j += 2; continue; } // swap
          if (a.length > b.length) i++;
          else if (b.length > a.length) j++;
          else { i++; j++; }
        }
        if (i < a.length || j < b.length) edits++;
        return edits <= 1;
      };

      const matches = (row, fuzzy) => tokens.every(t =>
        row.hay.includes(t) ||
        row.compact.includes(t) ||
        (fuzzy && t.length >= 4 &&
          row.words.some(w => w.length >= 3 && withinOneEdit(t, w)))
      );

      let hits = rows.filter(r => matches(r, false));
      // Typo fallback: only when the exact search found nothing.
      if (!hits.length && tokens.length) hits = rows.filter(r => matches(r, true));
      deliveries = hits.map(r => r.d);

      // Can't use Firestore count when text search is applied — fall back to fetched count
      totalCount = deliveries.length;
    }

    // Route filter — match address/area against route keywords
    if (route && route !== "all") {
      const ROUTE_KEYWORDS = {
        bhosari:  ["bhosari"],
        moshi:    ["moshi"],
        wadgaon:  ["wadgaon", "wadgoan", "vadgaon", "vadgoan"],
        markal:   ["markal"],
        charholi: ["charholi", "charoli"]
      };
      const keywords = ROUTE_KEYWORDS[route] || [];
      if (keywords.length > 0) {
        deliveries = deliveries.filter(d => {
          const addr = ((d.address || "") + " " + (d.area || "")).toLowerCase();
          return keywords.some(kw => addr.includes(kw));
        });
      }
      totalCount = deliveries.length;
    }

    // Driver filter — match assigned driver name
    if (driver && driver !== "all") {
      deliveries = deliveries.filter(d => d.assigned_driver_name === driver);
      totalCount = deliveries.length;
    }

    // booked → failed → pending (urgent, then newest) → loaded → delivered → closed
    const statusOrder = { booked: 0, failed: 1, pending: 2, loaded: 3, delivered: 4, closed: 5 };

    deliveries.sort((a, b) => {
      const statusDiff = (statusOrder[a.status] ?? 99) - (statusOrder[b.status] ?? 99);
      if (statusDiff !== 0) return statusDiff;

      if (a.status === "booked") {
        const eta = d => {
          const v = d.estimated_delivery_time;
          if (!v || v === "On-Demand") return 0;
          if (v.seconds) return v.seconds * 1000;
          return new Date(v).getTime();
        };
        return eta(a) - eta(b);
      }

      if (a.status === "pending") {
        const urgentDiff = (b.priority === "urgent") - (a.priority === "urgent");
        if (urgentDiff !== 0) return urgentDiff;
        return (b.created_timestamp?.seconds ?? 0) - (a.created_timestamp?.seconds ?? 0);
      }

      if (a.status === "loaded") {
        return (b.loaded_timestamp?.seconds ?? 0) - (a.loaded_timestamp?.seconds ?? 0);
      }

      if (a.status === "delivered") {
        return (b.delivered_timestamp?.seconds ?? 0) - (a.delivered_timestamp?.seconds ?? 0);
      }

      if (a.status === "failed") {
        return (b.created_timestamp?.seconds ?? 0) - (a.created_timestamp?.seconds ?? 0);
      }

      return 0;
    });

    trackReads("deliveries", deliveries.length);

    // Cache unfiltered, non-paginated results (no store override)
    if (!hasDateRange && !isPaginated && !search && !status && !priority && !selfPickup && !route && !driver && !ticketStatus && !req.query.store) {
      deliveriesCache = { data: deliveries, expiry: Date.now() + DELIVERIES_CACHE_TTL };
    }

    if (isPaginated) {
      const total = totalCount || deliveries.length;
      const totalPages = Math.max(1, Math.ceil(total / ps));
      const start = (p - 1) * ps;
      const pageData = deliveries.slice(start, start + ps);
      if (ticketStatus) await attachInstallationTicketStatus(pageData);
      return res.json({ data: pageData, total, page: p, pageSize: ps, totalPages });
    }

    if (ticketStatus) await attachInstallationTicketStatus(deliveries);
    res.json(deliveries);
  } catch (error) {
    console.error("/deliveries error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/delivery/:id", authenticate, async (req, res) => {
  try {
    const snap = await getDoc(doc(db, "deliveries", req.params.id));
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });
    const delivery = { id: snap.id, ...snap.data() };
    if (req.query.ticketStatus) await attachInstallationTicketStatus([delivery]);
    res.json(delivery);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   SHARED LOCATION (WhatsApp / Maps "Open with")
   ─ GET  /delivery-list-active      slim list for the attach sheet
   ─ POST /delivery/:id/attach-shared-proof
   ─ POST /resolve-maps-link         short links + place names
   ════════════════════════════════════════════════ */

function parseLatLngPair(str) {
  const m = String(str || "").match(/(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)/);
  if (!m) return null;
  const lat = parseFloat(m[1]);
  const lng = parseFloat(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

function extractCoordsFromMapsUrl(raw) {
  if (!raw) return null;
  let text = String(raw).trim();
  try { text = decodeURIComponent(text); } catch { /* keep as-is */ }

  // geo:lat,lng?q=lat,lng(label) — WhatsApp sends geo:0,0?q=<lat>,<lng>
  let m = text.match(/geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/i);
  if (m) {
    let lat = parseFloat(m[1]), lng = parseFloat(m[2]);
    if (lat === 0 && lng === 0) {
      const qm = text.match(/[?&]q=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
      if (qm) { lat = parseFloat(qm[1]); lng = parseFloat(qm[2]); }
    }
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)) {
      const lbl = text.match(/[?&]q=[^&]*?\(([^)]+)\)/);
      return { lat, lng, label: lbl ? lbl[1] : null };
    }
  }
  // ...!3d<lat>!4d<lng>...
  m = text.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]), label: null };
  // .../@<lat>,<lng>,<zoom>...
  m = text.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]), label: null };

  // Query params: q / query / ll / center / destination
  try {
    const u = new URL(text);
    for (const key of ["q", "query", "ll", "center", "destination", "daddr"]) {
      const v = u.searchParams.get(key);
      if (!v) continue;
      const pair = parseLatLngPair(v);
      if (pair) return { ...pair, label: null };
    }
    // Place-name search — return the label so the caller can geocode it.
    const q = u.searchParams.get("q") || u.searchParams.get("query");
    if (q && !parseLatLngPair(q)) return { lat: null, lng: null, label: q };
  } catch { /* not a URL */ }

  const pair = parseLatLngPair(text);
  if (pair) return { ...pair, label: null };
  return null;
}

app.get("/delivery-list-active", readLimiter, authenticate, authorize(["driver", "admin", "accountant"]), async (req, res) => {
  try {
    const includeDelivered = req.query.include_delivered === "1";
    const found = new Map();

    const activeConstraints = [];
    addStoreFilter(activeConstraints, req.user);
    const activeSnap = await getDocs(query(
      collection(db, "deliveries"),
      ...activeConstraints,
      where("status", "in", ["pending", "booked", "loaded"]),
      limit(300)
    ));
    activeSnap.docs.forEach(d => found.set(d.id, d.data()));

    if (includeDelivered) {
      const doneConstraints = [];
      addStoreFilter(doneConstraints, req.user);
      if (req.user.role === "driver" && req.user.driver_id) {
        doneConstraints.push(where("assigned_driver_id", "==", req.user.driver_id));
      }
      try {
        const doneSnap = await getDocs(query(
          collection(db, "deliveries"),
          ...doneConstraints,
          where("status", "==", "delivered"),
          limit(100)
        ));
        doneSnap.docs.forEach(d => found.set(d.id, d.data()));
      } catch (err) {
        // Non-fatal: the active list is still useful without delivered DOs.
        console.warn("/delivery-list-active delivered query failed:", err.message);
      }
    }

    const list = [...found.entries()].map(([id, d]) => ({
      id,
      customer_name: d.customer_name || "",
      phone: d.phone || "",
      address: d.address || "",
      area: d.area || "",
      product_name: d.product_name || "",
      status: d.status || "",
      priority: d.priority || "normal",
      estimated_delivery_time: d.estimated_delivery_time || "",
      assigned_driver_id: d.assigned_driver_id || "",
      assigned_driver_name: d.assigned_driver_name || "",
      delivered_location: d.delivered_location || null,
      delivered_timestamp: d.delivered_timestamp
        ? (d.delivered_timestamp.toMillis ? d.delivered_timestamp.toMillis() : d.delivered_timestamp)
        : null,
      created_timestamp: d.created_timestamp?.toMillis ? d.created_timestamp.toMillis() : 0
    }));

    list.sort((a, b) => (b.created_timestamp || 0) - (a.created_timestamp || 0));
    res.json(list);
  } catch (error) {
    console.error("/delivery-list-active error:", error.message);
    res.status(500).json({ error: error.message });
  }
});

app.post("/delivery/:id/attach-shared-proof", upload.single("photo"), offlineSyncAuth, async (req, res) => {
  try {
    const refDoc = doc(db, "deliveries", req.params.id);
    const snap = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });
    const delivery = snap.data();

    if (!req.user.isSuperAdmin && req.user.storeId && delivery.storeId && delivery.storeId !== req.user.storeId) {
      return res.status(403).json({ error: "Store access denied" });
    }

    const latRaw = req.body.lat;
    const lngRaw = req.body.lng;
    const lat = Number(latRaw);
    const lng = Number(lngRaw);
    if (latRaw === undefined || latRaw === "" || lngRaw === undefined || lngRaw === "" ||
        !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: "Valid lat and lng are required" });
    }

    // Delivery time: accept ms epoch or ISO; clamp to [now-30d, now+24h].
    let deliveredMs = NaN;
    if (req.body.delivered_at !== undefined && req.body.delivered_at !== "") {
      const raw = String(req.body.delivered_at);
      deliveredMs = /^\d+$/.test(raw) ? Number(raw) : new Date(raw).getTime();
    }
    if (!Number.isFinite(deliveredMs) || deliveredMs <= 0 ||
        deliveredMs > Date.now() + 24 * 60 * 60 * 1000 ||
        deliveredMs < Date.now() - 30 * 24 * 60 * 60 * 1000) {
      deliveredMs = Date.now();
    }

    // Resolve the human name — driver JWTs carry only the id.
    let actorId = req.user.driver_id || req.user.staff_id || req.user.id || req.user.uid || null;
    let actorName = req.user.name || req.user.username || req.user.email || "";
    if (req.user.role === "driver" && req.user.driver_id) {
      try {
        const dSnap = await getDoc(doc(db, "drivers", req.user.driver_id));
        if (dSnap.exists() && dSnap.data().driver_name) actorName = dSnap.data().driver_name;
      } catch { /* keep fallback */ }
    }
    if (!actorName) actorName = req.user.role === "driver" ? "Driver" : "Staff";

    let photoUrl = null;
    if (req.file) {
      const photoRef = ref(storage, "delivery_proofs_delivered/" + Date.now() + "_shared_" + req.params.id);
      await uploadBytes(photoRef, req.file.buffer, { contentType: req.file.mimetype });
      photoUrl = await getDownloadURL(photoRef);
    }

    const currentStatus = String(delivery.status || "").toLowerCase();
    const markDelivered = String(req.body.mark_delivered || "") === "true";
    const canPromote = ["pending", "booked", "loaded"].includes(currentStatus);
    const nextStatus = markDelivered && canPromote ? "delivered" : currentStatus;

    const update = {
      delivered_location: { lat, lng },
      delivered_timestamp: Timestamp.fromMillis(deliveredMs),
      location_source: "shared_maps",
      proof_source: "whatsapp_share",
      delivered_by_id: actorId,
      delivered_by_name: actorName,
      ...(markDelivered && canPromote && { status: "delivered" }),
      ...(photoUrl && { photo_delivered_url: photoUrl }),
      ...(req.body.address && { shared_location_label: String(req.body.address).slice(0, 300) })
    };

    await updateDoc(refDoc, update);
    invalidateDeliveriesCache();
    logActivity({
      action: "attach_shared_proof",
      entityType: "delivery",
      entityId: req.params.id,
      label: delivery.customer_name || delivery.phone || "",
      details: `Shared location attached (${lat.toFixed(5)}, ${lng.toFixed(5)})` +
        (photoUrl ? " + photo" : "") + (nextStatus !== currentStatus ? " — marked delivered" : ""),
      req
    });

    res.json({ success: true, status: nextStatus });
  } catch (error) {
    console.error("/attach-shared-proof error:", error.message);
    res.status(500).json({ error: error.message });
  }
});

app.post("/resolve-maps-link", readLimiter, authenticate, async (req, res) => {
  try {
    const rawUrl = String(req.body?.url || "").trim();
    const rawQuery = String(req.body?.query || "").trim();
    const raw = rawUrl || rawQuery;
    if (!raw) return res.status(400).json({ error: "url or query required" });

    let parsed = extractCoordsFromMapsUrl(raw);

    // Short links (maps.app.goo.gl / goo.gl / g.co) carry no coords until
    // resolved. Only these known hosts are fetched — never arbitrary URLs.
    if (!parsed || parsed.lat == null) {
      let host = "";
      try { host = new URL(raw).hostname.toLowerCase(); } catch { /* not a URL */ }
      const isShortHost = /^(maps\.app\.goo\.gl|goo\.gl|g\.co)$/i.test(host);
      if (isShortHost) {
        try {
          const resp = await fetch(raw, { redirect: "follow", signal: AbortSignal.timeout(6000) });
          if (resp.url && resp.url !== raw) {
            parsed = extractCoordsFromMapsUrl(resp.url) || parsed;
          }
        } catch (err) {
          console.warn("/resolve-maps-link fetch failed:", err.message);
        }
      }
    }

    // Place-name only → geocode via the existing Places service.
    if ((!parsed || parsed.lat == null) && (parsed?.label || rawQuery)) {
      try {
        const place = await searchPlace(parsed?.label || rawQuery);
        if (place && Number.isFinite(place.latitude) && Number.isFinite(place.longitude)) {
          return res.json({ lat: place.latitude, lng: place.longitude, label: place.name || place.address || raw });
        }
      } catch (err) {
        console.warn("/resolve-maps-link geocode failed:", err.message);
      }
    }

    if (!parsed || parsed.lat == null) {
      return res.status(422).json({ error: "Could not extract coordinates" });
    }
    res.json({ lat: parsed.lat, lng: parsed.lng, label: parsed.label || null });
  } catch (error) {
    console.error("/resolve-maps-link error:", error.message);
    res.status(500).json({ error: error.message });
  }
});

app.put("/delivery/:id", authenticate, async (req, res) => {
  const refDoc = doc(db, "deliveries", req.params.id);
  const snap = await getDoc(refDoc);
  if (!snap.exists()) return res.status(404).json({ error: "Not found" });
  const delivery = snap.data();
  // Admin/accountant may edit a delivery in ANY status (fixing details,
  // photos are handled by /correctDelivery). Non-admin staff remain
  // restricted to pending/booked.
  const isAdminAcct = req.user.role === "admin" || req.user.role === "accountant";
  if (!isAdminAcct && delivery.status !== "pending" && delivery.status !== "booked") {
    return res.status(400).json({ error: "Only pending or booked deliveries can be edited" });
  }
  if (!req.user.isSuperAdmin && req.user.storeId && delivery.storeId && delivery.storeId !== req.user.storeId) {
    return res.status(403).json({ error: "Store access denied" });
  }
  const ALLOWED = [
    "customer_name", "phone", "address", "area", "product_name",
    "product_serial_number", "invoice_number", "priority",
    "driver_instructions", "assigned_driver_id", "assigned_driver_name",
    "is_self_pickup", "pickup_from", "storeId", "sale_price",
    "sold_by_name", "freight_charged", "freight_amount",
    "delivery_mode", "porter_invoice_number", "porter_vehicle_number",
    "porter_courier_name", "porter_phone",
    "ocr_serial_candidates", "ocr_model_number", "ocr_match_percent"
  ];
  const update = {};
  for (const field of ALLOWED) {
    if (req.body[field] !== undefined) update[field] = req.body[field];
  }
  if (req.body.estimated_delivery_time) {
    const isAdmin = req.user.role === "admin";
    let eta = req.body.estimated_delivery_time;
    // Admins may set a past ETA for metadata corrections. For everyone else a past
    // ETA must not dead-end the save (the edit form always re-submits the DO's
    // existing ETA, so an old DO could never be saved) — push it to now + 30 min,
    // which keeps the original intent of never scheduling into the past.
    // "On-Demand" is not a date and passes straight through.
    if (!isAdmin && !isNaN(new Date(eta)) && new Date(eta) < new Date()) {
      eta = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    }
    update.estimated_delivery_time = eta;
    // Only pending/booked deliveries are re-derived from the ETA. Once a DO
    // is loaded/delivered/failed its status reflects the real journey — an
    // admin fixing the ETA must not regress it back to booked/pending.
    if (delivery.status === "pending" || delivery.status === "booked") {
      update.status = statusForETA(eta);
    }
  }
  if (Object.keys(update).length === 0) return res.status(400).json({ error: "No valid fields to update" });
  await updateDoc(refDoc, update);
  invalidateDeliveriesCache();
  res.json({ success: true });
});

app.delete("/delivery/:id", authenticate, authorize(["admin"]), async (req, res) => {
  const snap = await getDoc(doc(db, "deliveries", req.params.id));
  const d = snap.exists() ? snap.data() : null;
  await deleteDoc(doc(db, "deliveries", req.params.id));
  invalidateDeliveriesCache();
  if (d) logActivity({ action: "delete_delivery", entityType: "delivery", entityId: req.params.id, label: d.customer_name || d.phone || "", details: "Delivery deleted by admin", req });
  res.json({ success: true });
});

/* ════════════════════════════════════════════════
   BATCH UPDATE DELIVERIES (admin UI)
   POST /batch/deliveries
   Body: { ids: string[], driverId?: string, driverName?: string, status?: string }
   Updates status and/or driver for multiple deliveries at once.
   Does not require photo uploads — lightweight batch operation.
   Only affects deliveries in "booked" or "pending" status.
════════════════════════════════════════════════ */
app.post("/batch/deliveries", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const { ids, driverId, driverName, status } = req.body;
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: "No delivery IDs provided" });
    }
    if (ids.length > 100) {
      return res.status(400).json({ error: "Batch limit is 100 deliveries" });
    }
    if (!driverId && !driverName && !status) {
      return res.status(400).json({ error: "Nothing to update — provide driver and/or status" });
    }
    const VALID_STATUSES = ["booked", "pending", "loaded", "delivered", "failed", "closed"];
    if (status && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ error: "Invalid status" });
    }
    const results = [];
    for (const id of ids) {
      try {
        const refDoc = doc(db, "deliveries", id);
        const snap = await getDoc(refDoc);
        if (!snap.exists()) { results.push({ id, error: "Not found" }); continue; }
        const delivery = snap.data();
        if (delivery.status !== "booked" && delivery.status !== "pending") {
          results.push({ id, error: `Invalid status: ${delivery.status}` }); continue;
        }
        const update = {};
        if (driverId) update.assigned_driver_id = driverId;
        if (driverName) update.assigned_driver_name = driverName;
        // Assigning to Porter makes it a Porter delivery; assigning away clears Porter mode
        if (driverName) {
          const isPorterDriverName = driverName.toLowerCase() === "porter";
          update.delivery_mode  = isPorterDriverName ? "porter" : "";
          update.is_self_pickup = isPorterDriverName ? true : false;
        }
        if (status) update.status = status;
        if (Object.keys(update).length) {
          await updateDoc(refDoc, update);
          results.push({ id, success: true });
        }
      } catch (e) {
        results.push({ id, error: e.message });
      }
    }
    invalidateDeliveriesCache();
    res.json({ success: true, results });
  } catch (error) {
    console.error("/batch/deliveries error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   DELETE FAILED DELIVERY (accountant)
   Only allows deletion of failed-status deliveries.
   Requires a deletion reason for audit trail.
════════════════════════════════════════════════ */
app.post("/deleteFailedDelivery/:id", authenticate, authorize(["accountant", "admin"]), async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason || !reason.trim()) {
      return res.status(400).json({ error: "Deletion reason is required" });
    }

    const refDoc = doc(db, "deliveries", req.params.id);
    const snap   = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });

    const delivery = snap.data();
    if (delivery.status !== "failed") {
      return res.status(400).json({ error: "Only failed deliveries can be deleted by accountant" });
    }

    // Soft audit: log the deletion before deleting
    console.log(`[DELETE] Failed delivery ${req.params.id} deleted by accountant. Reason: ${reason.trim()}`);

    await deleteDoc(refDoc);
    invalidateDeliveriesCache();
    logActivity({ action: "delete_failed_delivery", entityType: "delivery", entityId: req.params.id, label: delivery.customer_name || delivery.phone || "", details: `Failed delivery deleted. Reason: ${(reason || "").trim()}`, req });
    res.json({ success: true });
  } catch (error) {
    console.error("/deleteFailedDelivery error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   MARK LOADED
═══════════════════════════════════════════════ */

/* ════ CLOSE A STALE DO ════
   Pending/booked DOs that never moved can be closed instead of lingering.
   Closed DOs get their own status/badge and leave the pending queue. */
app.post("/closeDelivery/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const refDoc = doc(db, "deliveries", req.params.id);
    const snap   = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });

    const delivery = snap.data();
    if (!["booked", "pending"].includes(delivery.status)) {
      return res.status(400).json({ error: "Only booked or pending DOs can be closed" });
    }
    if (!req.user.isSuperAdmin && req.user.storeId && delivery.storeId && delivery.storeId !== req.user.storeId) {
      return res.status(403).json({ error: "Store access denied" });
    }

    const reason = String(req.body?.reason || "").trim().slice(0, 300);
    await updateDoc(refDoc, {
      status: "closed",
      previous_status: delivery.status,
      close_reason: reason,
      closed_at: Timestamp.now(),
      closed_by_name: req.user.name || req.user.email || "Staff",
      closed_by_role: req.user.role || "",
    });

    invalidateDeliveriesCache();
    logActivity({
      action: "close_delivery",
      entityType: "delivery",
      entityId: req.params.id,
      label: delivery.customer_name || delivery.phone || "",
      details: reason ? `DO closed. Reason: ${reason}` : "DO closed",
      req,
    });
    res.json({ success: true });
  } catch (error) {
    console.error("/closeDelivery error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════ NON-DO PHOTO LIBRARY ════
   Staff photograph a product handed over without a DO; the accountant later
   attaches that photo to the DO they create. */
const nonDoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 2 }
});
const nonDoPhoto = (req, res, next) => {
  nonDoUpload.fields([{ name: "photo", maxCount: 1 }, { name: "photo_outdoor", maxCount: 1 }])(req, res, (err) => {
    if (err) {
      const tooBig = err.code === "LIMIT_FILE_SIZE";
      return res.status(400).json({ error: tooBig ? "Each photo must be under 5 MB." : "Could not read the photos." });
    }
    next();
  });
};

app.post("/non-do-photos", authenticate, authorize(["staff", "accountant"]), nonDoPhoto, async (req, res) => {
  try {
    const indoorFile  = req.files?.photo?.[0] || null;
    const outdoorFile = req.files?.photo_outdoor?.[0] || null;
    if (!indoorFile) return res.status(400).json({ error: "A photo is required" });
    if (!/^image\//i.test(indoorFile.mimetype || "") || (outdoorFile && !/^image\//i.test(outdoorFile.mimetype || ""))) {
      return res.status(400).json({ error: "Only image files are allowed." });
    }

    const customer_name = String(req.body?.customer_name || "").trim().slice(0, 120);
    if (!customer_name) return res.status(400).json({ error: "Customer name is required" });

    const store = await storeKeyForUser(req.user);
    if (!store) return res.status(400).json({ error: "This account has no store" });

    const serial_number = String(req.body?.serial_number || "").trim().slice(0, 80);
    const note = String(req.body?.note || "").trim().slice(0, 300);

    const uploadOne = async (file, suffix) => {
      const ext = (file.mimetype.split("/")[1] || "jpg").replace("jpeg", "jpg").replace(/\W/g, "");
      const path = `non_do_photos/${Date.now()}_${store}${suffix}.${ext}`;
      const storageRef = ref(storage, path);
      await uploadBytes(storageRef, file.buffer, { contentType: file.mimetype });
      return { path, url: await getDownloadURL(storageRef) };
    };

    const main = await uploadOne(indoorFile, "");
    const outdoor = outdoorFile ? await uploadOne(outdoorFile, "_outdoor") : null;

    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);
    const captured_location = (Number.isFinite(lat) && Number.isFinite(lng))
      ? { lat, lng }
      : null;

    const docRef = await addDoc(collection(db, "non_do_photos"), {
      store,
      customer_name,
      serial_number,
      note,
      photo_url: main.url,
      photo_path: main.path,
      ...(outdoor && { photo_outdoor_url: outdoor.url, photo_outdoor_path: outdoor.path }),
      ...(captured_location && { captured_location }),
      status: "open",
      used_delivery_id: "",
      used_at: null,
      captured_at: Timestamp.now(),
      captured_by_id: req.user.staff_id || req.user.id || null,
      captured_by_name: req.user.name || req.user.email || "Staff",
    });

    res.json({
      success: true,
      id: docRef.id,
      url: main.url,
      ...(outdoor && { photo_outdoor_url: outdoor.url }),
    });
  } catch (error) {
    console.error("/non-do-photos upload error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/non-do-photos", authenticate, authorize(["staff", "admin", "accountant"]), async (req, res) => {
  try {
    const conditions = [collection(db, "non_do_photos")];
    const store = req.user.role === "admin"
      ? String(req.query.store || "").trim()
      : (await storeKeyForUser(req.user) || "");
    if (store) conditions.push(where("store", "==", store));
    if (req.query.status === "open") conditions.push(where("status", "==", "open"));
    conditions.push(limit(200));

    const snap = await getDocs(query(...conditions));
    const items = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.captured_at?.seconds || 0) - (a.captured_at?.seconds || 0))
      .slice(0, 100);
    res.json(items);
  } catch (error) {
    console.error("/non-do-photos list error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.post("/delivery/:id/attach-library-photo", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const photoId = String(req.body?.photoId || "").trim();
    const slot = req.body?.slot === "loaded" ? "loaded" : "delivered";
    if (!photoId) return res.status(400).json({ error: "photoId is required" });

    const libRef  = doc(db, "non_do_photos", photoId);
    const libSnap = await getDoc(libRef);
    if (!libSnap.exists()) return res.status(404).json({ error: "Library photo not found" });
    const lib = libSnap.data();

    const delRef  = doc(db, "deliveries", req.params.id);
    const delSnap = await getDoc(delRef);
    if (!delSnap.exists()) return res.status(404).json({ error: "Delivery not found" });
    const delivery = delSnap.data();

    const pathFrom = (p, u) => p || decodeURIComponent(String(u || "").split("/o/")[1]?.split("?")[0] || "") || "";
    const srcPath        = pathFrom(lib.photo_path, lib.photo_url);
    const srcOutdoorPath = pathFrom(lib.photo_outdoor_path, lib.photo_outdoor_url);
    if (!srcPath) return res.status(400).json({ error: "Library photo file is missing" });

    // Self-pickup and Porter hand-offs are complete at the counter/courier, so
    // attaching their photo also delivers them. A normal DO only becomes loaded.
    const isHandover = delivery.is_self_pickup === true || delivery.delivery_mode === "porter";
    const effectiveSlot = isHandover ? "delivered" : slot;
    const folder = effectiveSlot === "loaded" ? "delivery_proofs_loaded" : "delivery_proofs_delivered";
    const copyFromLibrary = async (src, suffix) => {
      const ext  = (src.split(".").pop() || "jpg").replace(/\W/g, "") || "jpg";
      const dest = `${folder}/${Date.now()}_from_library_${photoId}${suffix}.${ext}`;
      // Copy, don't move: replacing a DO photo later deletes its delivery proof,
      // and the library original must survive that.
      await adminBucket.file(src).copy(adminBucket.file(dest));
      return await getDownloadURL(ref(storage, dest));
    };

    const url = await copyFromLibrary(srcPath, "");
    const outdoorUrl = srcOutdoorPath ? await copyFromLibrary(srcOutdoorPath, "_outdoor") : null;

    const nextStatus = delivery.status === "delivered"
      ? "delivered"
      : (isHandover ? "delivered" : "loaded");

    const actorName = req.user?.name || req.user?.email || "Staff";
    const actorId   = req.user?.staff_id || req.user?.id || null;

    const updates = {
      [effectiveSlot === "loaded" ? "photo_loaded_url" : "photo_delivered_url"]: url,
      ...(outdoorUrl && {
        [effectiveSlot === "loaded" ? "photo_loaded_outdoor_url" : "photo_delivered_outdoor_url"]: outdoorUrl,
      }),
      photo_source_library_id: photoId,
      photo_attached_by_name: actorName,
      photo_attached_by_id: actorId,
      photo_attached_at: Timestamp.now(),
      status: nextStatus,
    };
    if (nextStatus === "loaded") {
      updates.loaded_by_name = actorName;
      updates.loaded_by_id = actorId;
    }
    if (nextStatus === "delivered") {
      updates.delivered_by_name = actorName;
      updates.delivered_by_id = actorId;
    }
    if (nextStatus === "delivered" && delivery.status !== "delivered") {
      updates.delivered_timestamp = Timestamp.now();
    }
    if (nextStatus === "loaded" && delivery.status !== "loaded") {
      updates.loaded_timestamp = Timestamp.now();
    }
    if (!delivery.product_serial_number && lib.serial_number) {
      updates.product_serial_number = String(lib.serial_number).trim();
    }

    await updateDoc(delRef, updates);
    await updateDoc(libRef, {
      status: "used",
      used_delivery_id: req.params.id,
      used_at: Timestamp.now(),
    });

    invalidateDeliveriesCache();
    logActivity({
      action: "attach_library_photo",
      entityType: "delivery",
      entityId: req.params.id,
      label: delivery.customer_name || "",
      details: `Non-DO photo attached as ${effectiveSlot} photo; status ${delivery.status} → ${nextStatus}`,
      req,
    });
    res.json({ success: true, url, slot: effectiveSlot, status: nextStatus });
  } catch (error) {
    console.error("/delivery/:id/attach-library-photo error:", error);
    res.status(500).json({ error: error.message });
  }
});

// Returns true if product name suggests it's an AC (has indoor + outdoor units)
function isACProduct(productName) {
  if (!productName) return false;
  const p = productName.toUpperCase();
  return /\bAC\b|\bAIR\s*CONDITIONER\b|SPLIT\s+AC|WINDOW\s+AC|INVERTER\s+AC/i.test(p);
}

app.post("/markLoaded/:id", upload.fields([
  { name: "photo",        maxCount: 1 },
  { name: "photo_indoor", maxCount: 1 },
  { name: "photo_outdoor", maxCount: 1 }
]), offlineSyncAuth, async (req, res) => {
  try {
    const refDoc = doc(db, "deliveries", req.params.id);
    const snap   = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Not found" });

    const delivery = snap.data();
    if (delivery.status === "loaded" && req.offlineSync) {
      // Idempotent retry of an offline action that already succeeded.
      return res.json({ success: true, alreadyLoaded: true });
    }
    if (delivery.status !== "pending") return res.status(400).json({ error: "Invalid status" });

    let finalSerial = delivery.product_serial_number;
    if (!finalSerial) {
      if (!req.body.serial) return res.status(400).json({ error: "Serial required" });
      finalSerial = req.body.serial;
    }

    const productName = delivery.product_name || "";
    const isAC = isACProduct(productName);

    // Determine which photo fields to require based on product type
    let indoorPhoto = req.files?.photo_indoor?.[0] || req.files?.photo?.[0]; // backward compat
    let outdoorPhoto = req.files?.photo_outdoor?.[0];

    // Validation: non-AC needs at least one photo; AC needs both
    if (!isAC && !indoorPhoto) {
      return res.status(400).json({ error: "Photo required" });
    }
    if (isAC && (!indoorPhoto || !outdoorPhoto)) {
      return res.status(400).json({
        error: "AC requires photos of both indoor and outdoor units"
      });
    }

    // Upload indoor (or primary) photo
    let photo_loaded_url = null;
    if (indoorPhoto) {
      const indoorRef = ref(storage, "delivery_proofs_loaded/" + Date.now() + "_indoor");
      await uploadBytes(indoorRef, indoorPhoto.buffer, { contentType: indoorPhoto.mimetype });
      photo_loaded_url = await getDownloadURL(indoorRef);
    }

    // Upload outdoor photo (AC only)
    let photo_loaded_outdoor_url = null;
    if (outdoorPhoto) {
      const outdoorRef = ref(storage, "delivery_proofs_loaded/" + Date.now() + "_outdoor");
      await uploadBytes(outdoorRef, outdoorPhoto.buffer, { contentType: outdoorPhoto.mimetype });
      photo_loaded_outdoor_url = await getDownloadURL(outdoorRef);
    }

    const loadedUpdate = {
      status: "loaded",
      product_serial_number: finalSerial,
      loaded_timestamp: req.offlineSync ? actionTimestamp(req.body) : Timestamp.now(),
      loaded_by_id:   req.user?.staff_id || req.user?.id || req.user?.driver_id || null,
      loaded_by_name: req.user?.name || req.user?.email || (req.user?.role === "driver" ? "Driver" : "Staff"),
      photo_loaded_url: photo_loaded_url,
      ...(photo_loaded_outdoor_url && { photo_loaded_outdoor_url })
      // Freight is captured at delivery time (markDelivered), not here
    };
    // Only set loaded_location when both lat and lng are valid — Firestore
    // rejects `undefined` field values, and an offline-recorded action may
    // have no GPS if the device had no fix at capture time.
    if (req.body.lat != null && req.body.lng != null) {
      loadedUpdate.loaded_location = { lat: req.body.lat, lng: req.body.lng };
    }
    // Optional: driver confirmed a product name via OCR matching
    if (req.body.product_name && String(req.body.product_name).trim()) {
      loadedUpdate.product_name = String(req.body.product_name).trim().toUpperCase();
    }
    // Optional: OCR metadata for the accountant's review popup
    if (req.body.ocr_serial_candidates) {
      let cands = req.body.ocr_serial_candidates;
      if (typeof cands === "string") { try { cands = JSON.parse(cands); } catch { cands = []; } }
      if (Array.isArray(cands) && cands.length) {
        loadedUpdate.ocr_serial_candidates = cands.map(c => String(c).trim()).filter(Boolean).slice(0, 10);
      }
    }
    if (req.body.ocr_match_percent) {
      const pct = parseInt(req.body.ocr_match_percent, 10);
      if (!isNaN(pct)) loadedUpdate.ocr_match_percent = pct;
    }
    if (req.body.ocr_model_number && String(req.body.ocr_model_number).trim()) {
      loadedUpdate.ocr_model_number = String(req.body.ocr_model_number).trim().toUpperCase();
    }
    await updateDoc(refDoc, loadedUpdate);

    // Update inventory_serials: set location to in_transit, status to assigned
    const serialSnap = await getDocs(query(
      collection(db, "inventory_serials"),
      where("serial", "==", finalSerial.trim())
    ));
    if (!serialSnap.empty) {
      await updateDoc(doc(db, "inventory_serials", serialSnap.docs[0].id), {
        location: "in_transit",
        status: "assigned",
        deliveryId: req.params.id,
        updatedAt: Timestamp.now()
      });
    }

    // ✅ Respond immediately — push runs in background
    invalidateDeliveriesCache();
    res.json({ success: true });

    // Verify the burned-in proof stamp in the background — decodes the in-memory
    // upload, so there is no re-download of the photo we just stored.
    verifyAndStoreProofStamp({
      refDoc,
      deliveryId:  req.params.id,
      buffer:      (indoorPhoto || outdoorPhoto)?.buffer,
      formLat:     req.body?.lat,
      formLng:     req.body?.lng,
      rawFallback: req.body?.proof_stamp_raw,
      stage:       "loaded"
    });

    sendAccountantPush("📦 Delivery Loaded", `${delivery.customer_name} - ${delivery.address}`)
      .catch(e => console.warn("Push error:", e.message));
  } catch (error) {
    console.error("/markLoaded error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   MARK DELIVERED
═══════════════════════════════════════════════ */

app.post("/markDelivered/:id", upload.fields([
  { name: "photo",        maxCount: 1 },
  { name: "photo_indoor", maxCount: 1 },
  { name: "photo_outdoor", maxCount: 1 }
]), offlineSyncAuth, async (req, res) => {
  try {
    const refDoc = doc(db, "deliveries", req.params.id);

    // Idempotency guard — prevent double-delivery
    const snapBefore = await getDoc(refDoc);
    if (!snapBefore.exists()) return res.status(404).json({ error: "Not found" });
    if (snapBefore.data().status === "delivered") {
      // Offline retry after the first sync already succeeded → treat as success.
      if (req.offlineSync) return res.json({ success: true, alreadyDelivered: true });
      return res.status(409).json({ error: "Delivery already marked as delivered" });
    }

    const deliveryData = snapBefore.data();
    const delivLat = req.body.lat;
    const delivLng = req.body.lng;
    // Porter DOs have no "loaded" stage — the counter hand-over IS the delivery.
    // Accept a serial in the request when the DO doesn't have one yet.
    const isPorter  = deliveryData.delivery_mode === "porter";
    const serialToUse = deliveryData.product_serial_number || String(req.body.serial || "").trim();

    // Determine which photo fields to require based on product type
    let indoorPhoto = req.files?.photo_indoor?.[0] || req.files?.photo?.[0]; // backward compat
    let outdoorPhoto = req.files?.photo_outdoor?.[0];
    const productName = deliveryData.product_name || "";
    const isAC = isACProduct(productName);

    if (!isAC && !indoorPhoto) return res.status(400).json({ error: "Photo required" });
    if (isAC && (!indoorPhoto || !outdoorPhoto)) {
      return res.status(400).json({ error: "AC requires photos of both indoor and outdoor units" });
    }

    // Upload indoor (or primary) photo
    let photo_delivered_url = null;
    if (indoorPhoto) {
      const indoorRef = ref(storage, "delivery_proofs_delivered/" + Date.now() + "_indoor");
      await uploadBytes(indoorRef, indoorPhoto.buffer, { contentType: indoorPhoto.mimetype });
      photo_delivered_url = await getDownloadURL(indoorRef);
    }

    // Upload outdoor photo (AC only)
    let photo_delivered_outdoor_url = null;
    if (outdoorPhoto) {
      const outdoorRef = ref(storage, "delivery_proofs_delivered/" + Date.now() + "_outdoor");
      await uploadBytes(outdoorRef, outdoorPhoto.buffer, { contentType: outdoorPhoto.mimetype });
      photo_delivered_outdoor_url = await getDownloadURL(outdoorRef);
    }

    // ── Batch freight check ──────────────────────────────────────────────
    // If this delivery is part of a batch, check if a sibling already has
    // driver freight saved — if so, this item is a secondary (no freight saved)
    let batchFreightAlreadySet = false;
    if (deliveryData.batch_id) {
      const batchSnap = await getDocs(query(
        collection(db, "deliveries"),
        where("batch_id", "==", deliveryData.batch_id),
        where("freight_set_by", "==", "driver")
      ));
      batchFreightAlreadySet = !batchSnap.empty;
    }

    // Determine freight fields to save
    // Freight is always set at delivery time — ₹0 is valid (driver pays nothing but still logged)
    const freightFields = (() => {
      // Porter hand-over is not a driver delivery — driver freight doesn't apply.
      if (isPorter) return {};
      // Accountant already set freight at creation — don't touch it
      if (deliveryData.freight_charged) return {};
      // Batch secondary — freight already entered on primary item
      if (batchFreightAlreadySet) return { batch_freight_secondary: true };
      // Parse driver-entered amount (mandatory — ₹0 is valid)
      const freightNum = parseFloat(req.body.driver_freight_amount ?? 0);
      const amount = isNaN(freightNum) ? 0 : Math.max(0, freightNum);
      return {
        freight_charged: true,
        freight_amount: amount,
        freight_set_by: "driver",
        ...(deliveryData.batch_id ? { batch_freight_primary: true } : {})
      };
    })();

    // Write delivered status + freight. Only set delivered_location when both
    // lat and lng are valid — Firestore rejects `undefined` field values, and
    // an offline-recorded action may have no GPS if the device had no fix.
    const deliveredLocation = (delivLat != null && delivLng != null)
      ? { lat: delivLat, lng: delivLng }
      : null;

    await updateDoc(refDoc, {
      status: "delivered",
      delivered_timestamp: req.offlineSync ? actionTimestamp(req.body) : Timestamp.now(),
      ...(!deliveryData.product_serial_number && serialToUse && { product_serial_number: serialToUse }),
      ...(deliveredLocation && { delivered_location: deliveredLocation }),
      delivered_by_id:   req.user?.staff_id || req.user?.id || req.user?.driver_id || null,
      delivered_by_name: req.user?.name || req.user?.email || (req.user?.role === "driver" ? "Driver" : "Staff"),
      photo_delivered_url: photo_delivered_url,
      ...(photo_delivered_outdoor_url && { photo_delivered_outdoor_url }),
      ...freightFields
    });

    // Update inventory_serials: set status to sold, location to delivered, store customer
    const serial = serialToUse;
    if (serial) {
      const serialSnap = await getDocs(query(
        collection(db, "inventory_serials"),
        where("serial", "==", serial.trim())
      ));
      if (!serialSnap.empty) {
        await updateDoc(doc(db, "inventory_serials", serialSnap.docs[0].id), {
          status: "sold",
          location: "delivered",
          customer: deliveryData.customer_name || null,
          updatedAt: Timestamp.now()
        });
      }
    }

    // ✅ Respond to driver immediately
    invalidateDeliveriesCache();
    res.json({ success: true });

    // Run distance calculation + notifications in background (non-blocking)
    (async () => {
      try {
        // Record the proof-stamp verdict first — it is what the office audits.
        await verifyAndStoreProofStamp({
          refDoc,
          deliveryId:  req.params.id,
          buffer:      (indoorPhoto || outdoorPhoto)?.buffer,
          formLat:     delivLat,
          formLng:     delivLng,
          rawFallback: req.body?.proof_stamp_raw,
          stage:       "delivered"
        });

        let distance_km = null;
        const loadedLoc = deliveryData.loaded_location;
        if (loadedLoc?.lat && loadedLoc?.lng && delivLat && delivLng) {
          try {
            // OSRM — free, no API key needed
            const osrmUrl = `https://router.project-osrm.org/route/v1/driving/` +
              `${loadedLoc.lng},${loadedLoc.lat};${delivLng},${delivLat}` +
              `?overview=false`;
            const osrmRes  = await fetch(osrmUrl);
            const osrmData = await osrmRes.json();
            if (osrmData.code === "Ok" && osrmData.routes?.[0]) {
              distance_km = parseFloat((osrmData.routes[0].distance / 1000).toFixed(2));
              await updateDoc(refDoc, { distance_km });
            }
          } catch (osrmErr) {
            console.error("OSRM distance error:", osrmErr.message);
          }
        }

        const snap = await getDoc(refDoc);
        const d    = snap.data();
        await sendAccountantPush("✅ Delivery Delivered", `${d.customer_name} - ${d.address}`);

        // Auto-create installation ticket if product requires it
        await autoCreateServiceTicket(d, refDoc.id).catch(e =>
          console.warn("[autoTicket] error:", e.message)
        );
      } catch (bgErr) {
        console.error("Background post-delivery tasks error:", bgErr.message);
      }
    })();

  } catch (error) {
    console.error("/markDelivered error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   DRIVERS
════════════════════════════════════════════════ */

app.post("/addDriver", authenticate, authorize(["admin"]), async (req, res) => {
  const { driver_name, phone, vehicle_number, vehicle_make, vehicle_model, pin, storeId } = req.body;
  if (!driver_name) return res.status(400).json({ error: "Driver name required" });
  if (!pin || !/^\d{6}$/.test(pin)) return res.status(400).json({ error: "PIN must be exactly 6 digits" });

  const pinHash = await bcrypt.hash(pin, 10);
  const docRef  = await addDoc(collection(db, "drivers"), {
    driver_name,
    phone: phone || "",
    vehicle_number: vehicle_number || "",
    vehicle_make: vehicle_make || "",
    vehicle_model: vehicle_model || "",
    storeId: storeId || "",
    pinHash,
    created_timestamp: Timestamp.now()
  });
  invalidateRefCache("drivers");
  broadcastRefresh({ type: "driver" });
  res.json({ success: true, id: docRef.id });
});

app.get("/drivers", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  const cache = getRefCache("drivers");
  if (Date.now() < cache.expiry) return res.json(cache.data);
  const snapshot = await getDocs(collection(db, "drivers"));
  const data = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
  trackReads("drivers", snapshot.docs.length);
  cache.data = data; cache.expiry = Date.now() + cache.ttl;
  res.json(data);
});

app.put("/driver/:id", authenticate, authorize(["admin"]), async (req, res) => {
  const { pin, ...otherFields } = req.body;
  const refDoc = doc(db, "drivers", req.params.id);
  if (pin) {
    if (!/^\d{6}$/.test(pin)) return res.status(400).json({ error: "PIN must be exactly 6 digits" });
    const pinHash = await bcrypt.hash(pin, 10);
    await updateDoc(refDoc, { ...otherFields, pinHash });
  } else {
    await updateDoc(refDoc, otherFields);
  }
  invalidateRefCache("drivers");
  broadcastRefresh({ type: "driver" });
  res.json({ success: true });
});

app.delete("/driver/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const driverId = req.params.id;
    const snapshot = await getDocs(query(
      collection(db, "deliveries"),
      where("assigned_driver_id", "==", driverId)
    ));
    const hasActive = snapshot.docs.some(d => !["delivered", "failed", "closed"].includes(d.data().status));
    if (hasActive) return res.json({ error: "Driver has active deliveries. Cannot delete." });
    const driverSnap = await getDoc(doc(db, "drivers", driverId));
    const driverName = driverSnap.exists() ? driverSnap.data().driver_name : driverId;
    await deleteDoc(doc(db, "drivers", driverId));
    invalidateRefCache("drivers");
    broadcastRefresh({ type: "driver" });
    logActivity({ action: "delete_driver", entityType: "driver", entityId: driverId, label: driverName, details: "Driver deleted by admin", req });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/driver-list-public", async (req, res) => {
  const snapshot = await getDocs(query(collection(db, "drivers"), limit(200)));
  trackReads("driver-list-public", snapshot.docs.length);
  res.json(snapshot.docs.map(d => ({ id: d.id, driver_name: d.data().driver_name })));
});

/* ════════════════════════════════════════════════
   DRIVER DELIVERIES — server-side PIN lockout
   Tracks failed attempts in Firestore.
   After 7 fails: 15-minute lockout enforced server-side.
════════════════════════════════════════════════ */

app.post("/driverDeliveries", pinLimiter, async (req, res) => {
  const { driver_id, pin } = req.body;
  if (!driver_id || !pin) return res.status(400).json({ error: "Driver ID and PIN required" });

  const driverRef  = doc(db, "drivers", driver_id);
  const snap       = await getDoc(driverRef);
  if (!snap.exists()) return res.status(404).json({ error: "Driver not found" });

  const driverData = snap.data();

  // Server-side lockout check
  const failedAttempts  = driverData.failedPinAttempts || 0;
  const lockedUntil     = driverData.pinLockedUntil || null;

  if (lockedUntil) {
    const lockedUntilDate = new Date(lockedUntil);
    if (new Date() < lockedUntilDate) {
      const minutesLeft = Math.ceil((lockedUntilDate - new Date()) / 60000);
      return res.status(429).json({
        error: `Account locked. Try again in ${minutesLeft} minute${minutesLeft > 1 ? "s" : ""}.`
      });
    } else {
      // Lock expired — reset
      await updateDoc(driverRef, { failedPinAttempts: 0, pinLockedUntil: null });
    }
  }

  if (!driverData.pinHash) {
    return res.status(401).json({ error: "This driver has no PIN set. Ask the admin to set it." });
  }
  const match = await bcrypt.compare(pin, driverData.pinHash);
  if (!match) {
    const newAttempts = failedAttempts + 1;
    const updates     = { failedPinAttempts: newAttempts };

    if (newAttempts >= 7) {
      // Lock for 15 minutes
      updates.pinLockedUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      await updateDoc(driverRef, updates);
      return res.status(429).json({ error: "Too many incorrect attempts. Account locked for 15 minutes." });
    }

    await updateDoc(driverRef, updates);
    return res.status(401).json({ error: `Invalid PIN (${newAttempts}/7)` });
  }

  // Successful login — reset failure counters
  await updateDoc(driverRef, { failedPinAttempts: 0, pinLockedUntil: null });

  // Issue a short-lived session token so background refreshes don't need PIN
  const driverStoreName = await resolveStoreName(driverData.storeId);
  const sessionToken = jwt.sign(
    { role: "driver", driver_id, storeId: driverData.storeId || "", storeName: driverStoreName || "" },
    JWT_SECRET,
    { expiresIn: "12h" }
  );

  const snapshot = await getDocs(query(
    collection(db, "deliveries"),
    where("assigned_driver_id", "==", driver_id)
  ));
  trackReads("driverDeliveries", snapshot.docs.length);

  const porterDriverId = await getPorterDriverId();
  const isPorterDriver = driver_id === porterDriverId;

  res.json({
    deliveries: snapshot.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(d => d.status !== "booked" && (isPorterDriver || !d.is_self_pickup)),
    sessionToken
  });
});

/* ════════════════════════════════════════════════
   DRIVER DELIVERIES REFRESH — uses JWT session token
   Called by auto-refresh / history — does NOT count
   toward PIN lockout. PIN only needed on first login.
════════════════════════════════════════════════ */

app.post("/driverDeliveriesRefresh", authenticate, authorize(["driver"]), async (req, res) => {
  try {
    const { driver_id } = req.body;
    if (!driver_id || driver_id !== req.user.driver_id) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const snapshot = await getDocs(query(
      collection(db, "deliveries"),
      where("assigned_driver_id", "==", driver_id)
    ));
    trackReads("driverDeliveriesRefresh", snapshot.docs.length);
    res.json(snapshot.docs.map(d => ({ id: d.id, ...d.data() })).filter(d => d.status !== "booked"));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   DRIVER DELIVERIES OFFLINE — PIN-based cold-start
   Called by the driver app on offline login or first
   sync when there is no usable JWT. Mirrors the shape
   of /driverDeliveriesRefresh but uses offlineSyncAuth
   (PIN) instead of the JWT middleware. Does NOT count
   toward PIN lockout.
════════════════════════════════════════════════ */

app.post("/driverDeliveriesOffline", offlineSyncAuth, async (req, res) => {
  try {
    const { driver_id } = req.body;
    if (!driver_id) return res.status(400).json({ error: "Driver ID required" });
    if (req.user?.driver_id && req.user.driver_id !== driver_id) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const snapshot = await getDocs(query(
      collection(db, "deliveries"),
      where("assigned_driver_id", "==", driver_id)
    ));
    trackReads("driverDeliveriesOffline", snapshot.docs.length);
    res.json(snapshot.docs.map(d => ({ id: d.id, ...d.data() })).filter(d => d.status !== "booked"));
  } catch (error) {
    console.error("[driverDeliveriesOffline]", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   OFFLINE SYNC AUTH — PIN-based fallback
   Lets the driver app sync queued actions (markLoaded /
   markDelivered / markFailed / markSelfPickup) using the
   stored PIN when the JWT has expired or was never set
   (e.g. after an offline unlock). Mirrors the lockout
   logic of /driverDeliveries above so brute-force guards
   still apply.
════════════════════════════════════════════════ */

async function verifyDriverPin(driverId, pin) {
  if (!driverId || !pin) return { ok: false, status: 400, error: "Driver ID and PIN required" };
  const driverRef = doc(db, "drivers", driverId);
  const snap = await getDoc(driverRef);
  if (!snap.exists()) return { ok: false, status: 404, error: "Driver not found" };

  const driverData = snap.data();
  const failedAttempts = driverData.failedPinAttempts || 0;
  const lockedUntil = driverData.pinLockedUntil || null;

  if (lockedUntil) {
    const lockedUntilDate = new Date(lockedUntil);
    if (new Date() < lockedUntilDate) {
      const minutesLeft = Math.ceil((lockedUntilDate - new Date()) / 60000);
      return {
        ok: false, status: 429,
        error: `Account locked. Try again in ${minutesLeft} minute${minutesLeft > 1 ? "s" : ""}.`
      };
    }
    await updateDoc(driverRef, { failedPinAttempts: 0, pinLockedUntil: null });
  }

  if (!driverData.pinHash) {
    return { ok: false, status: 401, error: "This driver has no PIN set. Ask the admin to set it." };
  }
  const match = await bcrypt.compare(pin, driverData.pinHash);
  if (!match) {
    const newAttempts = failedAttempts + 1;
    const updates = { failedPinAttempts: newAttempts };
    if (newAttempts >= 7) {
      updates.pinLockedUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      await updateDoc(driverRef, updates);
      return { ok: false, status: 429, error: "Too many incorrect attempts. Account locked for 15 minutes." };
    }
    await updateDoc(driverRef, updates);
    return { ok: false, status: 401, error: `Invalid PIN (${newAttempts}/7)` };
  }

  // Success — reset failure counters
  await updateDoc(driverRef, { failedPinAttempts: 0, pinLockedUntil: null });
  return { ok: true, driver: driverData };
}

// Wrap `authenticate` so a valid JWT OR valid offline (PIN) credentials pass.
// The PIN path is only honored for the driver action endpoints and only when
// the client explicitly opts in via `_offline_sync=true`.
function offlineSyncAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (authHeader) {
    try {
      const decoded = jwt.verify(authHeader.split(" ")[1], JWT_SECRET);
      req.user = decoded;
      return next();
    } catch {
      // fall through to PIN fallback below
    }
  }
  if (req.body?._offline_sync !== "true") {
    return res.status(401).json({ error: "No token provided" });
  }
  verifyDriverPin(req.body.driver_id, req.body.pin)
    .then(result => {
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      req.user = { role: "driver", driver_id: req.body.driver_id, offlineSync: true };
      req.offlineSync = true;
      next();
    })
    .catch(err => res.status(500).json({ error: err.message }));
}

// Client-supplied action timestamp (ms epoch), used when an action was recorded
// offline. Clamped: >24h in the future is treated as a bad clock → server now.
function actionTimestamp(body) {
  const t = parseFloat(body?.action_timestamp);
  if (!Number.isFinite(t) || t <= 0) return Timestamp.now();
  const d = new Date(t);
  if (isNaN(d.getTime()) || d.getTime() > Date.now() + 24 * 60 * 60 * 1000) return Timestamp.now();
  return Timestamp.fromMillis(d.getTime());
}

app.post("/driver/verify-pin", pinLimiter, async (req, res) => {
  try {
    const { driver_id, pin } = req.body;
    if (!driver_id || !pin) return res.status(400).json({ error: "Driver ID and PIN required" });
    const snap = await getDoc(doc(db, "drivers", driver_id));
    if (!snap.exists()) return res.status(404).json({ error: "Driver not found" });
    const match = await bcrypt.compare(pin, snap.data().pinHash);
    if (!match) return res.status(401).json({ error: "Invalid PIN" });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   PUSH TOKENS
════════════════════════════════════════════════ */

app.post("/saveAccountantPushToken", authenticate, async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: "Token required" });
    await setDoc(doc(db, "settings", "accountant"), { pushToken: token }, { merge: true });
    console.log("Accountant push token stored");
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/saveDriverPushToken", authenticate, async (req, res) => {
  try {
    const { driver_id, token } = req.body;
    if (!driver_id || !token) return res.status(400).json({ error: "Missing data" });
    await updateDoc(doc(db, "drivers", driver_id), { pushToken: token });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   DRIVER PAYOUT
   GET /driver-payout?driver_id=X&date=YYYY-MM-DD
   Returns all delivered deliveries for that driver
   on that date, with freight totals + distance totals
════════════════════════════════════════════════ */

app.get("/driver-payout", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { driver_id, date } = req.query;
    if (!driver_id || !date) return res.status(400).json({ error: "driver_id and date required" });

    // Build IST day boundaries (India = UTC+5:30)
    const dayStart = new Date(date + "T00:00:00.000+05:30");
    const dayEnd   = new Date(date + "T23:59:59.999+05:30");

    const snapshot = await getDocs(query(
      collection(db, "deliveries"),
      where("assigned_driver_id", "==", driver_id),
      where("status", "==", "delivered")
    ));

    const deliveries = snapshot.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(d => {
        if (!d.delivered_timestamp) return false;
        const ts = new Date(d.delivered_timestamp.seconds * 1000);
        return ts >= dayStart && ts <= dayEnd;
      });

    // Only count freight the DRIVER set at load time — meaning WE bear the cost
    // Freight set by accountant during delivery creation = customer pays = excluded
    const total_our_freight = deliveries.reduce((sum, d) => {
      if (d.freight_set_by === "driver" && d.freight_charged) {
        return sum + parseFloat(d.freight_amount || 0);
      }
      return sum;
    }, 0);

    const total_distance_km = deliveries.reduce((sum, d) => {
      return sum + (d.distance_km || 0);
    }, 0);

    res.json({
      deliveries,
      total_our_freight:  parseFloat(total_our_freight.toFixed(2)),
      total_distance_km:  parseFloat(total_distance_km.toFixed(2)),
      count: deliveries.length
    });
  } catch (error) {
    console.error("/driver-payout error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   MARK FAILED
   POST /markFailed/:id  (multipart/form-data)
   Fields: reason, photo (required for damage only)
════════════════════════════════════════════════ */

app.post("/markFailed/:id", upload.single("photo"), offlineSyncAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const VALID_REASONS = [
      "Customer Not Available",
      "Customer Not Responding",
      "Customer Asked to Reschedule",
      "Customer Cancelled / Not Accepting Product",
      "Product Damaged / Not Working"
    ];
    if (!reason || !VALID_REASONS.includes(reason)) {
      return res.status(400).json({ error: "Invalid or missing failure reason" });
    }
    const deliveryRef = doc(db, "deliveries", id);
    const snap = await getDoc(deliveryRef);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });
    const delivery = snap.data();
    if (delivery.status === "failed" && delivery.failure_reason === reason && req.offlineSync) {
      // Idempotent retry of an offline action that already succeeded.
      return res.json({ success: true, alreadyFailed: true });
    }
    if (delivery.status !== "loaded") {
      return res.status(400).json({ error: "Only loaded deliveries can be marked as failed" });
    }
    const isDamage = reason === "Product Damaged / Not Working";
    if (isDamage && !req.file) {
      return res.status(400).json({ error: "Photo is required for damaged product" });
    }
    let failure_photo_url = null;
    if (req.file) {
      const storageRef = ref(storage, "delivery_failures/" + Date.now() + "_" + id);
      await uploadBytes(storageRef, req.file.buffer, { contentType: req.file.mimetype });
      failure_photo_url = await getDownloadURL(storageRef);
    }
    await updateDoc(deliveryRef, {
      status: "failed",
      failure_reason: reason,
      failed_timestamp: req.offlineSync ? actionTimestamp(req.body) : Timestamp.now(),
      product_returned: false,
      ...(failure_photo_url && { failure_photo_url })
    });
    // Respond immediately, push in background
    invalidateDeliveriesCache();
    res.json({ success: true });

    // Verify the burned-in proof stamp (background — never affects the response).
    verifyAndStoreProofStamp({
      refDoc:      deliveryRef,
      deliveryId:  id,
      buffer:      req.file?.buffer,
      formLat:     req.body?.lat,
      formLng:     req.body?.lng,
      rawFallback: req.body?.proof_stamp_raw,
      stage:       "failed"
    });

    const urgentPrefix = isDamage ? "🔴 URGENT — " : "";
    sendAccountantPush(
      urgentPrefix + "Delivery Failed",
      `${delivery.customer_name || "Customer"}: ${reason}`
    ).catch(e => console.warn("Push error:", e.message));
  } catch (error) {
    console.error("/markFailed error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   MARK RETURNED
   POST /markReturned/:id
════════════════════════════════════════════════ */

app.post("/markReturned/:id", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const deliveryRef = doc(db, "deliveries", req.params.id);
    const snap = await getDoc(deliveryRef);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });
    if (snap.data().status !== "failed") {
      return res.status(400).json({ error: "Only failed deliveries can be marked as returned" });
    }
    await updateDoc(deliveryRef, { product_returned: true, returned_timestamp: Timestamp.now() });
    invalidateDeliveriesCache();
    res.json({ success: true });
  } catch (error) {
    console.error("/markReturned error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   RESCHEDULE DELIVERY — back to pending
   POST /rescheduleDelivery/:id
   Body: estimated_delivery_time, assigned_driver_id?, assigned_driver_name?
   Requires: status === "failed" AND product_returned === true
════════════════════════════════════════════════ */

app.post("/rescheduleDelivery/:id", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const { estimated_delivery_time, assigned_driver_id, assigned_driver_name } = req.body;
    if (!estimated_delivery_time) {
      return res.status(400).json({ error: "New estimated delivery time is required" });
    }
    const newETA = new Date(estimated_delivery_time);
    if (isNaN(newETA.getTime()) || newETA < new Date()) {
      return res.status(400).json({ error: "ETA must be a valid future date/time" });
    }
    const deliveryRef = doc(db, "deliveries", req.params.id);
    const snap = await getDoc(deliveryRef);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });
    const delivery = snap.data();
    if (delivery.status !== "failed") return res.status(400).json({ error: "Only failed deliveries can be rescheduled" });
    if (!delivery.product_returned) return res.status(400).json({ error: "Product must be marked as returned before rescheduling" });

    await updateDoc(deliveryRef, {
      status: statusForETA(estimated_delivery_time),
      estimated_delivery_time,
      previous_failures: (delivery.previous_failures || 0) + 1,
      previous_failure_reason: delivery.failure_reason || null,
      failure_reason: null,
      failed_timestamp: null,
      product_returned: null,
      returned_timestamp: null,
      failure_photo_url: null,
      rescheduled_timestamp: Timestamp.now(),
      ...(assigned_driver_id && { assigned_driver_id }),
      ...(assigned_driver_name && { assigned_driver_name })
    });

    invalidateDeliveriesCache();
    res.json({ success: true });

    // Notify new driver in background
    const driverIdToNotify = assigned_driver_id || delivery.assigned_driver_id;
    if (driverIdToNotify) {
      getDoc(doc(db, "drivers", driverIdToNotify)).then(driverSnap => {
        if (!driverSnap.exists()) return;
        const { pushToken } = driverSnap.data();
        if (pushToken) {
          const note = (delivery.previous_failures || 0) > 0 ? ` (prev. attempt: ${delivery.failure_reason})` : "";
          sendPushToToken(pushToken, "Delivery Rescheduled",
            `${delivery.customer_name || "Customer"}${note}`,
            doc(db, "drivers", driverIdToNotify), "pushToken"
          ).catch(e => console.warn("Push error:", e.message));
        }
      }).catch(() => {});
    }
  } catch (error) {
    console.error("/rescheduleDelivery error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ════════════════════════════════════════════════
   REVERSE DELIVERY — delivered → failed
   POST /reverseDelivery/:id
   Body: { reason }
   Moves a delivered delivery back to failed so the
   normal returned → reschedule flow can handle it.
   Sets reversed_from_delivered: true for audit trail.
════════════════════════════════════════════════ */
app.post("/reverseDelivery/:id", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const { reason } = req.body;
    const VALID_REASONS = [
      "Customer Rejected — Wrong Color",
      "Customer Rejected — Wrong Model / Variant",
      "Customer Changed Mind",
      "Customer Not Satisfied with Product",
      "Delivered to Wrong Address",
      "Other"
    ];
    if (!reason || !VALID_REASONS.includes(reason)) {
      return res.status(400).json({ error: "Valid reason is required" });
    }

    const deliveryRef = doc(db, "deliveries", req.params.id);
    const snap = await getDoc(deliveryRef);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });

    const delivery = snap.data();
    if (delivery.status !== "delivered") {
      return res.status(400).json({ error: "Only delivered deliveries can be reversed" });
    }

    await updateDoc(deliveryRef, {
      status:                   "failed",
      failure_reason:           reason,
      failed_timestamp:         Timestamp.now(),
      product_returned:         false,
      reversed_from_delivered:  true,
      // Preserve original delivery timestamps for audit
      original_delivered_timestamp: delivery.delivered_timestamp || null
    });

    console.log(`[reverseDelivery] ${req.params.id} reversed. Reason: ${reason}`);
    invalidateDeliveriesCache();
    logActivity({ action: "reverse_delivery", entityType: "delivery", entityId: req.params.id, label: delivery.customer_name || delivery.phone || "", details: `Delivered → failed. Reason: ${reason}`, req });
    res.json({ success: true });

    // Notify driver that delivery was reversed
    if (delivery.assigned_driver_id) {
      getDoc(doc(db, "drivers", delivery.assigned_driver_id)).then(driverSnap => {
        if (!driverSnap.exists()) return;
        const { pushToken } = driverSnap.data();
        if (pushToken) {
          sendPushToToken(
            pushToken,
            "↩ Delivery Reversed",
            `${delivery.customer_name || "Customer"} — please collect the product back`,
            doc(db, "drivers", delivery.assigned_driver_id),
            "pushToken"
          ).catch(() => {});
        }
      }).catch(() => {});
    }
  } catch (err) {
    console.error("/reverseDelivery error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   REVERT LOADED → PENDING
   POST /markOnDemand/:id
   Reverts a pending delivery to booked with ETA="On-Demand"
   ════════════════════════════════════════════════ */
app.post("/markOnDemand/:id", authenticate, async (req, res) => {
  try {
    const { id } = req.params;
    const refDoc = doc(db, "deliveries", id);
    const snap = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });
    const delivery = snap.data();
    if (delivery.status !== "pending") {
      return res.status(400).json({ error: "Only pending deliveries can be marked as On-Demand" });
    }
    await updateDoc(refDoc, {
      status: "booked",
      estimated_delivery_time: "On-Demand"
    });
    console.log(`[markOnDemand] ${id} marked as On-Demand`);
    logActivity({ action: "mark_on_demand", entityType: "delivery", entityId: id, label: delivery.customer_name || delivery.phone || "", details: "Pending → Booked (On-Demand). ETA set to On-Demand.", req });
    res.json({ success: true, message: "Delivery marked as On-Demand" });
  } catch (err) {
    console.error("/markOnDemand error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   POST /revertLoaded/:id  (admin/accountant only)
   Clears loaded photo, serial, location; sets status to pending
   ════════════════════════════════════════════════ */
app.post("/revertLoaded/:id", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const { id } = req.params;
    const refDoc = doc(db, "deliveries", id);
    const snap = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });
    const delivery = snap.data();
    if (delivery.status !== "loaded") {
      return res.status(400).json({ error: "Only loaded deliveries can be reverted to pending" });
    }
    if (delivery.photo_loaded_url) {
      try {
        const oldPath = decodeURIComponent(
          delivery.photo_loaded_url.split("/o/")[1].split("?")[0].replace(/%2F/g, "/")
        );
        await adminBucket.file(oldPath).delete().catch(() => {});
      } catch (err) { console.error("Failed to delete loaded photo:", err.message); }
    }
    if (delivery.photo_loaded_outdoor_url) {
      try {
        const oldPath = decodeURIComponent(
          delivery.photo_loaded_outdoor_url.split("/o/")[1].split("?")[0].replace(/%2F/g, "/")
        );
        await adminBucket.file(oldPath).delete().catch(() => {});
      } catch (err) { console.error("Failed to delete loaded outdoor photo:", err.message); }
    }
    await updateDoc(refDoc, {
      status: "pending",
      photo_loaded_url: "",
      photo_loaded_outdoor_url: "",
      loaded_timestamp: null,
      loaded_location: null,
      product_serial_number: ""
    });
    console.log(`[revertLoaded] ${id} reverted to pending`);
    logActivity({ action: "revert_loaded", entityType: "delivery", entityId: id, label: delivery.customer_name || delivery.phone || "", details: "Loaded → pending. Photo, serial, and location cleared.", req });
    res.json({ success: true, message: "Delivery reverted to pending" });
  } catch (err) {
    console.error("/revertLoaded error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   ACTIVITY LOG
   GET /activity-log?limit=100
   Returns recent activity log entries (admin only)
   ════════════════════════════════════════════════ */
app.get("/activity-log", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const maxResults = Math.min(parseInt(req.query.limit) || 100, 500);
    const constraints = [];
    if (req.query.since) {
      constraints.push(where("timestamp", ">=", new Date(req.query.since)));
    }
    const q = query(
      collection(db, "activity_log"),
      ...constraints,
      orderBy("timestamp", "desc"),
      limit(maxResults)
    );
    const snap = await getDocs(q);
    trackReads("activity-log", snap.docs.length);
    const entries = snap.docs.map(d => ({ id: d.id, ...d.data(), timestamp: d.data().timestamp?.toDate?.()?.toISOString() || null }));
    res.json(entries);
  } catch (err) {
    console.error("/activity-log error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   MARK FREIGHT PAID
   POST /markFreightPaid/:id  (admin only)
   Sets freight_paid: true + timestamp on delivery
════════════════════════════════════════════════ */
app.post("/markFreightPaid/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const deliveryRef = doc(db, "deliveries", req.params.id);
    const snap = await getDoc(deliveryRef);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });
    if (snap.data().freight_paid) return res.status(400).json({ error: "Already marked as paid" });

    const delivery = snap.data();
    const paidTimestamp = Timestamp.now();

    // Mark this delivery paid
    await updateDoc(deliveryRef, { freight_paid: true, freight_paid_timestamp: paidTimestamp });

    // If part of a batch — mark all siblings paid together in one go
    if (delivery.batch_id) {
      const batchSnap = await getDocs(query(
        collection(db, "deliveries"),
        where("batch_id", "==", delivery.batch_id)
      ));
      const siblings = batchSnap.docs.filter(d => d.id !== snap.id);
      await Promise.all(siblings.map(d =>
        updateDoc(doc(db, "deliveries", d.id), { freight_paid: true, freight_paid_timestamp: paidTimestamp })
      ));
      console.log(`[markFreightPaid] Batch ${delivery.batch_id} — marked ${siblings.length + 1} deliveries paid`);
    }

    invalidateDeliveriesCache();
    res.json({ success: true });
  } catch (err) {
    console.error("/markFreightPaid error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   DRIVER OUTSTANDING BALANCE
   GET /driver-outstanding?driver_id=X&from=YYYY-MM-DD&to=YYYY-MM-DD
   Returns all unpaid delivered deliveries in range,
   grouped by date, with per-day and grand totals
════════════════════════════════════════════════ */
app.get("/driver-outstanding", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { driver_id, from, to } = req.query;
    if (!driver_id) return res.status(400).json({ error: "driver_id required" });

    const fromDate = from || todayIST();
    const toDate   = to   || todayIST();

    const dayStart = new Date(fromDate + "T00:00:00.000+05:30");
    const dayEnd   = new Date(toDate   + "T23:59:59.999+05:30");

    const snap = await getDocs(query(
      collection(db, "deliveries"),
      where("assigned_driver_id", "==", driver_id),
      where("status", "==", "delivered")
    ));

    const allDelivered = snap.docs.map(d => ({ id: d.id, ...d.data() }));

    // ── Batch deduplication ───────────────────────────────────────────────
    // For batched deliveries, only the primary item (batch_freight_primary: true
    // OR the one with freight_charged: true) counts for payout.
    // Siblings are grouped under it in the UI — one row, one amount, one Mark Paid.
    const seenBatchIds = new Set();

    const unpaid = allDelivered.filter(d => {
      if (d.freight_paid) return false;
      if (!d.delivered_timestamp) return false;
      const ts = new Date(d.delivered_timestamp.seconds * 1000);
      if (ts < dayStart || ts > dayEnd) return false;

      // Batch secondary — skip (already counted under primary)
      if (d.batch_freight_secondary) return false;

      // Must be driver-set freight with an amount
      if (d.freight_set_by !== "driver" || !d.freight_charged) return false;

      // Batch primary — only count once
      if (d.batch_id) {
        if (seenBatchIds.has(d.batch_id)) return false;
        seenBatchIds.add(d.batch_id);
      }

      return true;
    }).map(d => {
      // Annotate batch primaries with sibling customer names for display
      if (d.batch_id) {
        const siblings = allDelivered.filter(x => x.batch_id === d.batch_id && x.id !== d.id);
        return { ...d, _batch_siblings: siblings, _batch_size: siblings.length + 1 };
      }
      return d;
    });
    // ─────────────────────────────────────────────────────────────────────

    // Group by date
    const byDate = {};
    unpaid.forEach(d => {
      const dateKey = new Date(d.delivered_timestamp.seconds * 1000)
        .toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" })
        .split("/").reverse().join("-"); // YYYY-MM-DD
      if (!byDate[dateKey]) byDate[dateKey] = { deliveries: [], total: 0 };
      byDate[dateKey].deliveries.push(d);
      byDate[dateKey].total += parseFloat(d.freight_amount || 0);
    });

    const grandTotal = unpaid.reduce((s, d) => s + parseFloat(d.freight_amount || 0), 0);

    res.json({
      byDate,
      grandTotal: parseFloat(grandTotal.toFixed(2)),
      count: unpaid.length,
      from: fromDate,
      to: toDate
    });
  } catch (err) {
    console.error("/driver-outstanding error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   TALLY PRODUCTS
   GET /tally/products — reads from Firestore
════════════════════════════════════════════════ */
app.get("/tally/products", async (req, res) => {
  try {
    const snap = await getDoc(doc(db, "tally_products", "index"));
    if (!snap.exists()) return res.json({ names: [], count: 0 });
    const data = snap.data();
    res.json({ names: data.names || [], count: data.count || 0 });
  } catch (err) {
    console.error("/tally/products error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   TALLY CONNECTIVITY TEST
   GET /tally/test
   — Static JSON only. No Firestore, no side effects.
     Used to verify TallyPrime can reach DMS via HTTP GET
     and parse a JSON response.
════════════════════════════════════════════════ */
app.get("/tally/test", async (req, res) => {
  try {
    const TALLY_PUSH_KEY = process.env.TALLY_PUSH_KEY;
    if (TALLY_PUSH_KEY) {
      const provided = req.headers["x-tally-key"];
      if (provided !== TALLY_PUSH_KEY) {
        return res.status(401).json({ error: "Invalid API key" });
      }
    }

    res.json({
      success: true,
      message: "Hello from DMS",
      version: 1
    });
  } catch (err) {
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

/* ════════════════════════════════════════════════
   TALLY SERIAL LOOKUP (read-only)
   GET /tally/serials/:invoiceNumber
   — Returns product + serial + status for every delivery doc
     matching the given invoice_number.
   — No writes, no side effects.
════════════════════════════════════════════════ */
app.get("/tally/serials/:invoiceNumber", async (req, res) => {
  try {
    const TALLY_PUSH_KEY = process.env.TALLY_PUSH_KEY;
    if (TALLY_PUSH_KEY) {
      const provided = req.headers["x-tally-key"];
      if (provided !== TALLY_PUSH_KEY) {
        return res.status(401).json({ error: "Invalid API key" });
      }
    }

    const invoice = decodeURIComponent(req.params.invoiceNumber);
    const snap = await getDocs(query(
      collection(db, "deliveries"),
      where("invoice_number", "==", invoice)
    ));

    if (snap.empty) {
      return res.status(404).json({
        success: false,
        message: "No serial numbers found",
        invoice: invoice
      });
    }

    const items = snap.docs
      .map(d => {
        const data = d.data();
        return {
          product: data.product_name || "",
          serial:  data.product_serial_number || "",
          status:  data.status || ""
        };
      })
      .filter(item => item.serial && item.serial.trim() !== "");

    if (items.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No serial numbers found",
        invoice: invoice
      });
    }

    res.json({
      success: true,
      invoice: invoice,
      count: items.length,
      items: items
    });
  } catch (err) {
    console.error("/tally/serials error:", err.message);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

/* ════════════════════════════════════════════════
   TALLY SERIAL LOOKUP — QUERY-STRING VARIANT
   GET /tally/serials?invoice=2026-27/1633
   — Same logic as the route above, but takes the
     invoice number as a query parameter instead of
     a path segment. This avoids needing to encode
     '/' as '%2F', since TallyPrime's TDL has no
     reliable way to do that string substitution.
════════════════════════════════════════════════ */
app.get("/tally/serials", async (req, res) => {
  try {
    const TALLY_PUSH_KEY = process.env.TALLY_PUSH_KEY;
    if (TALLY_PUSH_KEY) {
      const provided = req.headers["x-tally-key"];
      if (provided !== TALLY_PUSH_KEY) {
        return res.status(401).json({ error: "Invalid API key" });
      }
    }

    const invoice = req.query.invoice;
    if (!invoice) {
      return res.status(400).json({
        success: false,
        message: "Missing 'invoice' query parameter"
      });
    }

    const snap = await getDocs(query(
      collection(db, "deliveries"),
      where("invoice_number", "==", invoice)
    ));

    if (snap.empty) {
      return res.status(404).json({
        success: false,
        message: "No serial numbers found",
        invoice: invoice
      });
    }

    const items = snap.docs
      .map(d => {
        const data = d.data();
        return {
          product: data.product_name || "",
          serial:  data.product_serial_number || "",
          status:  data.status || ""
        };
      })
      .filter(item => item.serial && item.serial.trim() !== "");

    if (items.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No serial numbers found",
        invoice: invoice
      });
    }

    res.json({
      success: true,
      invoice: invoice,
      count: items.length,
      items: items
    });
  } catch (err) {
    console.error("/tally/serials (query) error:", err.message);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
});

/* ════════════════════════════════════════════════
   TODAY'S SALES (for TDL "Today's Sale" button)
   GET /api/sales/today
   — Auth: x-tally-key header
   — Returns leads with status="sale" created today
   — Fields: id, customer_name, phone, address, products[], created_by_name, created_at
════════════════════════════════════════════════ */
app.get("/api/sales/today", async (req, res) => {
  try {
    const TALLY_PUSH_KEY = process.env.TALLY_PUSH_KEY;
    if (TALLY_PUSH_KEY) {
      const provided = req.headers["x-tally-key"];
      if (provided !== TALLY_PUSH_KEY) {
        return res.status(401).json({ error: "Invalid API key" });
      }
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    const snap = await getDocs(query(
      collection(db, "leads"),
      where("status", "==", "sale"),
      where("created_at", ">=", Timestamp.fromDate(todayStart)),
      where("created_at", "<=", Timestamp.fromDate(todayEnd))
    ));

    const sales = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => {
        const da = a.created_at?.seconds || 0;
        const db = b.created_at?.seconds || 0;
        return db - da;
      })
      .map(l => ({
        id: l.id,
        customer_name: l.customer_name || "",
        phone: l.phone || "",
        alternate_phone: l.alternate_phone || "",
        address: l.address || "",
        products: (l.products || []).map(p => ({
          product_name: p.product_name || "",
          quoted_price: parseFloat(p.quoted_price) || 0
        })),
        product_summary: (l.products || []).slice(0, 2).map(p => p.product_name || "").filter(Boolean).join(", ") + ((l.products || []).length > 2 ? "..." : ""),
        amount_summary: (l.products || []).reduce((s, p) => s + (parseFloat(p.quoted_price) || 0), 0),
        created_by_name: l.created_by_name || "",
        created_at: l.created_at?.seconds || 0
      }));

    trackReads("sales-today", snap.docs.length);
    res.json({ success: true, count: sales.length, sales });

  } catch (err) {
    console.error("/api/sales/today error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/sales/today-ui", async (req, res) => {
  try {
    const storeIdFilter = req.query.store;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    const queryConstraints = [
      where("status", "==", "sale"),
      where("created_at", ">=", Timestamp.fromDate(todayStart)),
      where("created_at", "<=", Timestamp.fromDate(todayEnd))
    ];
    if (storeIdFilter) queryConstraints.push(where("storeId", "==", storeIdFilter));
    const snap = await getDocs(query(collection(db, "leads"), ...queryConstraints));
    trackReads("sales-today-ui", snap.docs.length);

    const sales = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => {
        const da = a.created_at?.seconds || 0;
        const db = b.created_at?.seconds || 0;
        return db - da;
      });

    let rows = "";
    for (const l of sales) {
      const cn = l.customer_name || "Unknown";
      const ph = l.phone || "";
      const items = (l.products || []).map(p => `${xmlEsc(p.product_name || "")} - ₹${parseFloat(p.quoted_price || 0).toFixed(0)}`).join("<br>");
      const total = (l.products || []).reduce((s, p) => s + (parseFloat(p.quoted_price) || 0), 0);
      const by = l.created_by_name || "";
      rows += `<tr onclick="createVoucher('${xmlEscAttr(cn)}')" style="cursor:pointer">
        <td>${xmlEsc(cn)}</td>
        <td>${ph}</td>
        <td>${items}</td>
        <td style="text-align:right">₹${total.toFixed(0)}</td>
        <td>${xmlEsc(by)}</td>
      </tr>`;
    }

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Today's Sales</title>
<style>
  * { box-sizing:border-box; margin:0; padding:0 }
  body { font-family:-apple-system,sans-serif; background:#f5f5f5; padding:20px }
  h1 { margin-bottom:16px; font-size:22px; color:#333 }
  table { width:100%; border-collapse:collapse; background:#fff; border-radius:8px; overflow:hidden; box-shadow:0 1px 4px rgba(0,0,0,.12) }
  th { background:#1565c0; color:#fff; padding:12px 14px; text-align:left; font-size:14px }
  td { padding:12px 14px; border-bottom:1px solid #e0e0e0; font-size:14px }
  tr:hover td { background:#e3f2fd }
  .no-sales { text-align:center; padding:40px; color:#999; font-size:16px }
  .note { margin-top:12px; color:#666; font-size:13px }
</style>
</head>
<body>
  <h1>Today's Sales (${sales.length})</h1>
  ${sales.length === 0 ? '<div class="no-sales">No sales found for today</div>' : `<table>
    <thead><tr>
      <th>Customer</th><th>Phone</th><th>Items</th><th style="text-align:right">Total</th><th>Staff</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`}
  <div class="note">Click a row to create a Sales Voucher in TallyPrime. Close this window after creating.</div>
  <script>
    function createVoucher(name) {
      if (!confirm('Create Sales Voucher for "' + name + '" in Tally?')) return;
      fetch('http://127.0.0.1:5005/api/create-sales-voucher?customerName=' + encodeURIComponent(name))
        .then(function(r) { return r.json() })
        .then(function(d) { alert(d.success ? '✅ ' + d.message : '❌ ' + d.error); location.reload() })
        .catch(function(e) { alert('❌ Error: ' + e.message) });
    }
  </script>
</body>
</html>`;
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(html);

  } catch (err) {
    console.error("/api/sales/today-ui error:", err.message);
    res.status(500).send("Error: " + err.message);
  }

  function xmlEsc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function xmlEscAttr(s) {
    return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
});

/* ════════════════════════════════════════════════
   TALLY STOCK SYNC
   POST /tally/products/sync
   Body: { names: ["WM SAMSUNG...", "REF HAIER...", ...] }
   — Only ADDS names not already present
   — Never removes existing names (old deliveries reference them)
   — Returns { added, total, duplicates }
════════════════════════════════════════════════ */
app.post("/tally/products/sync", authenticate, authorize(["accountant","admin"]), async (req, res) => {
  try {
    const incoming = req.body?.names;
    if (!Array.isArray(incoming) || incoming.length === 0) {
      return res.status(400).json({ error: "names array required" });
    }

    // Fetch current list
    const ref  = doc(db, "tally_products", "index");
    const snap = await getDoc(ref);
    const existing     = snap.exists() ? (snap.data().names || []) : [];
    const existingSet  = new Set(existing.map(n => n.trim()));

    // Find genuinely new names
    const toAdd = incoming
      .map(n => n.trim())
      .filter(n => n && !existingSet.has(n));

    if (toAdd.length === 0) {
      return res.json({ added: 0, total: existing.length, duplicates: incoming.length });
    }

    // Merge and sort alphabetically (mirrors clean_tally.py)
    const merged = [...existing, ...toAdd].sort((a, b) =>
      a.toUpperCase().localeCompare(b.toUpperCase())
    );

    await setDoc(ref, { names: merged, count: merged.length }, { merge: true });

    console.log(`[tally/products/sync] +${toAdd.length} new names → total: ${merged.length}`);
    res.json({ added: toAdd.length, total: merged.length, duplicates: incoming.length - toAdd.length });

  } catch (err) {
    console.error("/tally/products/sync error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   PARSE INVOICE — core extraction function
   Called by POST /parse-invoice for PDF files.
   Returns: { name, customer_name, phone, alt_phone,
              address, invoice_number, products[] }
════════════════════════════════════════════════ */
function parseInvoiceText(text) {
  const parsedResult = {
    name:           "",
    phone:          "",
    alt_phone:      "",
    address:        "",
    invoice_number: "",
    products:       []
  };

  // ── Invoice Number — try common Tally formats ──
  const invMatch =
    text.match(/Invoice\s*No\.?\s*[:\-]?\s*([A-Z0-9\/\-]+)/i) ||
    text.match(/(\d{4}-\d{2}\/\d+)/);
  if (invMatch) parsedResult.invoice_number = invMatch[1].trim();

  // ── Split into trimmed non-empty lines ──
  const allLines = text.split("\n").map(l => l.trim()).filter(Boolean);

  // ── Buyer block — extract name + address ──
  const ADDR_NOISE = /^(State Name|Despatch|Despatched|Terms|Buyer|GST|E-Mail|GSTIN|Invoice|Delivery|Mode|Supplier|Other|Dated|Buyer['']s Order|Contact\s*:)/i;
  const buyerIdx = allLines.findIndex(l => /^Buyer$/i.test(l));
  if (buyerIdx !== -1) {
    parsedResult.name = allLines[buyerIdx + 1] || "";
    const nameLine = buyerIdx + 1;
    const contactLine = allLines.findIndex(
      (l, i) => i > nameLine && (/^Contact\s*:/i.test(l) || /\b[6-9]\d{9}\b/.test(l))
    );
    const endLine = contactLine !== -1 ? contactLine : allLines.length;
    parsedResult.address = allLines
      .slice(nameLine + 1, endLine)
      .filter(l => l && !ADDR_NOISE.test(l))
      .map(l => l.replace(/^,|,$/g, "").trim())
      .filter(Boolean)
      .join(", ");
  } else {
    // Fallback: try "Buyer" as keyword anywhere in a block
    const buyerBlock = text.match(/Buyer([\s\S]*?)(?:Invoice|GSTIN|Supplier)/i);
    if (buyerBlock) {
      const blockLines = buyerBlock[1]
        .split("\n")
        .map(l => l.trim())
        .filter(Boolean);
      parsedResult.name = blockLines[0] || "";
      parsedResult.address = blockLines
        .slice(1)
        .filter(l => !ADDR_NOISE.test(l))
        .join(", ");
    }
  }

  // ── Phone numbers — Indian 10-digit starting 6-9 ──
  const phoneMatches = text.match(/\b[6-9]\d{9}\b/g) || [];
  parsedResult.phone     = phoneMatches[0] || "";
  parsedResult.alt_phone = phoneMatches[1] || "";

  // ── Products + Serial Numbers (MULTIPLE) ──
  //
  // Strategy: scan all non-empty lines for rows that start with a row number
  // followed by a known product category prefix (AC, REF, LED, WM, etc.).
  // Tally PDFs break table columns across separate lines, so we collect the
  // product name purely from those category-prefixed lines — no HSN matching
  // needed.  Serial numbers (10+ consecutive digits) are grabbed from the
  // next few lines after each product is found.
  //
  // Known category prefixes (first word of every product in tally_products):
  const PRODUCT_CATEGORIES = new Set([
    "AC","ACCESORIES","ADAPTER","AIR","ANTI","AQUA","ATTAMAKER","BATTERY",
    "BLENDER","BLUETOOTH","BOX-FAN","BUDS","C-FAN","CAB","CABINET","CAMERA",
    "CARRY","CCTV","CHIMNEY","CLOTH","CONNECTOR","COOKER","COOKTOP","COOKWARE",
    "COOLER","CORSAIR","COVER","CPU","CTV","DC","DELL","DESKTOP","DESTOP",
    "DISH","DISHWASHER","DRYER","DVD","DVDLG","DVR","E-GEYSER","E-GIJAR",
    "EARPHONE","EARPOD","ELECTRIC","EUREKHA","EXIDE","EXTENSION","FAN","FOOD",
    "G-GEYSER","G-GIJAR","GEYSER","GIFT","GRAPHIC","GREAVY","H-MIXER","HAIR",
    "HAND","HARD","HDD","HDMI","HEADPHONE","HEADSET","HM","HT","HTS",
    "I-ROD","IBALL","INTEL","INTEX","INVERTOR","JAIPAN","JUICER","KADHAI",
    "KENSTAR","KETTLE","KEYBOARD","LAPTOP","LCD","LED","LOCAL","MB","MIXER",
    "MOBILE","MODEM","MONITOR","MOP","MOTHERBOARD","MOUSE","NET","NUTRI",
    "NVR","OIL","OTG","P-FAN","PENDRIVE","POWER","POWERBANK","PRINTER",
    "PROCESSOR","PROJECTOR","R-HEATER","RADIO","RAM","REF","REMOTE",
    "RICECOOKER","ROTI","ROUTER","SANDWICH","SCREEN","SCREAN","SMART",
    "SMARTWATCH","SMPS","SOLAR","SPEAKER","SPEAKERS","SSD","STABILIZER",
    "STABLIZER","T-FAN","TAB","TABLET","TATA","TELEVISION","TOASTER","TOSTER",
    "TOWER","TRIMMER","TROLLY","UPS","USB","V-FAN","VACCUN","VACUM","VC",
    "VISI","W-AC","W-COOLER","W-FAN","W-COOLER","WATER","WEBCAM","WIFI",
    "WM","WP","MICROTAK","MISC","MOSQUETO","SOLAR","LAMP","SM","IP",
    "DUMMY","GIFT","IBALL","KOHINOOR","NEERAV","UTTAM","UNOVA","IVORA",
    "JAIPAN","GREAVY","MINIMAGIC","COOKTOP","COOKWARE","DRYER","DISHWASHER",
    "CHIMNEY","ROTI","JUICER","KADHAI","ATTAMAKER","NUTRI","BLENDER",
    "KETTLE","SANDWICH","TOASTER","TOSTER","RICECOOKER","HAIR","TRIMMER",
    "ELECTRIC","HAND","MOP","CLOTH","CARRY","PURSE","JALI","TROLLY","COVER",
    "ANTI","KNOCKOUT","SOLAR","BATTERY","EXIDE","INVERTOR","UPS","SMPS",
    "POWER","POWERBANK","EXTENSION","CAB","CONNECTOR","USB","HDMI","OTG",
    "PORT","PENDRIVE","HDD","SSD","RAM","MB","MOTHERBOARD","CPU","PROCESSOR",
    "GRAPHIC","SMPS","DESKTOP","DESTOP","TOWER","MONITOR","KEYBOARD","MOUSE",
    "LAPTOP","TAB","TABLET","MOBILE","CAMERA","CCTV","NVR","DVR","WEBCAM",
    "SPEAKER","SPEAKERS","HEADPHONE","HEADSET","EARPHONE","EARPOD","BUDS",
    "BLUETOOTH","SMARTWATCH","RADIO","PROJECTOR","PRINTER","SCANNER","MODEM",
    "ROUTER","WIFI","NET","ADAPTER","IBALL"
  ]);

  // ── DEBUG: log every line of raw PDF text so we can see what pdf-parse produces ──
  console.log("[parseInvoiceText] RAW LINES DUMP:");
  allLines.forEach((l, idx) => console.log(`  [${idx}] ${JSON.stringify(l)}`));

  const extractedProducts = [];

  // HOW TALLY PDF TEXT ACTUALLY LOOKS after pdf-parse:
  //   "1"                                              ← row number alone on its own line
  //   "REF MIDEA DC 190D2HPBS11,694.92NOS11,694.921 NOS84151010"
  //    ↑ product name + ALL table columns jammed together with no spaces
  //
  // Strategy:
  //   1. Find a line that is a bare row number ("1", "2" … "99")
  //   2. The very next line is the raw product+data string
  //   3. Validate first word is a known product category
  //   4. Strip everything from the first price pattern (n,nnn.nn) or 6+ digit HSN onward
  for (let i = 0; i < allLines.length; i++) {
    // STEP 1: lone row number on its own line
    if (!/^\d{1,2}$/.test(allLines[i].trim())) continue;
    const rowNum = parseInt(allLines[i].trim(), 10);
    if (rowNum < 1 || rowNum > 99) continue;

    // STEP 2: next non-empty line is the product line
    if (i + 1 >= allLines.length) continue;
    const productLine = allLines[i + 1].trim();

    // STEP 3: first word must be a known category
    const firstWord = productLine.split(/\s+/)[0].toUpperCase();
    if (!PRODUCT_CATEGORIES.has(firstWord)) continue;

    // STEP 4: extract name by cutting at the first price (e.g. 11,694.92)
    //         or at the first 6+ digit HSN block — whichever comes first
    let pName = productLine
      .replace(/\d{1,3}(?:,\d{3})+\.\d+.*/, "")  // cut at price like 11,694.92
      .replace(/\s*\d{6,}.*/, "")                  // cut at HSN / 6+ digits
      .replace(/\s+\d+\s*NOS\b.*/i, "")            // cut at "1 NOS …"
      .trim();

    if (pName.length <= 3) continue;

    // STEP 5: serial number — lone 10+ digit line within next 8 lines
    let serial = "";
    for (let j = i + 2; j < Math.min(i + 10, allLines.length); j++) {
      if (/^\d{1,2}$/.test(allLines[j].trim())) break; // next row number = next product
      if (/^\d{10,}$/.test(allLines[j].trim())) { serial = allLines[j].trim(); break; }
    }

    console.log(`[parseInvoiceText] product #${rowNum}: "${pName}"`);
    extractedProducts.push({ product_name: pName, serial_number: serial });
  }

  parsedResult.products = extractedProducts.length > 0
    ? extractedProducts
    : [{ product_name: "UNKNOWN PRODUCT", serial_number: "" }];

  return parsedResult;
}

/* ════════════════════════════════════════════════
   PARSE INVOICE PDF
   POST /parse-invoice
   Accepts a Tally GST invoice PDF or XML, extracts:
   name, customer_name (alias), phone, alt_phone,
   address, invoice_number,
   products[{ product_name, serial_number }]
════════════════════════════════════════════════ */
app.post("/parse-invoice", authenticate, authorize(["accountant", "admin"]), upload.single("invoice"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const mime = req.file.mimetype || "";
    const fname = (req.file.originalname || "").toLowerCase();

    // ── PDF ──
    if (mime.includes("pdf") || fname.endsWith(".pdf")) {
      const pdfData = await pdfParse(req.file.buffer);
      const parsedResult = parseInvoiceText(pdfData.text);

      // Expose both `name` (new standard) and `customer_name` (legacy compat)
      parsedResult.customer_name = parsedResult.name;

      console.log(`[parse-invoice] PDF extracted: inv="${parsedResult.invoice_number}", products=${parsedResult.products.length}`);
      return res.json({ source: "pdf", ...parsedResult });
    }

    // ── XML — basic buyer/product extraction ──
    if (mime.includes("xml") || fname.endsWith(".xml")) {
      const xmlText = req.file.buffer.toString("utf-8");
      const xmlTag  = (name, t) => {
        const m = t.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`, "i"));
        return m ? m[1].trim() : "";
      };
      const xmlTagAll = (name, t) => {
        const re = new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`, "gi");
        const results = []; let m;
        while ((m = re.exec(t)) !== null) results.push(m[1].trim());
        return results;
      };

      const xmlName    = xmlTag("PARTYLEDGERNAME", xmlText) || "";
      const xmlInvNo   = xmlTag("VOUCHERNUMBER", xmlText)   || "";
      const xmlProdBlocks = xmlTagAll("ALLINVENTORYENTRIES\\.LIST", xmlText)
        .concat(xmlTagAll("ALLINVENTORYENTRIES.LIST", xmlText));
      const xmlProducts = [...new Set(xmlProdBlocks)].map(block => ({
        product_name:  xmlTag("STOCKITEMNAME", block) || "UNKNOWN PRODUCT",
        serial_number: ""
      })).filter(p => p.product_name);

      const xmlResult = {
        source:         "xml",
        name:           xmlName,
        customer_name:  xmlName,
        phone:          "",
        alt_phone:      "",
        address:        "",
        invoice_number: xmlInvNo,
        products:       xmlProducts.length > 0 ? xmlProducts : [{ product_name: "UNKNOWN PRODUCT", serial_number: "" }]
      };

      console.log(`[parse-invoice] XML extracted: name="${xmlName}", inv="${xmlInvNo}", products=${xmlResult.products.length}`);
      return res.json(xmlResult);
    }

    res.status(400).json({ error: "Unsupported file type. Please upload a PDF or XML." });

  } catch (err) {
    console.error("/parse-invoice error:", err.message);
    res.status(500).json({ error: "Failed to parse invoice: " + err.message });
  }
});

/* ════════════════════════════════════════════════
   FIREBASE STORAGE MANAGEMENT
   GET  /storage/stats         — total size + per-folder breakdown
   GET  /storage/download-zip  — download photos in date range as ZIP
   POST /storage/cleanup       — delete photos in date range (triple confirmed client side)
════════════════════════════════════════════════ */

const adminBucket    = admin.storage().bucket(process.env.FIREBASE_STORAGE_BUCKET || "hariom-delivery.firebasestorage.app");
const PHOTO_FOLDERS  = ["delivery_proofs_loaded", "delivery_proofs_delivered", "delivery_failures"];

// Files are named <timestamp>_<suffix> — parse upload date from filename
function fileDate(name) {
  const base = name.split("/").pop();
  const ts   = parseInt(base.split("_")[0]);
  return isNaN(ts) ? null : new Date(ts);
}

async function listPhotos(fromDate, toDate) {
  const files = [];
  for (const folder of PHOTO_FOLDERS) {
    try {
      const [list] = await adminBucket.getFiles({ prefix: folder + "/" });
      for (const f of list) {
        const d = fileDate(f.name);
        if (fromDate && d && d < fromDate) continue;
        if (toDate   && d && d > toDate)   continue;
        files.push({ file: f, folder, sizeBytes: parseInt(f.metadata.size || 0), date: d });
      }
    } catch (e) { console.warn(`[storage] list ${folder}:`, e.message); }
  }
  return files;
}

function fmtBytes(b) {
  return b >= 1073741824 ? (b / 1073741824).toFixed(2) + " GB" : (b / 1048576).toFixed(2) + " MB";
}

// GET /storage/stats
app.get("/storage/stats", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const all = await listPhotos();
    let totalBytes = 0;
    const byFolder = Object.fromEntries(PHOTO_FOLDERS.map(f => [f, { count: 0, bytes: 0 }]));
    for (const f of all) {
      totalBytes += f.sizeBytes;
      if (byFolder[f.folder]) { byFolder[f.folder].count++; byFolder[f.folder].bytes += f.sizeBytes; }
    }
    res.json({
      totalFiles: all.length,
      totalBytes,
      totalFormatted: fmtBytes(totalBytes),
      byFolder: Object.fromEntries(Object.entries(byFolder).map(([k, v]) => [k, { ...v, formatted: fmtBytes(v.bytes) }]))
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Returns count + size of photos in a date range — used by admin download confirmation dialog
app.get("/storage/range-stats", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const fromDate = req.query.from ? new Date(req.query.from + "T00:00:00.000+05:30") : null;
    const toDate   = req.query.to   ? new Date(req.query.to   + "T23:59:59.999+05:30") : null;
    const files    = await listPhotos(fromDate, toDate);
    const totalBytes = files.reduce((s, f) => s + f.sizeBytes, 0);
    res.json({
      count:          files.length,
      totalBytes,
      totalFormatted: fmtBytes(totalBytes)
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /storage/download-zip?from=YYYY-MM-DD&to=YYYY-MM-DD
app.get("/storage/download-zip", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const fromDate = req.query.from ? new Date(req.query.from + "T00:00:00.000+05:30") : null;
    const toDate   = req.query.to   ? new Date(req.query.to   + "T23:59:59.999+05:30") : null;
    const files    = await listPhotos(fromDate, toDate);
    if (!files.length) return res.status(404).json({ error: "No photos found in that date range" });

    const { default: JSZip } = await import("jszip");
    const zip = new JSZip();
    const CHUNK = 20;
    for (let i = 0; i < files.length; i += CHUNK) {
      await Promise.all(files.slice(i, i + CHUNK).map(async ({ file }) => {
        try {
          const [buf] = await file.download();
          zip.file(file.name.replace(/\//g, "_"), buf);
        } catch (e) { console.warn(`[zip] skip ${file.name}`); }
      }));
    }
    const buf   = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
    const label = req.query.from && req.query.to ? `${req.query.from}_to_${req.query.to}` : "all";
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="hariom_photos_${label}.zip"`);
    res.send(buf);
  } catch (e) { console.error("/storage/download-zip:", e.message); res.status(500).json({ error: e.message }); }
});

// POST /storage/cleanup  { from, to, confirm_phrase }
app.post("/storage/cleanup", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { from, to, confirm_phrase } = req.body;
    if (confirm_phrase !== "DELETE ALL PHOTOS") return res.status(400).json({ error: "Invalid confirmation" });
    const fromDate = from ? new Date(from + "T00:00:00.000+05:30") : null;
    const toDate   = to   ? new Date(to   + "T23:59:59.999+05:30") : null;
    const files    = await listPhotos(fromDate, toDate);
    if (!files.length) return res.json({ deleted: 0, failed: 0, message: "No photos found in that range" });
    let deleted = 0, failed = 0;
    const CHUNK = 20;
    for (let i = 0; i < files.length; i += CHUNK) {
      await Promise.all(files.slice(i, i + CHUNK).map(async ({ file }) => {
        try { await file.delete(); deleted++; }
        catch (e) { console.warn(`[cleanup] ${file.name}:`, e.message); failed++; }
      }));
    }
    console.log(`[storage/cleanup] deleted=${deleted} failed=${failed}`);
    res.json({ deleted, failed, message: `Deleted ${deleted} photo(s)` });
  } catch (e) { console.error("/storage/cleanup:", e.message); res.status(500).json({ error: e.message }); }
});




/* ════════════════════════════════════════════════
   WARRANTY HELPER
   Auto-calculates warranty expiry from
   delivered_timestamp based on product category
════════════════════════════════════════════════ */
function warrantyYears(productName) {
  const n = (productName || "").toUpperCase();
  if (/\bWM\b|WASHING/.test(n))             return 2;
  if (/\bAC\b|AIR.?COND/.test(n))           return 1;
  if (/\bREF\b|FRIDGE|REFRIGER/.test(n))    return 1;
  if (/\bLED\b|\bTV\b|TELEVISION/.test(n))  return 1;
  return 1;
}

function warrantyExpiry(productName, deliveredTimestamp) {
  if (!deliveredTimestamp) return null;
  const deliveredMs = deliveredTimestamp.seconds * 1000;
  const years       = warrantyYears(productName);
  const expiry      = new Date(deliveredMs);
  expiry.setFullYear(expiry.getFullYear() + years);
  return Timestamp.fromDate(expiry);
}

/* ════════════════════════════════════════════════
   AUTO SERVICE TICKET HELPER
   Called from markDelivered background task.
   Creates an installation ticket for products
   that require brand installation.
════════════════════════════════════════════════ */
function needsAutoInstallation(productName) {
  const n = (productName || "").toUpperCase();
  if (/\bWM\b|WASHING/.test(n))             return true;
  if (/\bAC\b|AIR.?COND/.test(n))           return true;
  if (/\bREF\b|FRIDGE|REFRIGER/.test(n))    return true;
  // LED/TV only 32" and above
  const sizeMatch = n.match(/\b(\d{2,})\s*"/);
  if (sizeMatch && parseInt(sizeMatch[1]) >= 32 &&
      /\bLED\b|\bTV\b|TELEVISION/.test(n))  return true;
  return false;
}

async function autoCreateServiceTicket(deliveryData, deliveryId) {
  if (!needsAutoInstallation(deliveryData.product_name)) return;
  // One auto-installation ticket per delivery, ever — atomic claim.
  const claim = await claimTicketSlot(`auto-install:${deliveryId}`, 3650 * 86400000);
  if (claim.duplicate) return;
  // Don't double-create if one already exists for this delivery
  const existing = await getDocs(query(
    collection(db, "service_tickets"),
    where("linked_delivery_id", "==", deliveryId),
    where("type", "==", "installation")
  ));
  if (!existing.empty) return;

  const expiry = warrantyExpiry(
    deliveryData.product_name,
    deliveryData.delivered_timestamp
  );

  const docRef = await addDoc(collection(db, "service_tickets"), {
    type:               "installation",
    status:             "open",
    linked_delivery_id: deliveryId,
    customer_name:      deliveryData.customer_name  || "",
    phone:              deliveryData.phone          || "",
    alternate_phone:    deliveryData.alternate_phone || "",
    address:            deliveryData.address        || "",
    product_name:       deliveryData.product_name   || "",
    serial_number:      deliveryData.product_serial_number || "",
    description:        "",
    brand:              (await extractTicketBrand(deliveryData.product_name)) || null,
    created_by:         "auto_accountant",
    created_by_name:    "Auto Via Accountant",
    created_by_role:    "accountant",
    raised_by_role:     "accountant",
    source:             "delivery_auto",
    assigned_to:        null,
    created_at:         Timestamp.now(),
    resolved_at:        null,
    warranty_expiry:    expiry,
    purchase_date:      deliveryData.delivered_timestamp || null,
    storeId:            deliveryData.storeId || "",
    is_auto_created:    true
  });
  linkTicketToClaim(claim, docRef.id);
  console.log(`[autoTicket] Created installation ticket for delivery ${deliveryId}`);
}

/* ════════════════════════════════════════════════
   STAFF — PUBLIC LIST (for login dropdown)
   GET /staff-list-public
════════════════════════════════════════════════ */
app.get("/staff-list-public", async (req, res) => {
  try {
    const cache = getRefCache("staff-list-public");
    if (Date.now() < cache.expiry) return res.json(cache.data);
    const snap = await getDocs(collection(db, "staff_users"));
    const data = snap.docs
      .map(d => ({ id: d.id, name: d.data().name, role: d.data().role, weekly_off: d.data().weekly_off || "", color: d.data().color || "", commission_pct: d.data().commission_pct ?? 0 }))
      .filter(s => s.role === "staff");
    trackReads("staff-list-public", snap.docs.length);
    cache.data = data; cache.expiry = Date.now() + cache.ttl;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/staff-weekly-off", authenticate, async (req, res) => {
  try {
    const snap = await getDocs(query(collection(db, "staff_users"), where("role", "==", "staff")));
    trackReads("staff-weekly-off", snap.docs.length);
    const list = snap.docs.map(d => ({ id: d.id, name: d.data().name, weekly_off: d.data().weekly_off || "", color: d.data().color || "" }));
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   STAFF LOGIN — PIN based (like driver)
   POST /staff/login
   Body: { staff_id, pin }
════════════════════════════════════════════════ */
app.post("/staff/login", pinLimiter, async (req, res) => {
  try {
    const { staff_id, pin } = req.body;
    if (!staff_id || !pin) return res.status(400).json({ error: "Staff ID and PIN required" });

    const staffRef  = doc(db, "staff_users", staff_id);
    const snap      = await getDoc(staffRef);
    if (!snap.exists()) return res.status(404).json({ error: "Staff not found" });

    const staffData = snap.data();
    if (staffData.role !== "staff") return res.status(403).json({ error: "Use service login for service accounts" });
    if (staffData.active === false)  return res.status(403).json({ error: "Account deactivated" });

    // Lockout check (mirrors driver logic)
    const failedAttempts = staffData.failedPinAttempts || 0;
    const lockedUntil    = staffData.pinLockedUntil    || null;
    if (lockedUntil) {
      const lockedUntilDate = new Date(lockedUntil);
      if (new Date() < lockedUntilDate) {
        const minutesLeft = Math.ceil((lockedUntilDate - new Date()) / 60000);
        return res.status(429).json({
          error: `Account locked. Try again in ${minutesLeft} minute${minutesLeft > 1 ? "s" : ""}.`
        });
      } else {
        await updateDoc(staffRef, { failedPinAttempts: 0, pinLockedUntil: null });
      }
    }

    const match = await bcrypt.compare(pin, staffData.pinHash || "");
    if (!match) {
      const newAttempts = failedAttempts + 1;
      const updates     = { failedPinAttempts: newAttempts };
      if (newAttempts >= 7) {
        updates.pinLockedUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        await updateDoc(staffRef, updates);
        return res.status(429).json({ error: "Too many incorrect attempts. Account locked for 15 minutes." });
      }
      await updateDoc(staffRef, updates);
      return res.status(401).json({ error: `Invalid PIN (${newAttempts}/7)` });
    }

    await updateDoc(staffRef, { failedPinAttempts: 0, pinLockedUntil: null });

    const staffStoreName = await resolveStoreName(staffData.storeId);
    const token = jwt.sign(
      { role: "staff", staff_id, name: staffData.name, storeId: staffData.storeId || "", storeName: staffStoreName || "", brand: staffData.brand || "" },
      JWT_SECRET,
      { expiresIn: "12h" }
    );
    res.json({
      success: true, token, name: staffData.name,
      storeId: staffData.storeId || "", storeName: staffStoreName || "",
      brand: staffData.brand || "",
      weekly_off: staffData.weekly_off || "",
      color: staffData.color || "",
      canAuditStock: staffData.canAuditStock === true,
      defaultAuditLocation: staffData.defaultAuditLocation || ""
    });
  } catch (err) {
    console.error("/staff/login error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   STAFF PUSH TOKEN
   POST /staff/push-token — staff.html saves its FCM token on the
   staff's own user doc so the service desk can buzz that device.
════════════════════════════════════════════════ */
app.post("/staff/push-token", authenticate, authorize(["staff"]), async (req, res) => {
  try {
    const token = String(req.body?.token || "").trim();
    if (!token) return res.status(400).json({ error: "Token required" });

    // One device = one staff member. A shared phone must not ring for the
    // person who was signed in earlier, so drop this token from every other doc.
    const same = await getDocs(query(collection(db, "staff_users"), where("pushToken", "==", token)));
    await Promise.all(same.docs
      .filter(d => d.id !== req.user.staff_id)
      .map(d => updateDoc(d.ref, { pushToken: null })));

    await setDoc(doc(db, "staff_users", req.user.staff_id), { pushToken: token }, { merge: true });
    res.json({ success: true });
  } catch (err) {
    console.error("/staff/push-token error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Logging out must stop the buzzes on this device.
app.delete("/staff/push-token", authenticate, authorize(["staff"]), async (req, res) => {
  try {
    await updateDoc(doc(db, "staff_users", req.user.staff_id), { pushToken: null });
    res.json({ success: true });
  } catch (err) {
    console.error("/staff/push-token DELETE error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   NTFY ALARM INFO
   GET /staff/alarm-info — what the staff phone needs to subscribe so the
   buzzer rings while staff.html is closed / the phone is locked.
   The topic is only handed to an authenticated staff session.
════════════════════════════════════════════════ */
app.get("/staff/alarm-info", authenticate, authorize(["staff"]), (req, res) => {
  if (!NTFY_TOPIC) return res.json({ configured: false });
  let host = "ntfy.sh";
  try { host = new URL(NTFY_URL).host; } catch (_) {}
  res.json({
    configured: true,
    topic: NTFY_TOPIC,
    host,
    installUrl: "https://docs.ntfy.sh/subscribe/phone/",
    webUrl: `${NTFY_URL}/${encodeURIComponent(NTFY_TOPIC)}`,
    appUrl: `ntfy://${host}/${encodeURIComponent(NTFY_TOPIC)}`
  });
});

/* ════════════════════════════════════════════════
   BUZZER
   POST /service/buzz — the service desk rings every staff panel.
   Three channels fire together:
     • SSE  → staff.html plays the buzzer while its tab is open
     • FCM  → OS notification when the tab is closed/backgrounded
     • ntfy → alarm on the staff phone even with the browser closed
════════════════════════════════════════════════ */
app.post("/service/buzz", authenticate, authorize(["service", "admin"]), async (req, res) => {
  try {
    // sanitizeRequest() has already HTML-escaped the body, so decode once for
    // the notification body (OS notifications show entities literally).
    const raw = String(req.body?.message || "").trim();
    const message = (raw
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#x2F;/g, "/")
      .slice(0, 300)) || "Please come to the service desk";
    const by = req.user.name || req.user.role || "Service";

    broadcastRefresh({ type: "buzz", message: raw || message, by, ts: Date.now() });

    const snap = await getDocs(collection(db, "staff_users"));
    const targets = snap.docs.filter(d => {
      const s = d.data();
      return s.role === "staff" && s.active !== false && s.pushToken;
    });
    const [results, alarm] = await Promise.all([
      Promise.all(targets.map(d => sendStaffBuzzPush(d.data().pushToken, message, by, d.ref))),
      sendNtfyBuzz(message, by)
    ]);
    const pushed = results.filter(Boolean).length;

    console.log(`[buzz] by ${by} — SSE clients: ${sseClients.size}, push ok: ${pushed}/${targets.length}, ntfy: ${alarm}`);
    res.json({ success: true, pushed, failed: targets.length - pushed, alarm });
  } catch (err) {
    console.error("/service/buzz error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   SERVICE LOGIN — email + password (like accountant)
   POST /service/login
════════════════════════════════════════════════ */
app.post("/service/login", adminLoginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: "Email and password required" });

    const snap = await getDocs(query(
      collection(db, "staff_users"),
      where("email", "==", email.toLowerCase().trim()),
      where("role", "==", "service")
    ));
    if (snap.empty) return res.status(401).json({ error: "Invalid credentials" });

    const staffDoc  = snap.docs[0];
    const staffData = staffDoc.data();
    if (staffData.active === false) return res.status(403).json({ error: "Account deactivated" });

    const match = await bcrypt.compare(password, staffData.passwordHash || "");
    if (!match) return res.status(401).json({ error: "Invalid credentials" });

    const svcStoreName = await resolveStoreName(staffData.storeId);
    const token = jwt.sign(
      { role: "service", staff_id: staffDoc.id, name: staffData.name, storeId: staffData.storeId || "", storeName: svcStoreName || "" },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRY }
    );
    res.json({ success: true, token, name: staffData.name, storeId: staffData.storeId || "", storeName: svcStoreName || "" });
  } catch (err) {
    console.error("/service/login error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   STAFF MANAGEMENT — admin only
   POST   /addStaff
   GET    /staff
   PUT    /staff/:id
   DELETE /staff/:id
════════════════════════════════════════════════ */
app.post("/addStaff", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { name, role, pin, email, password, phone, weekly_off, color, storeId, brand } = req.body;
    if (!name)   return res.status(400).json({ error: "Name required" });
    if (!role || !["staff", "service"].includes(role))
                 return res.status(400).json({ error: "Role must be 'staff' or 'service'" });

    const docData = {
      name,
      role,
      phone:      phone || "",
      active:     true,
      storeId:    storeId || "",
      weekly_off: weekly_off || "",
      color:      color || "",
      created_at: Timestamp.now()
    };
    if (role === "staff") docData.brand = String(brand || "").toUpperCase();

    if (role === "staff") {
      if (!pin || !/^\d{6}$/.test(pin))
        return res.status(400).json({ error: "PIN must be exactly 6 digits" });
      docData.pinHash = await bcrypt.hash(pin, 10);
    } else {
      if (!email || !password)
        return res.status(400).json({ error: "Email and password required for service accounts" });
      // Check duplicate email
      const dupSnap = await getDocs(query(
        collection(db, "staff_users"),
        where("email", "==", email.toLowerCase().trim())
      ));
      if (!dupSnap.empty) return res.status(409).json({ error: "Email already in use" });
      docData.email        = email.toLowerCase().trim();
      docData.passwordHash = await bcrypt.hash(password, 10);
    }

    const docRef = await addDoc(collection(db, "staff_users"), docData);
    res.json({ success: true, id: docRef.id });
  } catch (err) {
    console.error("/addStaff error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/staff", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const cache = getRefCache("staff");
    if (Date.now() < cache.expiry) return res.json(cache.data);
    const snap = await getDocs(collection(db, "staff_users"));
    const data = snap.docs.map(d => {
      const docData = d.data();
      const { pinHash, passwordHash, ...safe } = docData;
      return { id: d.id, ...safe };
    });
    trackReads("staff", snap.docs.length);
    cache.data = data; cache.expiry = Date.now() + cache.ttl;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/staff/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { pin, password, ...otherFields } = req.body;
    const refDoc  = doc(db, "staff_users", req.params.id);
    const snap    = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Staff not found" });
    const updates = { ...otherFields };

    if (pin) {
      if (!/^\d{6}$/.test(pin)) return res.status(400).json({ error: "PIN must be 6 digits" });
      updates.pinHash = await bcrypt.hash(pin, 10);
    }
    if (password) {
      updates.passwordHash = await bcrypt.hash(password, 10);
    }
    if (updates.email) updates.email = updates.email.toLowerCase().trim();
    if (updates.brand !== undefined) updates.brand = String(updates.brand || "").toUpperCase();

    // Remove any accidental hash fields passed from client
    delete updates.pinHash_raw;
    delete updates.passwordHash_raw;

    await updateDoc(refDoc, updates);
    invalidateRefCache("staff"); // admin table must reflect privilege toggles immediately
    res.json({ success: true });
  } catch (err) {
    console.error("/staff/:id PUT error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/staff/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const snap = await getDoc(doc(db, "staff_users", req.params.id));
    const name = snap.exists() ? snap.data().name || snap.data().username || req.params.id : req.params.id;
    await deleteDoc(doc(db, "staff_users", req.params.id));
    logActivity({ action: "delete_staff", entityType: "staff", entityId: req.params.id, label: name, details: "Staff user deleted by admin", req });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   STOCK AUDIT — monthly multi-location stock count
   GET    /stock-audit                    — list snapshots (admin)
   POST   /stock-audit                    — upload parsed Tally sheets (admin)
   GET    /stock-audit/:auditId           — snapshot + items (admin / auditor)
   POST   /stock-audit/:auditId/count     — atomic +/- count + log (admin / auditor)
   GET    /stock-audit/:auditId/logs      — immutable count trail (admin)
   GET    /stock-audit/me                 — caller's audit privileges
   Privileges are enforced here rather than in firestore.rules: staff log
   in with a custom PIN JWT and have no Firebase Auth identity for the
   rules engine to evaluate, so the gate is a live staff_users read.
════════════════════════════════════════════════ */

const DEFAULT_AUDIT_LOCATIONS = [
  "Alandi Store",
  "Dhanore Store",
  "Alandi Basement",
  "Mauli Godown"
];
const AUDIT_FIELDS = ["display", "stock"];
const AUDIT_LOCATIONS_DOC = doc(db, "stock_settings", "audit_locations");

/* The editable location list lives in one doc so it drives every new upload.
   Individual audit snapshots keep their own copy (scanned by the counting UI). */
async function loadGlobalLocations() {
  try {
    const snap = await getDoc(AUDIT_LOCATIONS_DOC);
    const list = snap.exists() ? snap.data().locations : null;
    if (Array.isArray(list) && list.length) return list;
  } catch (e) { /* fall through to defaults */ }
  return [...DEFAULT_AUDIT_LOCATIONS];
}

async function saveGlobalLocations(list) {
  await setDoc(AUDIT_LOCATIONS_DOC, { locations: list, updatedAt: new Date().toISOString() }, { merge: true });
}

/* Location names double as Firestore map keys in counts.{location}, so keep
   them free of field-path reserved characters (. ~ * / [ ]). */
function auditLocationName(raw) {
  const name = String(raw || "").replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > 40) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9 &()\-_]*$/.test(name)) return null;
  return name;
}

function auditCallerId(user) {
  return user?.staff_id || user?.staffId || "";
}

/* Live privilege check: admins always pass, staff need canAuditStock === true. */
async function resolveAuditor(user) {
  if (!user) return { allowed: false, isAdmin: false, id: "", name: "", defaultLocation: "" };
  if (user.role === "admin" || user.isSuperAdmin) {
    return { allowed: true, isAdmin: true, id: auditCallerId(user), name: user.name || "Admin", defaultLocation: "" };
  }
  const id = auditCallerId(user);
  if (!id) return { allowed: false, isAdmin: false, id: "", name: "", defaultLocation: "" };
  const snap = await getDoc(doc(db, "staff_users", id));
  if (!snap.exists()) return { allowed: false, isAdmin: false, id: "", name: "", defaultLocation: "" };
  const d = snap.data();
  if (d.active === false || d.canAuditStock !== true) {
    return { allowed: false, isAdmin: false, id, name: d.name || "", defaultLocation: "" };
  }
  return { allowed: true, isAdmin: false, id, name: d.name || user.name || "", defaultLocation: d.defaultAuditLocation || "" };
}

/* Caller's audit privileges — used by staff.html to gate the tab. */
app.get("/stock-audit/me", authenticate, async (req, res) => {
  try {
    const auditor = await resolveAuditor(req.user);
    res.json({
      canAuditStock: auditor.allowed,
      isAdmin: auditor.isAdmin,
      name: auditor.name,
      defaultAuditLocation: auditor.defaultLocation
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Stock locations (add / remove) ── */
app.get("/stock-audit/locations", authenticate, async (req, res) => {
  try {
    const auditor = await resolveAuditor(req.user);
    if (!auditor.allowed) return res.status(403).json({ error: "Stock audit access not granted" });
    res.json({ locations: await loadGlobalLocations() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* Add a location. Updates the shared list and, when an audit is open, seeds
   a zeroed counts.{location} map on every item of that snapshot. */
app.post("/stock-audit/locations", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const name = auditLocationName(req.body?.name);
    if (!name) return res.status(400).json({ error: "Use 2–40 letters, digits, spaces, & ( ) - _" });

    let locations = await loadGlobalLocations();
    if (locations.some(l => l.toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ error: `"${name}" already exists`, locations });
    }
    if (locations.length >= 15) {
      return res.status(400).json({ error: "Maximum 15 locations", locations });
    }
    locations = [...locations, name];
    await saveGlobalLocations(locations);

    const auditId = String(req.body?.auditId || "").trim();
    if (auditId) {
      const auditRef = doc(db, "stock_audits", auditId);
      const auditSnap = await getDoc(auditRef);
      if (!auditSnap.exists()) return res.status(404).json({ error: "Audit not found", locations });
      const auditLocs = auditSnap.data().locations || [];
      if (!auditLocs.includes(name)) {
        await updateDoc(auditRef, { locations: [...auditLocs, name] });
      }
      const itemsSnap = await getDocs(collection(db, "stock_audits", auditId, "items"));
      for (let i = 0; i < itemsSnap.docs.length; i += 400) {
        const batch = writeBatch(db);
        itemsSnap.docs.slice(i, i + 400).forEach(d => {
          batch.update(d.ref, { [`counts.${name}`]: { display: 0, stock: 0 } });
        });
        await batch.commit();
      }
    }

    logActivity({ action: "stock_audit_location_add", entityType: "stock_audit", entityId: auditId || "global", label: name, details: "Location added to stock audit", req });
    res.json({ success: true, locations });
  } catch (err) {
    console.error("/stock-audit/locations POST error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* Remove a location. Refuses while it still holds counts unless force=true —
   the removal drops those counts, but the immutable logs/* rows are kept. */
app.delete("/stock-audit/locations/:name", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const name = decodeURIComponent(req.params.name);
    let locations = await loadGlobalLocations();
    if (!locations.includes(name)) {
      return res.status(404).json({ error: `"${name}" is not a location`, locations });
    }
    if (locations.length <= 1) {
      return res.status(400).json({ error: "Keep at least one location", locations });
    }

    const auditId = String(req.query.auditId || "").trim();
    const force = req.query.force === "true";
    if (auditId) {
      const auditRef = doc(db, "stock_audits", auditId);
      const auditSnap = await getDoc(auditRef);
      if (!auditSnap.exists()) return res.status(404).json({ error: "Audit not found", locations });

      const itemsSnap = await getDocs(collection(db, "stock_audits", auditId, "items"));
      const counted = itemsSnap.docs.filter(d => {
        const c = d.data()?.counts?.[name];
        return c && ((Number(c.display) || 0) + (Number(c.stock) || 0)) > 0;
      });
      if (counted.length && !force) {
        return res.status(409).json({
          error: `${counted.length} SKU(s) already have counts at "${name}"`,
          requiresForce: true, affected: counted.length, locations
        });
      }

      // Drop the map key from every item (logs stay untouched).
      for (let i = 0; i < itemsSnap.docs.length; i += 400) {
        const batch = writeBatch(db);
        itemsSnap.docs.slice(i, i + 400).forEach(d => {
          batch.update(d.ref, { [`counts.${name}`]: deleteField() });
        });
        await batch.commit();
      }
      const remainingForAudit = (auditSnap.data().locations || []).filter(l => l !== name);
      await updateDoc(auditRef, { locations: remainingForAudit });
    }

    locations = locations.filter(l => l !== name);
    await saveGlobalLocations(locations);
    logActivity({ action: "stock_audit_location_delete", entityType: "stock_audit", entityId: auditId || "global", label: name, details: `Location removed (force=${force})`, req });
    res.json({ success: true, locations });
  } catch (err) {
    console.error("/stock-audit/locations DELETE error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* List audit snapshots — admins and granted auditors (picker only). */
app.get("/stock-audit", authenticate, async (req, res) => {
  try {
    const auditor = await resolveAuditor(req.user);
    if (!auditor.allowed) return res.status(403).json({ error: "Stock audit access not granted" });
    const snap = await getDocs(collection(db, "stock_audits"));
    const audits = snap.docs.map(d => {
      const v = d.data();
      return {
        id: d.id,
        month: v.month || d.id,
        locations: v.locations || DEFAULT_AUDIT_LOCATIONS,
        itemCount: v.itemCount || 0,
        sheets: v.sheets || [],
        anomalies: v.anomalies || [],
        createdAt: v.createdAt || "",
        createdBy: v.createdBy || ""
      };
    }).sort((a, b) => String(b.id).localeCompare(String(a.id)));
    trackReads("stockAudit", snap.docs.length);
    res.json(audits);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* Upload a parsed Tally snapshot. Writes the parent doc + items/ in batches. */
app.post("/stock-audit", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { auditId, month, sheets, anomalies, items } = req.body || {};
    const id = String(auditId || month || "").trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(id)) {
      return res.status(400).json({ error: "auditId must look like 2026-12" });
    }
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: "No items to save" });
    }
    if (items.length > 20000) {
      return res.status(413).json({ error: "Too many rows (max 20000)" });
    }
    // Always the shared location list: a stale admin tab once re-uploaded a
    // snapshot with locations that had already been removed, silently reverting
    // the audit. Snapshot locations are kept in sync by the add/remove routes.
    const locs = await loadGlobalLocations();
    if (!locs.length) return res.status(400).json({ error: "No stock locations configured" });

    const auditRef = doc(db, "stock_audits", id);
    const existing = await getDoc(auditRef);
    if (existing.exists() && req.body.overwrite !== true) {
      return res.status(409).json({ error: `Audit ${id} already exists`, exists: true });
    }

    // Normalise rows and give each a deterministic, Firestore-safe doc id.
    // sanitizeRequest() has already HTML-escaped every string, so decode once
    // here — both clients re-escape at render time.
    const decodeEnt = s => String(s == null ? "" : s)
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&#x27;/g, "'")
      .replace(/&amp;/g, "&");
    const seen = new Set();
    const rows = items.map(it => {
      const tallyName = decodeEnt(it.tallyName).trim();
      const category  = decodeEnt(it.category).trim();
      const subType   = decodeEnt(it.subType).trim();
      const brand     = decodeEnt(it.brand).trim();
      let itemId = createHash("sha1").update(category + "|" + tallyName).digest("hex").slice(0, 20);
      if (seen.has(itemId)) itemId = createHash("sha1").update(category + "|" + tallyName + "|" + subType + brand).digest("hex").slice(0, 20);
      seen.add(itemId);
      const counts = {};
      locs.forEach(l => { counts[l] = { display: 0, stock: 0 }; });
      return {
        itemId, category, subType, brand, tallyName,
        normalizedSearch: String(it.normalizedSearch || tallyName).toUpperCase().replace(/[^A-Z0-9]/g, ""),
        tallyQty: Number(it.tallyQty) || 0,
        wasBlank: it.wasBlank === true,
        counts
      };
    });

    await setDoc(auditRef, {
      auditId: id,
      month: String(month || id),
      locations: locs,
      sheets: Array.isArray(sheets) ? sheets : [],
      anomalies: Array.isArray(anomalies) ? anomalies : [],
      itemCount: rows.length,
      createdAt: new Date().toISOString(),
      createdBy: req.user?.name || req.user?.staffId || "admin",
      status: "open"
    }, { merge: false });

    // Clear previous items when overwriting so removed SKUs don't linger.
    if (existing.exists()) {
      const oldItems = await getDocs(collection(db, "stock_audits", id, "items"));
      for (let i = 0; i < oldItems.docs.length; i += 400) {
        const b = writeBatch(db);
        oldItems.docs.slice(i, i + 400).forEach(d => b.delete(d.ref));
        await b.commit();
      }
    }

    for (let i = 0; i < rows.length; i += 400) {
      const batch = writeBatch(db);
      rows.slice(i, i + 400).forEach(r => {
        const { itemId, ...data } = r;
        batch.set(doc(db, "stock_audits", id, "items", itemId), data);
      });
      await batch.commit();
    }

    logActivity({ action: "stock_audit_upload", entityType: "stock_audit", entityId: id, label: id, details: `${rows.length} SKUs across ${locs.join(", ")}`, req });
    res.json({ success: true, auditId: id, itemCount: rows.length, locations: locs });
  } catch (err) {
    console.error("/stock-audit POST error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* Snapshot + items for the counting UI and the admin traffic-light table. */
app.get("/stock-audit/:auditId", authenticate, async (req, res) => {
  try {
    const auditor = await resolveAuditor(req.user);
    if (!auditor.allowed) return res.status(403).json({ error: "Stock audit access not granted" });
    const auditId = req.params.auditId;
    const auditSnap = await getDoc(doc(db, "stock_audits", auditId));
    if (!auditSnap.exists()) return res.status(404).json({ error: "Audit not found" });
    const meta = auditSnap.data();
    const itemsSnap = await getDocs(collection(db, "stock_audits", auditId, "items"));
    const items = itemsSnap.docs.map(d => ({ itemId: d.id, ...d.data() }));
    trackReads("stockAudit", itemsSnap.docs.length + 1);
    res.json({
      auditId,
      month: meta.month || auditId,
      locations: meta.locations || DEFAULT_AUDIT_LOCATIONS,
      sheets: meta.sheets || [],
      anomalies: meta.anomalies || [],
      itemCount: items.length,
      createdAt: meta.createdAt || "",
      canEdit: auditor.isAdmin,
      items
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* One tap = one atomic increment + one immutable log row. Never overwrites. */
app.post("/stock-audit/:auditId/count", authenticate, async (req, res) => {
  try {
    const auditor = await resolveAuditor(req.user);
    if (!auditor.allowed) return res.status(403).json({ error: "Stock audit access not granted" });

    const auditId = req.params.auditId;
    const { itemId, location, field, serial } = req.body || {};
    const delta = Number(req.body?.delta);
    if (!itemId || !location || !AUDIT_FIELDS.includes(field) || ![1, -1].includes(delta)) {
      return res.status(400).json({ error: "itemId, location, field (display|stock), delta (±1) required" });
    }
    const auditSnap = await getDoc(doc(db, "stock_audits", auditId));
    if (!auditSnap.exists()) return res.status(404).json({ error: "Audit not found" });
    const locs = auditSnap.data().locations || DEFAULT_AUDIT_LOCATIONS;
    if (!locs.includes(location)) return res.status(400).json({ error: "Unknown location" });

    const itemRef = doc(db, "stock_audits", auditId, "items", itemId);
    const logRef  = doc(collection(db, "stock_audits", auditId, "logs"));
    const ts      = new Date().toISOString();

    const result = await runTransaction(db, async tx => {
      const snap = await tx.get(itemRef);
      if (!snap.exists()) throw new Error("Item not found");
      const cur = snap.data()?.counts?.[location]?.[field];
      const before = Number.isFinite(cur) ? cur : 0;
      const after = Math.max(0, before + delta);
      if (after === before) return { after, changed: false };
      // Nested field path keeps the increment additive and write-scoped.
      tx.update(itemRef, { [`counts.${location}.${field}`]: increment(delta) });
      tx.set(logRef, {
        itemId, auditorId: auditor.id, auditorName: auditor.name,
        location, field, delta, serial: String(serial || "").trim(), ts
      });
      return { after, changed: true };
    });

    res.json({ success: true, value: result.after, changed: result.changed });
  } catch (err) {
    console.error("/stock-audit count error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* Immutable trail, newest first. */
app.get("/stock-audit/:auditId/logs", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const auditId = req.params.auditId;
    const n = Math.min(Number(req.query.limit) || 200, 500);
    const snap = await getDocs(query(
      collection(db, "stock_audits", auditId, "logs"),
      orderBy("ts", "desc"),
      limit(n)
    ));
    trackReads("stockAudit", snap.docs.length);
    res.json(snap.docs.map(d => ({ logId: d.id, ...d.data() })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   LEADS
   GET    /leads              — admin/accountant/staff/service
   POST   /leads              — staff/accountant/admin
   PUT    /leads/:id          — staff (own) / admin / accountant
   DELETE /leads/:id          — admin only
════════════════════════════════════════════════ */

/* ── Lead pipeline vocabulary — single source of truth for every panel ──
   Kanban column order is the array order (leads.html + staff.html both use it). */
const LEAD_STATUSES = ["new", "quoted", "deposit", "followup", "visit", "won", "lost"];

/* ── Loss reasons — required once a lead is marked lost ── */
const LEAD_LOSS_REASONS = ["price", "timing", "competitor", "ghosted", "not_qualified"];

/* ── Convert a client-supplied date (ISO string / ms / Date) into a Firestore
      Timestamp, or null when empty/invalid. Used by the CRM card date fields. ── */
function toLeadTs(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d.getTime()) ? null : Timestamp.fromDate(d);
}

/* ── Money/percent fields arrive as strings from number inputs ── */
function toLeadNum(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

app.get("/leads", authenticate, authorize(["admin", "accountant", "staff", "service"]), async (req, res) => {
  try {
    const leadsConstraints = [];
    addStoreFilter(leadsConstraints, req.user, undefined, req);

    let leads;
    if (req.user.role === "staff" && req.user.staff_id) {
      /* A salesman sees the leads he currently OWNS — `assigned_to` is the
         reassignment override, `created_by` is whoever captured it. Two equality
         queries merged, because the owner is "one field or the other". */
      const me = req.user.staff_id;
      const [reassigned, captured] = await Promise.all([
        getDocs(query(collection(db, "leads"), ...leadsConstraints, where("assigned_to", "==", me))),
        getDocs(query(collection(db, "leads"), ...leadsConstraints, where("created_by", "==", me))),
      ]);
      const byId = new Map();
      [...reassigned.docs, ...captured.docs].forEach(d => byId.set(d.id, { id: d.id, ...d.data() }));
      trackReads("leads", byId.size);
      leads = [...byId.values()].filter(l => (l.assigned_to || l.created_by) === me);
    } else {
      const q = leadsConstraints.length > 0 ? query(collection(db, "leads"), ...leadsConstraints) : collection(db, "leads");
      const snap = await getDocs(q);
      leads = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      trackReads("leads", snap.docs.length);
    }

    // Sort: active pipeline first, closed last, then by created_at desc
    const statusOrder = { new: 0, quoted: 1, deposit: 2, followup: 3, visit: 4, won: 5, lost: 6 };
    leads.sort((a, b) => {
      const sd = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
      if (sd !== 0) return sd;
      return (b.created_at?.seconds ?? 0) - (a.created_at?.seconds ?? 0);
    });

    res.json(leads);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/leads", authenticate, authorize(["admin", "accountant", "staff"]), async (req, res) => {
  try {
    const {
      customer_name, phone, alternate_phone,
      product_interest, quoted_price, remarks, status,
      address,
      products,   // new: array of { product_name, quoted_price }
      // ── CRM card fields (leads.html) ──
      source, first_contact_at, last_touch_at, visit_at,
      quote_given, sale_type, loss_reason,
      deposit_amount, deal_value, cash_collected,
      paid_in_full_at, refund_amount, commission_pct,
      assigned_to, assigned_to_name
    } = req.body;
    if (!phone || phone.length !== 10 || !/^\d+$/.test(phone)) return res.status(400).json({ error: "Valid 10-digit phone required" });

    // Pipeline status — anything unrecognised lands in "new"
    const leadStatus = LEAD_STATUSES.includes(status) ? status : "new";
    if (leadStatus === "lost" && !loss_reason) {
      return res.status(400).json({ error: "Loss reason required when status is Lost" });
    }

    // Support both legacy single-product and new multi-product format
    const productsArray = Array.isArray(products) && products.length > 0
      ? products.map(p => ({
          product_name:  (p.product_name || "").trim(),
          quoted_price:  parseFloat(p.quoted_price) || 0
        })).filter(p => p.product_name)
      : product_interest
        ? [{ product_name: product_interest, quoted_price: parseFloat(quoted_price) || 0 }]
        : [];

    if (!productsArray.length) return res.status(400).json({ error: "At least one product required" });

    // A product with a price on it means a quote was given
    const salesArrayHasPrice = productsArray.some(p => p.quoted_price > 0);

    const now = Timestamp.now();

    const docRef = await addDoc(collection(db, "leads"), {
      storeId:          req.user.storeId || "",
      customer_name:    customer_name   || "",
      phone:            phone,
      alternate_phone:  alternate_phone || "",
      address:          address         || "",
      // Legacy single-product fields (kept for backward compat)
      product_interest: productsArray[0].product_name,
      quoted_price:     productsArray[0].quoted_price,
      // New multi-product array
      products:         productsArray,
      remarks:          remarks         || "",
      status:           leadStatus,
      created_by:       req.user.staff_id || req.user.role,
      created_by_name:  req.user.name    || req.user.role,
      created_by_role:  req.user.role,
      created_at:       now,
      followup_note:    "",
      admin_quoted_price: null,
      converted_delivery_id: null,
      // ── CRM card fields (leads.html) ──
      source:           source        || "",
      /* Quoting a price IS giving a quote — derive it so nobody has to tick a box.
         Explicit on edit (PUT), so the CRM drawer still has the final say. */
      quote_given:      !!quote_given || salesArrayHasPrice,
      sale_type:        sale_type     || "",
      loss_reason:      leadStatus === "lost" ? (loss_reason || "") : "",
      deposit_amount:   toLeadNum(deposit_amount),
      deal_value:       toLeadNum(deal_value),
      cash_collected:   toLeadNum(cash_collected),
      refund_amount:    toLeadNum(refund_amount),
      commission_pct:   toLeadNum(commission_pct),
      first_contact_at: toLeadTs(first_contact_at),
      last_touch_at:    toLeadTs(last_touch_at),
      visit_at:         toLeadTs(visit_at),
      paid_in_full_at:  toLeadTs(paid_in_full_at),
      assigned_to:      assigned_to      || "",
      assigned_to_name: assigned_to_name || ""
    });

    // Push notification to accountant once a deal is won
    if (leadStatus === "won") {
      (async () => {
        try {
          const raiser = req.user.name || req.user.role;
          await sendAccountantPush(
            `🏷️ Sale by ${raiser}`,
            `${customer_name || phone} — ${phone}`
          );
        } catch (e) { console.warn("[lead push]", e.message); }
      })();
    }

    /* Soft duplicate check — the same number is often captured twice. Non-blocking:
       a salesman may legitimately log a second enquiry for the same customer. */
    let existingLeads = [];
    try {
      const dupSnap = await getDocs(query(collection(db, "leads"), where("phone", "==", phone)));
      existingLeads = dupSnap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(l => l.id !== docRef.id)
        .map(l => ({ id: l.id, status: l.status, customer_name: l.customer_name || "", created_at: l.created_at || null }));
    } catch (e) { console.warn("[lead duplicate check]", e.message); }

    res.json({ success: true, id: docRef.id, existingLeads });
  } catch (err) {
    console.error("/leads POST error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   PUBLIC LEAD ENQUIRY — customer-facing share link (no login)
   GET  /enquiry            — the enquiry form
   POST /api/public/enquiry — creates a lead, source:"web"
   Shared per store as /enquiry?store=<storeId|key>
════════════════════════════════════════════════ */

/* Enquiry-form config: categories, brands, sizes and photo settings.
   Public read for the form itself; admin read/write for the editor. */
app.get("/api/public/enquiry-config", async (req, res) => {
  try {
    const snap = await getDoc(doc(db, "settings", "enquiry_form"));
    res.json(snap.exists() ? { ...snap.data(), configured: true } : { configured: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/enquiry-config", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const cache = getRefCache("enquiry_config");
    if (Date.now() < cache.expiry) return res.json(cache.data);
    const snap = await getDoc(doc(db, "settings", "enquiry_form"));
    const data = snap.exists() ? { ...snap.data(), configured: true } : { configured: false };
    cache.data = data;
    cache.expiry = Date.now() + cache.ttl;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/enquiry-config", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const clean = sanitizeEnquiryConfig(req.body);
    clean.updated_at = Timestamp.now();
    clean.updated_by = req.user?.email || "admin";
    await setDoc(doc(db, "settings", "enquiry_form"), clean);
    invalidateRefCache("enquiry_config");
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get(["/enquiry", "/enquiry/:store"], (req, res) => {
  res.sendFile(path.join(process.cwd(), "enquiry.html"));
});

app.post("/api/public/enquiry", publicEnquiryLimiter, enquiryFiles, async (req, res) => {
  try {
    const b = req.body || {};

    /* ── Spam guards: honeypot + minimum fill time ── */
    if (String(b.company || "").trim()) return res.status(400).json({ error: "Rejected" });
    const startedAt = Number(b.t0);
    if (!Number.isFinite(startedAt) || Date.now() - startedAt < 2500) {
      return res.status(400).json({ error: "Form submitted too quickly. Please try again." });
    }

    /* ── Validate ── */
    const phone = String(b.phone || "").replace(/\D/g, "").slice(-10);
    const customer_name = String(b.customer_name || "").trim().slice(0, 120);
    if (!/^\d{10}$/.test(phone)) return res.status(400).json({ error: "A valid 10-digit phone number is required" });
    if (!customer_name) return res.status(400).json({ error: "Please enter your name" });

    const address           = String(b.address || "").trim().slice(0, 300);
    const preferred_contact = String(b.preferred_contact || "").trim().slice(0, 40);
    const note              = String(b.note || "").trim().slice(0, 800);
    const summary           = String(b.requirement_summary || "").trim().slice(0, 300);

    let selections = [];
    try {
      const parsed = JSON.parse(b.selections || "[]");
      if (Array.isArray(parsed)) {
        selections = parsed.slice(0, 12).map(s => ({
          category: String(s?.category || "").trim().slice(0, 30),
          brand:    String(s?.brand    || "").trim().slice(0, 40),
          variant:  String(s?.variant  || "").trim().slice(0, 40),
        })).filter(s => s.category);
      }
    } catch { /* malformed → fall back to the free-text summary */ }

    if (!selections.length && !summary && !note) {
      return res.status(400).json({ error: "Tell us what you are looking for" });
    }

    const productLine = s => [s.category, s.brand, s.variant].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    let products = selections.map(s => ({ product_name: productLine(s), quoted_price: 0 })).filter(p => p.product_name);
    if (!products.length) products = [{ product_name: (summary || note).slice(0, 120), quoted_price: 0 }];

    /* ── Resolve the store: by doc id, then key, then name (case-insensitive) ── */
    let storeId = "";
    const storeInput = String(b.store || "").trim();
    if (storeInput) {
      try {
        const byId = await getDoc(doc(db, "stores", storeInput));
        if (byId.exists()) storeId = byId.id;
        if (!storeId) {
          const byKey = await getDocs(query(collection(db, "stores"), where("key", "==", storeInput)));
          if (!byKey.empty) storeId = byKey.docs[0].id;
        }
        if (!storeId) {
          const byName = await getDocs(query(collection(db, "stores"), where("name", "==", storeInput)));
          if (!byName.empty) storeId = byName.docs[0].id;
        }
        if (!storeId) {
          /* last resort: case-insensitive match on id / key / name */
          const all  = await getDocs(collection(db, "stores"));
          const want = storeInput.toLowerCase();
          const hit  = all.docs.find(d => {
            const s = d.data() || {};
            return d.id.toLowerCase() === want
              || String(s.key  || "").toLowerCase() === want
              || String(s.name || "").toLowerCase() === want;
          });
          if (hit) storeId = hit.id;
        }
      } catch (e) { console.warn("[public enquiry store]", e.message); }
      if (!storeId) return res.status(400).json({ error: "This enquiry link is not valid. Please ask the store for a fresh link." });
    }

    const exchange_offer     = String(b.exchange_offer) === "true";
    const exchange_condition = exchange_offer ? (b.exchange_condition === "not_working" ? "not_working" : "working") : "";

    /* ── Exchange photos → Firebase Storage (same flow as /markFailed) ──
       The form's configured max governs how many are kept; the multer cap of 6
       is the hard ceiling. Old clients still post the single `photo` field. */
    let formExchange = { enabled: true, max_photos: 3 };
    try {
      const cfgSnap = await getDoc(doc(db, "settings", "enquiry_form"));
      if (cfgSnap.exists() && cfgSnap.data().exchange) {
        formExchange = { ...formExchange, ...cfgSnap.data().exchange };
      }
    } catch (e) { console.warn("[public enquiry config]", e.message); }

    const maxPhotos = Math.min(6, Math.max(1, Number(formExchange.max_photos) || 3));
    const uploaded = exchange_offer && formExchange.enabled !== false
      ? [ ...(req.files?.photo || []), ...(req.files?.photos || []) ].slice(0, maxPhotos)
      : [];

    const exchange_photo_urls = [];
    for (let i = 0; i < uploaded.length; i++) {
      const f = uploaded[i];
      if (!/^image\//i.test(f.mimetype || "")) {
        return res.status(400).json({ error: "Only image files are allowed." });
      }
      const ext = (f.mimetype.split("/")[1] || "jpg").replace("jpeg", "jpg").replace(/\W/g, "");
      const storageRef = ref(storage, `enquiry_photos/${Date.now()}_${phone}_${i}.${ext}`);
      await uploadBytes(storageRef, f.buffer, { contentType: f.mimetype });
      exchange_photo_urls.push(await getDownloadURL(storageRef));
    }

    const now = Timestamp.now();
    const docRef = await addDoc(collection(db, "leads"), {
      storeId,
      customer_name, phone, alternate_phone: "", address,
      product_interest: summary || products[0].product_name,
      quoted_price: 0,
      products,
      remarks: note || "",
      status: "new",
      source: "web",
      created_by: "web_enquiry",
      created_by_name: "Online Enquiry",
      created_by_role: "customer",
      assigned_to: "", assigned_to_name: "",
      followup_note: "", admin_quoted_price: null, converted_delivery_id: null,
      quote_given: false, sale_type: "", loss_reason: "",
      deposit_amount: 0, deal_value: 0, cash_collected: 0, refund_amount: 0, commission_pct: 0,
      enquiry_categories: [...new Set(selections.map(s => s.category))],
      enquiry_brands:     [...new Set(selections.map(s => s.brand).filter(Boolean))],
      enquiry_variants:   [...new Set(selections.map(s => s.variant).filter(Boolean))],
      exchange_offer, exchange_condition, preferred_contact,
      first_contact_at: null,
      created_at: now,
      updated_at: now,
      ...(exchange_photo_urls.length && {
        exchange_photo_url: exchange_photo_urls[0],
        exchange_photo_urls,
      }),
    });

    res.json({ success: true, id: docRef.id });
  } catch (err) {
    console.error("/api/public/enquiry error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.put("/leads/:id", authenticate, authorize(["admin", "accountant", "staff"]), async (req, res) => {
  try {
    const refDoc = doc(db, "leads", req.params.id);
    const snap   = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Lead not found" });

    // Staff can only edit their own leads
    if (req.user.role === "staff" && snap.data().created_by !== req.user.staff_id) {
      return res.status(403).json({ error: "You can only edit your own leads" });
    }

    const allowed = [
      "customer_name", "phone", "alternate_phone", "address",
      "product_interest", "quoted_price", "products", "remarks", "status",
      "followup_note", "admin_quoted_price", "converted_delivery_id",
      "assigned_to", "assigned_to_name", "storeId",
      // ── CRM card fields (leads.html) ──
      "source", "quote_given", "sale_type", "loss_reason",
      "deposit_amount", "deal_value", "cash_collected", "refund_amount", "commission_pct",
      "first_contact_at", "last_touch_at", "visit_at", "paid_in_full_at"
    ];
    const updates = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });

    // Date fields arrive as ISO strings from the drawer — normalise to Timestamps
    ["first_contact_at", "last_touch_at", "visit_at", "paid_in_full_at"].forEach(k => {
      if (updates[k] !== undefined) updates[k] = toLeadTs(updates[k]);
    });

    // Status must be one of the 7 pipeline stages; clearing "lost" clears its reason
    if (updates.status !== undefined) {
      if (!LEAD_STATUSES.includes(updates.status)) {
        return res.status(400).json({ error: `Invalid status: ${updates.status}` });
      }
      if (updates.status !== "lost") updates.loss_reason = "";
    }

    // Loss reason is mandatory on the resulting state, not just on the payload
    const nextStatus = updates.status ?? snap.data().status;
    const nextLoss   = updates.loss_reason !== undefined ? updates.loss_reason : snap.data().loss_reason;
    if (nextStatus === "lost" && !nextLoss) {
      return res.status(400).json({ error: "Loss reason required when status is Lost" });
    }

    // Closing the deal — money, commission and ownership belong to admin/accountant
    if (req.user.role === "staff") {
      delete updates.admin_quoted_price;
      delete updates.followup_note;
      delete updates.assigned_to;
      delete updates.assigned_to_name;
      delete updates.storeId;
      delete updates.deposit_amount;
      delete updates.deal_value;
      delete updates.cash_collected;
      delete updates.paid_in_full_at;
      delete updates.refund_amount;
      delete updates.commission_pct;
      delete updates.sale_type;
    }

    const prevStatus = snap.data().status;
    await updateDoc(refDoc, { ...updates, updated_at: Timestamp.now() });

    // Push notification to accountant if the deal was just marked won
    if (updates.status === "won" && prevStatus !== "won") {
      (async () => {
        try {
          const raiser = req.user.name || req.user.role;
          const data   = snap.data();
          await sendAccountantPush(
            `🏷️ Sale by ${raiser}`,
            `${data.customer_name || data.phone} — ${data.phone}`
          );
        } catch (e) { console.warn("[lead update push]", e.message); }
      })();
    }

    res.json({ success: true });
  } catch (err) {
    console.error("/leads/:id PUT error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/leads/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const snap = await getDoc(doc(db, "leads", req.params.id));
    const lead = snap.exists() ? snap.data() : null;
    await deleteDoc(doc(db, "leads", req.params.id));
    if (lead) logActivity({ action: "delete_lead", entityType: "lead", entityId: req.params.id, label: lead.customer_name || lead.phone || "", details: `Lead deleted by admin. Status was: ${lead.status || "unknown"}`, req });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   SERVICE TICKETS
   GET    /service/tickets        — admin/accountant/service
   POST   /service/ticket         — admin/accountant/staff/service
   PUT    /service/ticket/:id     — service/admin
   GET    /service/search?q=      — service/admin/accountant
════════════════════════════════════════════════ */

function computeSearchField(ticket) {
  const parts = [
    ticket.customer_name,
    ticket.first_name,
    ticket.middle_name,
    ticket.last_name,
    ticket.phone,
    ticket.alternate_phone
  ];
  return parts
    .filter(Boolean)
    .map(s => String(s).toUpperCase().replace(/\s+/g, " ").trim())
    .join(" ");
}

function computeSearchTokens(ticket) {
  const parts = [
    ticket.customer_name,
    ticket.first_name,
    ticket.middle_name,
    ticket.last_name,
    ticket.phone,
    ticket.alternate_phone
  ];
  return [...new Set(
    parts
      .filter(Boolean)
      .flatMap(s => String(s).toUpperCase().split(/\s+/))
      .filter(Boolean)
  )];
}

app.get("/service/tickets", authenticate, authorize(["admin", "accountant", "service", "staff"]), async (req, res) => {
  try {
    const cacheKey = `${req.user.role}_${req.user.storeId || ''}_${req.user.brand || ''}_${req.query.store || ''}_${req.query.brand || ''}_${req.query.days || ''}_${req.query.status || ''}_${req.query.type || ''}_${req.query.in_stock || ''}_${req.query.page || ''}_${req.query.pageSize || ''}`;
    const existing = serviceTicketsCaches[cacheKey];
    if (existing && Date.now() < existing.expiry) {
      return res.json(existing.data);
    }
    const ticketConstraints = [];
    if (req.user.role !== "service") {
      // A brand promoter's "all stores" view stays brand-scoped (the brand
      // constraint below is always applied). Staff without a brand may not
      // widen their view to every store.
      if (req.user.role === "staff" && !req.user.brand && req.query.store === "all") {
        req.query.store = "own";
      }
      addStoreFilter(ticketConstraints, req.user, undefined, req);
    }
    if (req.query.status) ticketConstraints.push(where("status", "==", req.query.status));
    if (req.query.type)   ticketConstraints.push(where("type", "==", req.query.type));
    if (req.query.brand)  ticketConstraints.push(where("brand", "==", String(req.query.brand).toUpperCase()));
    // Promoters are always restricted to their own brand. The store filter
    // above limits normal tickets to their store, while stock complaints can
    // explicitly use store=all for the cross-store follow-up queue.
    if (req.user.role === "staff" && req.user.brand) {
      ticketConstraints.push(where("brand", "==", String(req.user.brand).toUpperCase()));
    }
    // Promoters only care about recent work — default to the last 15 days.
    const days = req.query.days !== undefined
      ? parseInt(req.query.days) || 0
      : (req.user.role === "staff" ? 15 : 0);
    if (days > 0) {
      ticketConstraints.push(where("created_at", ">=", Timestamp.fromMillis(Date.now() - days * 86400000)));
    }
    if (req.query.in_stock === "true") ticketConstraints.push(where("in_stock", "==", true));
    ticketConstraints.push(orderBy("created_at", "desc"));

    // Pagination — default 50/page (matches the previous hard cap).
    const page     = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(5000, Math.max(1, parseInt(req.query.pageSize) || 50));
    const isPaginated = req.query.page !== undefined || req.query.pageSize !== undefined;

    const q = query(collection(db, "service_tickets"), ...ticketConstraints, limit(page * pageSize));
    const snap   = await getDocs(q);
    let tickets  = snap.docs.map(d => ({ id: d.id, ...d.data() }));

    // Backfill stock-complaint + brand flags on read: store-named complaints
    // and brand keywords predate these fields. Classified on the fly and
    // persisted lazily so the stored flags become real for future queries.
    const brandNames = await getBrandNames();
    for (const t of tickets) {
      let needsUpdate = false;
      const patch = {};
      if (t.in_stock !== true && isStockComplaint(t.type, t.customer_name)) {
        t.in_stock = true;
        patch.in_stock = true;
        needsUpdate = true;
      }
      if (!t.brand) {
        const b = extractBrandFromNames(t.product_name, brandNames);
        if (b) { t.brand = b; patch.brand = b; needsUpdate = true; }
      }
      if (needsUpdate) {
        const refDoc = doc(db, "service_tickets", t.id);
        updateDoc(refDoc, patch).catch(() => {});
      }
    }

    // Get total count (filtered)
    const countSnap = await getCountFromServer(query(collection(db, "service_tickets"), ...ticketConstraints));
    const total = countSnap.data().count;

    trackReads("service-tickets", snap.docs.length);

    // Group: active (new/open) first, then logged/resolved — newest first
    // within each group. Tickets are created with status "open"; "new" may
    // appear on older/imported rows, so treat anything not closed as active.
    const isDoneStatus = s => s === "logged" || s === "resolved" || s === "closed";
    tickets.sort((a, b) => {
      const sa = isDoneStatus(a.status) ? 1 : 0;
      const sb = isDoneStatus(b.status) ? 1 : 0;
      if (sa !== sb) return sa - sb;
      const ta = a.created_at?.seconds ?? (a.created_at?._seconds ?? 0);
      const tb = b.created_at?.seconds ?? (b.created_at?._seconds ?? 0);
      return tb - ta;
    });

    const result = isPaginated
      ? { data: tickets.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) }
      : { data: tickets, total };
    serviceTicketsCaches[cacheKey] = { data: result, expiry: Date.now() + SERVICE_TICKETS_CACHE_TTL };

    res.json(result);
  } catch (err) {
    console.error("/service/tickets error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* All stock complaints, every brand — used by the service panel's
   "Stock Complaints" section. Single equality on in_stock (no orderBy) so it
   uses the automatic index; sorted in memory. */
app.get("/service/stock-complaints", authenticate, authorize(["admin", "accountant", "service"]), async (req, res) => {
  try {
    const snap = await getDocs(query(
      collection(db, "service_tickets"),
      where("in_stock", "==", true),
      limit(2000)
    ));
    const tickets = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    const ms = t => (t.created_at?.seconds ?? t.created_at?._seconds ?? 0) * 1000;
    tickets.sort((a, b) => ms(b) - ms(a));
    res.json({ data: tickets, total: tickets.length });
  } catch (err) {
    console.error("/service/stock-complaints error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Complaints raised against the stores themselves (customer name is the
// store: "Hariom Electronics - Alandi" / "... - Dhanore", plain
// "Hari Om Electronics" / "Alandi" / "Dhanore", or "Stock Complaint")
// are stock complaints — the unit sits in the shop, not at a customer's
// home. Auto-flag them.
// Type is only trusted for location-only signals. An explicit store/stock
// marker ("Hari Om Electronics", "STOCK", "Stock complaint") means a stock
// issue even if someone mistakenly filed it as a demo-installation.
function isStockComplaint(type, customerName) {
  const n = String(customerName || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!n) return false;
  if (n.includes("hariom") && n.includes("electron")) return true;
  if (n.includes("stockcomplain") || n === "stock") return true;
  return type === "complaint" &&
         (n.includes("alandi") || n.includes("dhanore"));
}

// Word-boundary brand match: "REF HAIER HRF-618SS" matches "HAIER", but a
// short brand like "MI" never matches inside "MINI"/"MIXER"/"MICROMAX".
function matchBrandKeyword(productName, brandName) {
  const n = String(productName || "").toUpperCase();
  const b = String(brandName || "").toUpperCase().trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!b) return false;
  return new RegExp(`\\b${b}\\b`).test(n);
}

// First known brand whose name appears as a whole word in the product name.
function extractBrandFromNames(productName, brandNames) {
  for (const name of brandNames) {
    if (matchBrandKeyword(productName, name)) return String(name).toUpperCase();
  }
  return null;
}

// Load brand names for extraction. Reuses the same 60s ref cache as GET /brands
// so brand extraction never adds a Firestore read per ticket.
async function getBrandNames() {
  const cache = getRefCache("brands");
  if (Date.now() < cache.expiry && Array.isArray(cache.data)) {
    return cache.data.map(b => b.name || "").filter(Boolean);
  }
  try {
    const snap = await getDocs(collection(db, "brands"));
    cache.data = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    cache.expiry = Date.now() + cache.ttl;
    return cache.data.map(b => b.name || "").filter(Boolean);
  } catch {
    return [];
  }
}

// Extract + persist-ready brand for a product name (or null when unknown).
async function extractTicketBrand(productName) {
  const brandNames = await getBrandNames();
  return extractBrandFromNames(productName, brandNames);
}

app.post("/service/ticket", authenticate, authorize(["admin", "accountant", "staff", "service"]), async (req, res) => {
  try {
    const {
      type, linked_delivery_id,
      first_name, middle_name, last_name,
      customer_name: raw_customer_name,
      phone, alternate_phone, address,
      pincode, state, city, area, addr1, addr2,
      product_name, serial_number, description,
      purchase_date, in_stock
    } = req.body;

    if (!type || !["installation", "complaint"].includes(type))
      return res.status(400).json({ error: "Type must be 'installation' or 'complaint'" });
    if (type === "complaint" && !description?.trim())
      return res.status(400).json({ error: "Description required for complaints" });
    if (!phone && !req.body.storeId) return res.status(400).json({ error: "Phone required" });

    // Assemble customer name from parts if provided
    const customer_name = raw_customer_name ||
      [first_name, middle_name, last_name].filter(Boolean).map(s => s.trim()).join(" ");

    // Assemble address from parts if provided
    const full_address = address ||
      [addr1, addr2, area, city, state && pincode ? `${state} - ${pincode}` : (state || pincode)]
        .filter(Boolean).join(", ");

    // Check if delivery exists and get warranty expiry
    let warranty_expiry = null;
    if (linked_delivery_id) {
      const delivSnap = await getDoc(doc(db, "deliveries", linked_delivery_id));
      if (delivSnap.exists()) {
        const d = delivSnap.data();
        warranty_expiry = warrantyExpiry(product_name || d.product_name, d.delivered_timestamp);
      }
    }

    // Parse purchase_date if provided (YYYY-MM-DD string → Timestamp)
    let purchase_date_ts = null;
    if (purchase_date) {
      try { purchase_date_ts = Timestamp.fromDate(new Date(purchase_date + "T00:00:00+05:30")); } catch(err) { console.warn("Invalid purchase_date:", err.message); }
    }

    // Avoid duplicate installation tickets for same delivery
    // Checks ALL active statuses: new system (new/logged) + legacy (open/assigned/in_progress)
    if (type === "installation" && linked_delivery_id) {
      const dupSnap = await getDocs(query(
        collection(db, "service_tickets"),
        where("linked_delivery_id", "==", linked_delivery_id),
        where("type", "==", "installation"),
        where("status", "in", ["new", "logged", "open", "assigned", "in_progress"])
      ));
      if (!dupSnap.empty) {
        const existing = dupSnap.docs[0].data();
        const statusLabel = existing.status === "logged" ? "already logged" : "already open";
        return res.status(409).json({
          error: `An installation ticket for this delivery is ${statusLabel}`,
          ticket_id: dupSnap.docs[0].id,
          ticket_status: existing.status
        });
      }
    }

    // Duplicate guard applies to demo-installations only; complaints are
    // allowed to repeat (a customer can raise several in a week).
    let claim = null;
    if (type === "installation") {
      const dedupKey = [
        "manual", type,
        String(phone || "").replace(/\D/g, ""),
        String(customer_name || "").toLowerCase().replace(/\s+/g, " ").trim(),
        String(product_name || "").toUpperCase().replace(/\s+/g, " ").trim(),
        String(serial_number || "").toUpperCase().trim(),
        req.body.storeId || req.user.storeId || "",
      ].join(":");
      claim = await claimTicketSlot(dedupKey, 10 * 60 * 1000);
      if (claim.duplicate) {
        return res.status(409).json({
          error: "Duplicate ticket — an identical installation ticket was created moments ago",
          ticket_id: claim.ticket_id
        });
      }
    }

    // Auto-flag stock complaints (customer name = a Hariom store).
    // An explicitly checked "In Stock" box also stays true.
    const effectiveInStock = in_stock === true || isStockComplaint(type, customer_name);

    // Brand resolution for a stock complaint: the brand picked in the form
    // wins (that is the promoter who must follow it up), then a brand named
    // in the product, then the raiser's own brand.
    const requestedBrand = String(req.body.brand || "").trim().toUpperCase();
    const brand = effectiveInStock && requestedBrand
      ? requestedBrand
      : ((await extractTicketBrand(product_name)) ||
         (req.user.brand ? String(req.user.brand).toUpperCase() : null));

    const newTicket = {
      storeId:          req.body.storeId || req.user.storeId || "",
      type,
      status:             "open",
      in_stock:           effectiveInStock,
      brand:              brand,
      linked_delivery_id: linked_delivery_id || null,
      customer_name:      customer_name      || "",
      phone:              phone,
      alternate_phone:    alternate_phone     || "",
      address:            full_address        || "",
      product_name:       product_name        || "",
      serial_number:      serial_number       || "",
      description:        description         || "",
      created_by:         req.user.staff_id   || req.user.role,
      created_by_name:    req.user.name       || req.user.role,
      created_by_role:    req.user.role,
      raised_by_role:     req.user.role,
      assigned_to:        null,
      created_at:         Timestamp.now(),
      resolved_at:        null,
      warranty_expiry,
      purchase_date:      purchase_date_ts,
      is_auto_created:    false,
      source:             "manual",
      brand_tracking_number: null,
      brand_request_status:  null,
    };
    newTicket._search = computeSearchField(newTicket);
    newTicket._search_tokens = computeSearchTokens(newTicket);
    const docRef = await addDoc(collection(db, "service_tickets"), newTicket);
    linkTicketToClaim(claim, docRef.id);

    res.json({ success: true, id: docRef.id, brand, in_stock: effectiveInStock });
    broadcastRefresh({ type: "ticket" });
    invalidateServiceTicketsCache();

    // Push notification to service panel in background
    (async () => {
      try {
        const raiser = req.user.name || req.user.role;
        await sendServicePush(
          `🔧 New ${type === "installation" ? "Demo-Installation" : "Complaint"} Ticket`,
          `${customer_name || phone} — ${product_name || "Product"} — by ${raiser}`
        );
      } catch (e) { console.warn("[ticket push]", e.message); }
    })();

  } catch (err) {
    console.error("/service/ticket POST error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.put("/service/ticket/:id", authenticate, authorize(["admin", "service", "accountant", "staff"]), async (req, res) => {
  try {
    const refDoc   = doc(db, "service_tickets", req.params.id);
    const snap     = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Ticket not found" });
    const existing = snap.data();

    // Staff (promoters) manage their brand's STOCK complaints across stores
    // (log ticket no. / resolve / edit details / notes). For any other ticket
    // they may only log the brand tracking number on their own store's rows.
    const isStaff = req.user.role === "staff";
    const staffBrandMatches = !req.user.brand || !existing.brand ||
      String(existing.brand).toUpperCase() === String(req.user.brand).toUpperCase();
    const staffManagesStock = isStaff && existing.in_stock === true &&
      !!req.user.brand && staffBrandMatches;
    if (isStaff) {
      if (!staffBrandMatches) {
        return res.status(403).json({ error: "Ticket belongs to another brand" });
      }
      if (!staffManagesStock &&
          req.user.storeId && existing.storeId && existing.storeId !== req.user.storeId) {
        return res.status(403).json({ error: "Ticket belongs to another store" });
      }
      if (req.body.status !== undefined &&
          req.body.status !== "logged" &&
          !(staffManagesStock && req.body.status === "resolved")) {
        return res.status(403).json({ error: "Staff can only log or resolve a ticket" });
      }
      if (req.body.status === undefined && !staffManagesStock) {
        return res.status(403).json({ error: "Staff can only log a ticket" });
      }
      if (req.body.status === "logged" && !String(req.body.brand_tracking_number || "").trim()) {
        return res.status(400).json({ error: "Ticket number required" });
      }
    }

    const allowed = [
      "status", "assigned_to", "description", "notes",
      "brand_request_status", "brand_tracking_number",
      "customer_name", "phone", "alternate_phone", "address",
      "product_name", "serial_number", "purchase_date",
      "storeId", "in_stock", "brand"
    ];
    const updates = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });

    // Staff field whitelist: stock complaints allow the follow-up fields,
    // other tickets allow only the log action.
    if (isStaff) {
      const staffFields = staffManagesStock
        ? ["status", "brand_tracking_number", "description", "notes", "product_name", "serial_number"]
        : ["status", "brand_tracking_number"];
      Object.keys(updates).forEach(k => {
        if (!staffFields.includes(k)) delete updates[k];
      });
    }

    // Recompute brand whenever the product name changes (word-boundary match).
    if (!isStaff && req.body.product_name !== undefined) {
      updates.brand = await extractTicketBrand(req.body.product_name);
    } else if (staffManagesStock && req.body.product_name !== undefined) {
      const editedBrand = await extractTicketBrand(req.body.product_name);
      if (editedBrand) updates.brand = editedBrand;
    }

    // ── Recompute _search if name/phone fields changed ──
    const searchFields = ["customer_name", "phone", "alternate_phone"];
    if (searchFields.some(k => k in updates)) {
      const merged = { ...existing, ...updates };
      updates._search = computeSearchField(merged);
      updates._search_tokens = computeSearchTokens(merged);
    }

    // ── logged_at: set on first log AND updated on every re-log ──
    const isLogging = updates.status === "logged";
    if (isLogging) {
      updates.logged_at = Timestamp.now(); // always stamp — first log or re-log
    }

    const isResolving = updates.status === "resolved" && existing.status !== "resolved";
    if (isResolving) updates.resolved_at = Timestamp.now();

    // ── Tracking history: save old tracking number before overwriting ──
    if (req.body._append_tracking && updates.brand_tracking_number) {
      const history = Array.isArray(existing.tracking_history) ? [...existing.tracking_history] : [];
      if (existing.brand_tracking_number) {
        history.push({
          tracking_number: existing.brand_tracking_number,
          logged_at:       existing.logged_at?.toMillis?.() || existing.updated_at?.toMillis?.() || Date.now(),
          logged_by:       req.user.name || req.user.role
        });
      }
      updates.tracking_history = history;
    }

    await updateDoc(refDoc, { ...updates, updated_at: Timestamp.now() });
    res.json({ success: true });
    broadcastRefresh({ type: "ticket" });
    invalidateServiceTicketsCache();

    // Background push notifications
    (async () => {
      try {
        const ticket = { ...existing, ...updates };
        const label  = `${ticket.customer_name || ticket.phone} — ${ticket.product_name || ""}`.trim();

        // 1. Brand tracking reminder: if ticket moved to in_progress but no tracking number yet
        if (updates.status === "in_progress" && !ticket.brand_tracking_number) {
          await sendAccountantPush("⚠ Brand Tracking# Missing", `${label} — please raise with brand`);
          await sendServicePush("⚠ Brand Tracking# Needed", `Add tracking# for: ${label}`);
          // Also push to admin via accountant channel (admin sees accountant push)
        }

        // 2. On resolve — notify whoever raised the ticket
        if (isResolving) {
          const raiserRole = existing.raised_by_role || existing.created_by_role;
          const title = `✅ Ticket Resolved`;
          const body  = `${label} marked resolved`;

          if (raiserRole === "accountant" || raiserRole === "admin") {
            await sendAccountantPush(title, body);
          }
          if (raiserRole === "staff" && existing.created_by) {
            // Push to the specific staff member's token
            const staffSnap = await getDoc(doc(db, "staff_users", existing.created_by));
            if (staffSnap.exists()) {
              const { pushToken } = staffSnap.data();
              if (pushToken) {
                await sendPushToToken(pushToken, title, body,
                  doc(db, "staff_users", existing.created_by), "pushToken");
              }
            }
          }
          // Always notify service panel itself on resolve
          await sendServicePush(title, body);
        }
      } catch (bgErr) {
        console.warn("[ticket PUT push]", bgErr.message);
      }
    })();
  } catch (err) {
    console.error("/service/ticket/:id PUT error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   DUPLICATE REVIEW — keep or discard a flagged copy
   (created when Tally pushes a repeated demo-installation)
   ════════════════════════════════════════════════ */
app.post("/service/ticket/:id/keep-duplicate", authenticate, authorize(["admin", "service", "accountant"]), async (req, res) => {
  try {
    await updateDoc(doc(db, "service_tickets", req.params.id), {
      possible_duplicate:    false,
      duplicate_reviewed:    true,
      duplicate_reviewed_at: Timestamp.now(),
      duplicate_reviewed_by: req.user.name || req.user.role,
    });
    invalidateServiceTicketsCache();
    broadcastRefresh({ type: "ticket" });
    res.json({ success: true });
  } catch (err) {
    console.error("/service/ticket/:id/keep-duplicate error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/service/ticket/:id/discard-duplicate", authenticate, authorize(["admin", "service", "accountant"]), async (req, res) => {
  try {
    await deleteDoc(doc(db, "service_tickets", req.params.id));
    invalidateServiceTicketsCache();
    broadcastRefresh({ type: "ticket" });
    res.json({ success: true });
  } catch (err) {
    console.error("/service/ticket/:id/discard-duplicate error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   DELETE /service/ticket/:id  — service/admin only
   Requires reason in body. Only allowed while open.
   Sends push to admin+accountant on deletion.
════════════════════════════════════════════════ */
app.delete("/service/ticket/:id", authenticate, authorize(["admin", "service"]), async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason?.trim()) return res.status(400).json({ error: "Deletion reason required" });

    const refDoc = doc(db, "service_tickets", req.params.id);
    const snap   = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Ticket not found" });

    const t = snap.data();
    if (req.user.role !== "admin" && !["new", "open"].includes(t.status)) {
      return res.status(400).json({ error: "Only new tickets can be deleted." });
    }

    await deleteDoc(refDoc);
    const ticketLabel = `${t.customer_name || t.phone} — ${t.product_name || t.type}`;
    logActivity({ action: "delete_service_ticket", entityType: "service_ticket", entityId: req.params.id, label: ticketLabel, details: `Ticket deleted. Reason: ${(reason || "").trim()}`, req });
    res.json({ success: true });
    broadcastRefresh({ type: "ticket" });
    invalidateServiceTicketsCache();

    // Notify admin + accountant in background
    (async () => {
      try {
        const by    = req.user.name || req.user.role;
        await sendAccountantPush(
          `🗑 Ticket Deleted by ${by}`,
          `${label} — Reason: ${reason.trim()}`
        );
      } catch (e) { console.warn("[ticket delete push]", e.message); }
    })();
  } catch (err) {
    console.error("/service/ticket DELETE error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ticket-status?ids=id1,id2,id3  — lightweight status check for recent tickets
app.get("/api/ticket-status", authenticate, authorize(["admin", "staff", "service"]), async (req, res) => {
  try {
    const ids = (req.query.ids || "").split(",").map(s => s.trim()).filter(Boolean);
    if (!ids.length) return res.json({});
    const statuses = {};
    const promises = ids.map(async id => {
      try {
        const snap = await getDoc(doc(db, "service_tickets", id));
        if (snap.exists()) statuses[id] = snap.data().status || "unknown";
      } catch (_) {}
    });
    await Promise.all(promises);
    res.json(statuses);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


/* ════════════════════════════════════════════════
   LEGACY IMPORT ENDPOINTS — one-time use
   DELETE /service/legacy-wipe   — deletes all legacy imported tickets
   POST   /service/legacy-import — bulk imports tickets from Excel data
════════════════════════════════════════════════ */

// DELETE /service/legacy-wipe
app.delete("/service/legacy-wipe", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { confirm_phrase } = req.body;
    if (confirm_phrase !== "WIPE LEGACY DATA")
      return res.status(400).json({ error: "Send confirm_phrase: 'WIPE LEGACY DATA'" });

    const snap = await getDocs(query(
      collection(db, "service_tickets"),
      where("is_legacy_import", "==", true)
    ));

    if (snap.empty) return res.json({ deleted: 0, message: "No legacy imported tickets found" });

    const { writeBatch } = await import("firebase/firestore");
    const BATCH_SIZE = 400;
    let deleted = 0;
    const docs = snap.docs;
    for (let i = 0; i < docs.length; i += BATCH_SIZE) {
      const batch = writeBatch(db);
      docs.slice(i, i + BATCH_SIZE).forEach(d => batch.delete(d.ref));
      await batch.commit();
      deleted += docs.slice(i, i + BATCH_SIZE).length;
    }

    console.log("[legacy-wipe] Deleted " + deleted + " legacy tickets");
    res.json({ success: true, deleted });
  } catch (err) {
    console.error("/service/legacy-wipe error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /service/legacy-import
app.post("/service/legacy-import", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { tickets, confirm } = req.body;
    if (!confirm) return res.status(400).json({ error: "Send confirm: true" });
    if (!Array.isArray(tickets) || !tickets.length)
      return res.status(400).json({ error: "No tickets provided" });

    const { writeBatch } = await import("firebase/firestore");
    const BATCH_SIZE = 400;
    let imported = 0;
    const errors = [];

    const cleanPhone = (v) => {
      if (!v) return "";
      const s = String(v).replace(/\.0$/, "").replace(/\D/g, "");
      return s.slice(-10);
    };

    for (let i = 0; i < tickets.length; i += BATCH_SIZE) {
      const batch = writeBatch(db);
      const chunk = tickets.slice(i, i + BATCH_SIZE);

      for (const t of chunk) {
        try {
          const type         = t.request_type === "Demo & Installation" ? "installation" : "complaint";
          const brand        = (t.brand || "").trim();
          const model        = (t.model_number || "").trim();
          const product_name = [brand, model].filter(Boolean).join(" ");
          // Keep complaint number exactly as-is — different brands use different formats
          const tracking     = t.complaint_number ? String(t.complaint_number).trim() : "";
          const status       = tracking ? "logged" : "new";
          const description  = (t.description || "").trim() || "Imported from legacy register";

          let purchase_date_ts = null;
          if (t.purchase_date) {
            try { purchase_date_ts = Timestamp.fromDate(new Date(t.purchase_date + "T00:00:00+05:30")); } catch(err) { console.warn("Invalid purchase_date in import:", err.message); }
          }

          let created_at_ts = Timestamp.now();
          if (t.timestamp) {
            try { created_at_ts = Timestamp.fromDate(new Date(t.timestamp)); } catch(err) { console.warn("Invalid timestamp in import:", err.message); }
          }

          let warranty_expiry = null;
          if (purchase_date_ts) {
            const d = new Date(purchase_date_ts.seconds * 1000);
            d.setFullYear(d.getFullYear() + 1);
            warranty_expiry = Timestamp.fromDate(d);
          }

          const newRef = doc(collection(db, "service_tickets"));
          batch.set(newRef, {
            type,
            status,
            customer_name:         (t.customer_name || "").trim(),
            phone:                 cleanPhone(t.phone),
            alternate_phone:       cleanPhone(t.alternate_phone),
            address:               (t.address || "").trim(),
            product_name,
            serial_number:         "",
            description,
            brand_tracking_number: tracking || null,
            brand_request_status:  tracking ? "raised" : null,
            notes:                 (t.comment || "").trim() || "",
            purchase_date:         purchase_date_ts,
            warranty_expiry,
            created_at:            created_at_ts,
            logged_at:             null,       // null — we don't know when it was actually logged
            updated_at:            created_at_ts,
            tracking_history:      [],         // empty — no re-log history for legacy
            created_by:            "legacy_import",
            created_by_name:       "Legacy Import",
            created_by_role:       "admin",
            raised_by_role:        "admin",
            linked_delivery_id:    null,
            assigned_to:           null,
            resolved_at:           null,
            is_auto_created:       false,
            is_legacy_import:      true,
          });
          imported++;
        } catch (e) {
          errors.push({ row: i, error: e.message });
        }
      }
      await batch.commit();
    }

    console.log("[legacy-import] Imported " + imported + " tickets, " + errors.length + " errors");
    res.json({ success: true, imported, errors: errors.slice(0, 10) });
  } catch (err) {
    console.error("/service/legacy-import error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /service/legacy-import-cleanup
// Deletes the legacy_import.html file from the server filesystem after successful use
// Only removes that specific file — nothing else
app.delete("/service/legacy-import-cleanup", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { confirm_phrase } = req.body;
    if (confirm_phrase !== "DELETE IMPORT TOOL") {
      return res.status(400).json({ error: "Send confirm_phrase: 'DELETE IMPORT TOOL'" });
    }
    const fs   = await import("fs");
    const path = await import("path");
    const filePath = path.resolve("./legacy_import.html");

    if (!fs.existsSync(filePath)) {
      return res.json({ success: true, message: "File already gone" });
    }
    fs.unlinkSync(filePath);
    console.log("[legacy-cleanup] Deleted legacy_import.html from server");
    res.json({ success: true, message: "legacy_import.html deleted from server" });
  } catch (err) {
    console.error("/service/legacy-import-cleanup error:", err.message);
    res.status(500).json({ error: err.message });
  }
});


// Search across deliveries + tickets by phone or name
// Returns ticket matches plus past deliveries (delivered/failed) so the
// service panel can pull up customers from past orders.
app.get("/service/search", authenticate, authorize(["admin", "accountant", "service", "staff"]), async (req, res) => {
  try {
    const q = (req.query.q || "").trim();
    if (!q || q.length < 3) return res.status(400).json({ error: "Query must be at least 3 characters" });

    const qNorm = q.toUpperCase().trim();

    // Apply store filter unless the user is a service role
    const searchConstraints = [];
    if (req.user.role !== "service") {
      addStoreFilter(searchConstraints, req.user, undefined, req);
    }

    // Use _search_tokens array-contains for efficient indexed search (exact word/phone match)
    const tokenConstraints = [...searchConstraints, where("_search_tokens", "array-contains", qNorm), orderBy("created_at", "desc"), limit(30)];
    const ticketSnap = await getDocs(query(collection(db, "service_tickets"), ...tokenConstraints));

    const tickets = ticketSnap.docs.map(d => ({ id: d.id, ...d.data() }));

    // Past deliveries — delivered/failed orders matching the query on
    // customer name or phone (client-side filter on a bounded recent set).
    let pastDeliveries = [];
    try {
      const delConstraints = [...searchConstraints];
      if (qNorm.length >= 10 && /^\d+$/.test(qNorm)) {
        delConstraints.push(where("phone", "==", qNorm));
      } else {
        delConstraints.push(where("status", "in", ["delivered", "failed"]));
      }
      delConstraints.push(orderBy("created_timestamp", "desc"));
      delConstraints.push(limit(50));
      const delSnap = await getDocs(query(collection(db, "deliveries"), ...delConstraints));
      const lowerQ = q.toLowerCase();
      pastDeliveries = delSnap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(d =>
          (d.customer_name || "").toLowerCase().includes(lowerQ) ||
          (d.phone || "").includes(q) ||
          (d.product_name || "").toLowerCase().includes(lowerQ)
        )
        .slice(0, 20);
    } catch (e) {
      console.warn("[service/search] deliveries lookup skipped:", e.message);
    }

    res.json({ tickets, deliveries: pastDeliveries });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   BRANDS
   GET    /brands          — all roles
   POST   /brands          — admin only
   PUT    /brands/:id      — admin only
   DELETE /brands/:id      — admin only
════════════════════════════════════════════════ */
app.get("/brands", authenticate, authorize(["admin", "accountant", "service", "staff"]), async (req, res) => {
  try {
    const cache = getRefCache("brands");
    if (Date.now() < cache.expiry) return res.json(cache.data);
    const snap = await getDocs(collection(db, "brands"));
    const data = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    trackReads("brands", snap.docs.length);
    cache.data = data; cache.expiry = Date.now() + cache.ttl;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/brands", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { name, installation_method, form_url, whatsapp_number, call_number, message_template, notes } = req.body;
    if (!name) return res.status(400).json({ error: "Brand name required" });
    if (!installation_method || !["form", "whatsapp", "call"].includes(installation_method))
      return res.status(400).json({ error: "installation_method must be form/whatsapp/call" });

    const docRef = await addDoc(collection(db, "brands"), {
      name,
      installation_method,
      form_url:           form_url         || "",
      whatsapp_number:    whatsapp_number   || "",
      call_number:        call_number       || "",
      message_template:   message_template  || "",
      notes:              notes             || "",
      created_at:         Timestamp.now()
    });
    invalidateRefCache("brands");
    res.json({ success: true, id: docRef.id });
  } catch (err) {
    console.error("/brands POST error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.put("/brands/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const refDoc = doc(db, "brands", req.params.id);
    const snap   = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Brand not found" });
    const allowed = ["name", "installation_method", "form_url", "whatsapp_number", "call_number", "message_template", "notes"];
    const updates = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });
    await updateDoc(refDoc, updates);
    invalidateRefCache("brands");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/brands/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    await deleteDoc(doc(db, "brands", req.params.id));
    invalidateRefCache("brands");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   STORES / BRANCHES
   GET  /api/stores — list all stores (defined earlier, public — panels call it
                      before login, so do NOT declare a second GET here)
   POST /api/stores — add a store
   PUT /api/stores/:id — update a store
   DELETE /api/stores/:id — delete a store
   POST /api/stores/seed — seed default stores (admin only)
════════════════════════════════════════════════ */
app.post("/api/stores", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { key, name, address, phone, altPhone, lat, lng, radiusM } = req.body;
    if (!key || !name) return res.status(400).json({ error: "Store key and name required" });
    const docRef = await addDoc(collection(db, "stores"), {
      key: key.toLowerCase().trim(),
      name: name.trim(),
      address: address || "",
      phone: phone || "",
      altPhone: altPhone || "",
      lat: lat !== undefined ? Number(lat) : null,
      lng: lng !== undefined ? Number(lng) : null,
      radiusM: radiusM !== undefined ? Number(radiusM) : 150,
      created_at: Timestamp.now()
    });
    invalidateRefCache("stores");
    res.json({ success: true, id: docRef.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/stores/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const refDoc = doc(db, "stores", req.params.id);
    const snap = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Store not found" });
    const allowed = ["key", "name", "address", "phone", "altPhone", "lat", "lng", "radiusM"];
    const updates = {};
    allowed.forEach(k => {
      if (req.body[k] === undefined) return;
      updates[k] = (k === "lat" || k === "lng" || k === "radiusM") ? Number(req.body[k]) : req.body[k];
    });
    await updateDoc(refDoc, updates);
    invalidateRefCache("stores");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/stores/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    await deleteDoc(doc(db, "stores", req.params.id));
    invalidateRefCache("stores");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/stores/seed", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const defaults = [
      { key: "alandi",  name: "Alandi",  address: "Alandi Devachi, Datta Mandir Road, Near Cosmos Bank, Tal Khed Dist Pune 412105",  phone: "8177896218",  altPhone: "9822632095" },
      { key: "dhanore", name: "Dhanore", address: "Dhanore Phata, Markal Road, PCS Chawk, Near HP Petrol Pump, Tal Khed Dist Pune 412105", phone: "8177896218", altPhone: "9822632095" }
    ];
    const snap = await getDocs(collection(db, "stores"));
    if (snap.size > 0) return res.json({ success: true, message: "Stores already exist" });
    for (const s of defaults) {
      await addDoc(collection(db, "stores"), { ...s, created_at: Timestamp.now() });
    }
    invalidateRefCache("stores");
    res.json({ success: true, message: "Default stores seeded" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   GOOGLE PLACES STORE SEARCH
   GET /api/stores/search?q=<text>
   Returns matching Google Maps places (name, address, lat/lng)
   so the admin can fill store coordinates from the listing.
════════════════════════════════════════════════ */
app.get("/api/stores/search", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  const q = (req.query.q || "").toString().trim();
  if (!q) return res.json([]);
  try {
    const place = await searchPlace(q);
    if (!place) return res.json([]);
    res.json([{
      placeId: place.placeId,
      name: place.name,
      address: place.address,
      lat: place.latitude,
      lng: place.longitude
    }]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   ATTENDANCE HELPERS
   Haversine distance + store geofence check
════════════════════════════════════════════════ */
function haversineMeters(aLat, aLng, bLat, bLng) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const ATT_MAX_ACCURACY_M = 200; // reject GPS locks worse than ±200m outright

function isWithinStoreGeofence(store, lat, lng, accuracy) {
  if (!store || store.lat == null || store.lng == null) {
    return { ok: false, error: "Store location not configured by admin" };
  }
  const radius = Number(store.radiusM) || 150;
  const d = haversineMeters(Number(store.lat), Number(store.lng), Number(lat), Number(lng));
  const acc = accuracy != null ? Number(accuracy) : null;
  // Reject absurdly unreliable GPS locks outright — a ±200m+ circle says nothing about where the staff actually is.
  if (acc != null && acc > ATT_MAX_ACCURACY_M) {
    return { ok: false, error: `GPS accuracy too low (±${Math.round(acc)}m). Move to an open area and try again.` };
  }
  if (d <= radius) {
    // If the accuracy circle pokes outside the fence we can't be confident the staff is really inside.
    const lowConfidence = acc != null && (d + acc) > radius;
    return {
      ok: true,
      distanceM: Math.round(d),
      accuracy: acc,
      confidence: lowConfidence ? "low" : "high",
      lowConfidence,
      message: lowConfidence
        ? `Within fence but GPS is uncertain (±${Math.round(acc)}m). Distance ${Math.round(d)}m of ${radius}m.`
        : null
    };
  }
  return { ok: false, error: `You are ${Math.round(d)}m from the store (limit ${radius}m)` };
}

function attendanceDateIST(ts = new Date()) {
  return new Date(ts.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function attendanceHoursWorked(a) {
  if (!a || !a.checkIn || !a.checkOut) return null;
  const ms = a.checkOut.seconds ? a.checkOut.seconds * 1000 - a.checkIn.seconds * 1000 : a.checkOut - a.checkIn;
  return Math.max(0, Math.round(ms / 60000) / 60);
}

/* ════════════════════════════════════════════════
   ATTENDANCE — check-in / check-out / list
   POST /attendance/checkin   (multipart, photo required)
   POST /attendance/checkout  (multipart, photo optional)
   GET  /attendance           (admin/accountant, ?storeId&date&staffId)
   GET  /attendance/my        (staff, own history)
════════════════════════════════════════════════ */
app.post("/attendance/checkin", authenticate, upload.single("photo"), async (req, res) => {
  try {
    if (req.user.role !== "staff") return res.status(403).json({ error: "Staff only" });
    const staffId = req.user.staff_id;
    if (!staffId) return res.status(401).json({ error: "Staff ID missing from token" });

    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ error: "Valid lat/lng required" });
    }
    const accuracy = req.body.accuracy != null && req.body.accuracy !== "" ? Number(req.body.accuracy) : null;
    if (!req.file?.buffer) return res.status(400).json({ error: "Selfie photo required" });

    const storeId = req.user.storeId || "";
    const storeRef = doc(db, "stores", storeId);
    const storeSnap = await getDoc(storeRef);
    const store = storeSnap.exists() ? storeSnap.data() : null;

    const fence = isWithinStoreGeofence(store, lat, lng, accuracy);
    if (!fence.ok) return res.status(400).json({ error: fence.error });

    const date = attendanceDateIST();
    // One open check-in per staff per day
    const openQuery = await getDocs(query(
      collection(db, "attendance"),
      where("staffId", "==", staffId),
      where("date", "==", date),
      where("status", "==", "open"),
      limit(1)
    ));
    if (!openQuery.empty) {
      return res.status(400).json({ error: "You already have an open check-in today. Check out first." });
    }

    const storageRef = ref(storage, "attendance_selfies/checkin_" + staffId + "_" + Date.now());
    await uploadBytes(storageRef, req.file.buffer);
    const photoUrl = await getDownloadURL(storageRef);

    const docRef = await addDoc(collection(db, "attendance"), {
      staffId,
      staffName: req.user.name || "",
      storeId,
      storeName: store?.name || "",
      date,
      checkIn: Timestamp.now(),
      checkOut: null,
      checkInLocation: { lat, lng },
      checkOutLocation: null,
      checkInPhotoUrl: photoUrl,
      checkOutPhotoUrl: null,
      checkInAccuracy: Number.isFinite(accuracy) ? accuracy : null,
      checkInConfidence: fence.confidence || "high",
      status: "open"
    });
    res.json({
      success: true,
      attendanceId: docRef.id,
      distanceM: fence.distanceM,
      accuracy: fence.accuracy,
      confidence: fence.confidence,
      warning: fence.message || null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/attendance/checkout", authenticate, upload.single("photo"), async (req, res) => {
  try {
    if (req.user.role !== "staff") return res.status(403).json({ error: "Staff only" });
    const staffId = req.user.staff_id;
    if (!staffId) return res.status(401).json({ error: "Staff ID missing from token" });

    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ error: "Valid lat/lng required" });
    }
    const accuracy = req.body.accuracy != null && req.body.accuracy !== "" ? Number(req.body.accuracy) : null;

    // Find open check-in by id (preferred) or staffId+date
    let attRef = null;
    if (req.body.attendanceId) {
      const refDoc = doc(db, "attendance", req.body.attendanceId);
      const s = await getDoc(refDoc);
      if (s.exists() && s.data().staffId === staffId && s.data().status === "open") attRef = refDoc;
    }
    if (!attRef) {
      const date = attendanceDateIST();
      const q = await getDocs(query(
        collection(db, "attendance"),
        where("staffId", "==", staffId),
        where("date", "==", date),
        where("status", "==", "open"),
        limit(1)
      ));
      if (q.empty) return res.status(400).json({ error: "No open check-in found. Check in first." });
      attRef = doc(db, "attendance", q.docs[0].id);
    }

    // Validate checkout geofence (same store as check-in)
    const attSnap = await getDoc(attRef);
    const attData = attSnap.data();
    const storeId = attData?.storeId || req.user.storeId || "";
    const storeRef = doc(db, "stores", storeId);
    const storeSnap = await getDoc(storeRef);
    const store = storeSnap.exists() ? storeSnap.data() : null;

    const fence = isWithinStoreGeofence(store, lat, lng, accuracy);
    // Checkout geofence is advisory only — a staff member may legitimately clock out away from the store.
    const warning = fence.ok && fence.message ? fence.message : (!fence.ok ? `Note: checkout was ${Math.round(fence.distanceM || 0)}m from the store (limit ${store?.radiusM || 150}m).` : null);

    const updates = {
      checkOut: Timestamp.now(),
      checkOutLocation: { lat, lng },
      checkOutAccuracy: Number.isFinite(accuracy) ? accuracy : null,
      checkOutConfidence: fence.ok ? (fence.confidence || "high") : "low",
      status: "complete"
    };
    if (req.file?.buffer) {
      const storageRef = ref(storage, "attendance_selfies/checkout_" + staffId + "_" + Date.now());
      await uploadBytes(storageRef, req.file.buffer);
      updates.checkOutPhotoUrl = await getDownloadURL(storageRef);
    }
    await updateDoc(attRef, updates);

    const full = (await getDoc(attRef)).data();
    res.json({
      success: true,
      attendanceId: attRef.id,
      hoursWorked: attendanceHoursWorked(full),
      accuracy: fence.accuracy,
      confidence: fence.ok ? fence.confidence : "low",
      warning: warning || null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/attendance", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const date = req.query.date || attendanceDateIST();
    const conds = [where("date", "==", date)];
    if (req.query.storeId) conds.push(where("storeId", "==", req.query.storeId));
    if (req.query.staffId) conds.push(where("staffId", "==", req.query.staffId));
    const q = query(collection(db, "attendance"), ...conds);
    const snap = await getDocs(q);
    trackReads("attendance", snap.size);
    const items = snap.docs.map(d => {
      const a = { id: d.id, ...d.data() };
      a.hoursWorked = attendanceHoursWorked(a);
      return a;
    });
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/attendance/my", authenticate, async (req, res) => {
  try {
    if (req.user.role !== "staff") return res.status(403).json({ error: "Staff only" });
    const staffId = req.user.staff_id;
    const q = query(collection(db, "attendance"), where("staffId", "==", staffId), orderBy("checkIn", "desc"), limit(60));
    const snap = await getDocs(q);
    const items = snap.docs.map(d => {
      const a = { id: d.id, ...d.data() };
      a.hoursWorked = attendanceHoursWorked(a);
      return a;
    });
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   SELF-PICKUP CONFIRM
   POST /markSelfPickup/:id  (multipart/form-data)
   Fields: serial (if not set), photo
   Skips loaded step — marks directly as delivered.
   Only works on is_self_pickup === true deliveries.
════════════════════════════════════════════════ */
app.post("/markSelfPickup/:id", upload.fields([
  { name: "photo",          maxCount: 1 },
  { name: "photo_indoor",  maxCount: 1 },
  { name: "photo_outdoor",  maxCount: 1 }
]), offlineSyncAuth, async (req, res) => {
  try {
    const refDoc = doc(db, "deliveries", req.params.id);
    const snap   = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });

    const delivery = snap.data();
    const isPorter = delivery.delivery_mode === "porter";
    if (!delivery.is_self_pickup)        return res.status(400).json({ error: "Not a self-pickup delivery" });
    if (delivery.status === "delivered") {
      // Offline retry after the first sync already succeeded → treat as success.
      if (req.offlineSync) return res.json({ success: true, alreadyDelivered: true });
      return res.status(409).json({ error: "Already marked as delivered" });
    }
    if (delivery.status !== "pending" && delivery.status !== "booked")
      return res.status(400).json({ error: "Invalid status for self-pickup confirmation" });

    // Determine photo fields to require based on product type
    let indoorPhoto = req.files?.photo_indoor?.[0] || req.files?.photo?.[0];
    let outdoorPhoto = req.files?.photo_outdoor?.[0];
    const isAC = isACProduct(delivery.product_name);

    if (!isAC && !indoorPhoto) return res.status(400).json({ error: "Photo required" });
    if (isAC && (!indoorPhoto || !outdoorPhoto)) {
      return res.status(400).json({ error: "AC requires photos of both indoor and outdoor units" });
    }

    // Serial number — use existing if already set, otherwise require from body
    let finalSerial = delivery.product_serial_number;
    if (!finalSerial) {
      if (!req.body.serial) return res.status(400).json({ error: "Serial number required" });
      finalSerial = req.body.serial;
    }

    // Upload indoor (or primary) photo
    let photo_delivered_url = null;
    if (indoorPhoto) {
      const indoorRef = ref(storage, "delivery_proofs_delivered/" + Date.now() + (isPorter ? "_porter" : "_selfpickup") + "_indoor");
      await uploadBytes(indoorRef, indoorPhoto.buffer, { contentType: indoorPhoto.mimetype });
      photo_delivered_url = await getDownloadURL(indoorRef);
    }

    // Upload outdoor photo (AC only)
    let photo_delivered_outdoor_url = null;
    if (outdoorPhoto) {
      const outdoorRef = ref(storage, "delivery_proofs_delivered/" + Date.now() + (isPorter ? "_porter" : "_selfpickup") + "_outdoor");
      await uploadBytes(outdoorRef, outdoorPhoto.buffer, { contentType: outdoorPhoto.mimetype });
      photo_delivered_outdoor_url = await getDownloadURL(outdoorRef);
    }

    // Porter details can be filled at handover time even if left blank at creation
    const porterUpdates = isPorter ? {
      ...(["porter_invoice_number", "porter_vehicle_number", "porter_courier_name", "porter_phone"].reduce((acc, f) => {
        if (req.body[f]) acc[f] = req.body[f];
        return acc;
      }, {}))
    } : {};

    const deliveredUpdate = {
      status:                  "delivered",
      product_serial_number:   finalSerial,
      delivered_timestamp:     req.offlineSync ? actionTimestamp(req.body) : Timestamp.now(),
      photo_delivered_url:     photo_delivered_url,
      ...(photo_delivered_outdoor_url && { photo_delivered_outdoor_url }),
      pickup_confirmed_by:     req.body.confirmed_by || req.user?.name || "staff",
      pickup_confirmed_by_id:  req.user?.staff_id || req.user?.id || req.user?.driver_id || null,
      is_self_pickup:          true,
      ...porterUpdates
    };
    // Optional: driver confirmed a product name via OCR matching
    if (req.body.product_name && String(req.body.product_name).trim()) {
      deliveredUpdate.product_name = String(req.body.product_name).trim().toUpperCase();
    }
    // Optional: OCR metadata for the accountant's review popup (mirror /markLoaded)
    if (req.body.ocr_serial_candidates) {
      let cands = req.body.ocr_serial_candidates;
      if (typeof cands === "string") { try { cands = JSON.parse(cands); } catch { cands = []; } }
      if (Array.isArray(cands) && cands.length) {
        deliveredUpdate.ocr_serial_candidates = cands.map(c => String(c).trim()).filter(Boolean).slice(0, 10);
      }
    }
    if (req.body.ocr_match_percent) {
      const pct = parseInt(req.body.ocr_match_percent, 10);
      if (!isNaN(pct)) deliveredUpdate.ocr_match_percent = pct;
    }
    if (req.body.ocr_model_number && String(req.body.ocr_model_number).trim()) {
      deliveredUpdate.ocr_model_number = String(req.body.ocr_model_number).trim().toUpperCase();
    }

    await updateDoc(refDoc, deliveredUpdate);
    invalidateDeliveriesCache();

    res.json({ success: true });

    // Background: proof-stamp verdict, notifications + auto-ticket
    (async () => {
      try {
        await verifyAndStoreProofStamp({
          refDoc,
          deliveryId:  req.params.id,
          buffer:      (indoorPhoto || outdoorPhoto)?.buffer,
          formLat:     req.body?.lat,
          formLng:     req.body?.lng,
          rawFallback: req.body?.proof_stamp_raw,
          stage:       "delivered"
        });

        const freshSnap = await getDoc(refDoc);
        const d         = freshSnap.data();
        await sendAccountantPush(
          isPorter ? "📦 Porter Handover Confirmed" : "🏪 Self Pickup Confirmed",
          `${d.customer_name} - ${d.product_name}`
        );
        await autoCreateServiceTicket(d, refDoc.id);
      } catch (bgErr) {
        console.warn("[markSelfPickup] bg error:", bgErr.message);
      }
    })();
  } catch (err) {
    console.error("/markSelfPickup error:", err.message);
    res.status(500).json({ error: err.message });
  }
});



/* ════════════════════════════════════════════════
   TALLY PRODUCTS — ADD NEW PRODUCT
   POST /tally/products/add
   Appends a new name to the tally_products index doc.
   Used by staff/service when product not in list.
════════════════════════════════════════════════ */
app.post("/tally/products/add", authenticate, authorize(["admin","accountant","staff","service"]), async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: "Name required" });
    const clean = name.trim().toUpperCase();
    const ref   = doc(db, "tally_products", "index");
    const snap  = await getDoc(ref);
    const names = snap.exists() ? (snap.data().names || []) : [];
    if (names.map(n => n.toUpperCase()).includes(clean)) {
      return res.json({ success: true, already_exists: true });
    }
    const updated = [...names, name.trim()];
    await setDoc(ref, { names: updated, count: updated.length }, { merge: true });
    res.json({ success: true, added: name.trim() });
  } catch (err) {
    console.error("/tally/products/add error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   STAFF PERMISSIONS
   GET  /staff-permissions        — returns current settings doc
   PUT  /staff-permissions        — admin saves new settings
   Stored in settings/staff_permissions Firestore doc
════════════════════════════════════════════════ */
app.get("/staff-permissions", authenticate, authorize(["admin","staff"]), async (req, res) => {
  try {
    const snap = await getDoc(doc(db, "settings", "staff_permissions"));
    const defaults = {
      show_phone:          true,
      show_address:        true,
      show_serial:         true,
      show_driver:         false,
      show_freight:        false,
      show_invoice:        false,
      show_loaded_photo:   false,
      show_delivered_photo:true,
      show_warranty:       true,
      show_whatsapp_share: true,
      show_raise_ticket:   true,
    };
    res.json(snap.exists() ? { ...defaults, ...snap.data() } : defaults);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/staff-permissions", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    await setDoc(doc(db, "settings", "staff_permissions"), req.body, { merge: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   SERVICE PUSH TOKEN — save for service panel
   POST /saveServicePushToken
════════════════════════════════════════════════ */
app.post("/saveServicePushToken", authenticate, async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: "Token required" });
    await setDoc(doc(db, "settings", "service"), { pushToken: token }, { merge: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Push helper for service panel ── */
async function sendServicePush(title, body) {
  try {
    const snap = await getDoc(doc(db, "settings", "service"));
    if (!snap.exists()) return;
    const { pushToken } = snap.data();
    if (!pushToken) return;
    await sendPushToToken(pushToken, title, body, doc(db, "settings", "service"), "pushToken");
  } catch (err) {
    console.warn("sendServicePush error:", err.message);
  }
}

// ── Deterministic Reliance/JioMart parser ──
function parseRelianceInvoice(text) {
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);

  let invNo = "", invDate = "", vendor = "RELIANCE RETAIL LIMITED";
  for (const l of lines) {
    let m = l.match(/Tax Invoice No\s*:\s*(\S+?)(?:\s*Date|\s|$)/);
    if (m) invNo = m[1];
    m = l.match(/Date\s*:\s*(\d{2})-(\d{2})-(\d{4})/);
    if (m) invDate = `${m[3]}-${m[2]}-${m[1]}`;
  }

  const srIdx = lines.findIndex(l => l.includes("Sr.No."));
  if (srIdx === -1) return null;

  const discIdx = lines.findIndex((l, i) => i >= srIdx && l.includes("DiscountAmount"));
  if (discIdx === -1) return null;

  const totalIdx = lines.findIndex((l, i) => i > discIdx &&
    (l.includes("Total Amount") || l.includes("Tax Summary")));
  const dataEnd = totalIdx !== -1 ? totalIdx : lines.length;

  const dataLines = lines.slice(discIdx + 1, dataEnd);

  const slashIdxArr = [];
  for (let i = 0; i < dataLines.length; i++) {
    if (dataLines[i].includes("/")) slashIdxArr.push(i);
  }
  if (slashIdxArr.length === 0) return null;

  const skuMatch = text.match(/Total no\. of SKUs\s*:\s*(\d+)/);
  const expectedN = skuMatch ? parseInt(skuMatch[1], 10) : 0;

  function extractDescFromSlashLine(line) {
    const m = line.match(/\d+\s*\/\s*\d+([A-Za-z].*)/);
    return m ? m[1].trim() : "";
  }

  const IS_SERIAL = l => /^[A-Za-z0-9][A-Za-z0-9\-]{5,}$/.test(l) && !l.includes(" ") &&
    /[A-Za-z]/.test(l) && /\d/.test(l);

  const items = [];
  for (let s = 0; s < slashIdxArr.length; s++) {
    const slashIdx = slashIdxArr[s];
    const nextSlash = s + 1 < slashIdxArr.length ? slashIdxArr[s + 1] : dataLines.length;

    let blockStart = slashIdx;
    if (slashIdx > 0 && /^\d+$/.test(dataLines[slashIdx - 1])) {
      blockStart = slashIdx - 1;
    }
    let blockEnd = nextSlash;
    if (nextSlash > 0 && /^\d+$/.test(dataLines[nextSlash - 1])) {
      const pn = parseInt(dataLines[nextSlash - 1], 10);
      if (pn >= 1 && pn <= expectedN) blockEnd = nextSlash - 1;
    }
    if (items.length > 0) {
      const prevEnd = items[items.length - 1]._endIdx;
      if (prevEnd > blockStart) blockStart = prevEnd;
    }

    const chunk = dataLines.slice(blockStart, blockEnd);

    const rawSrParts = [];
    for (const l of chunk) {
      if (/^\d+$/.test(l) || l.includes("/") || /^\d{8,}$/.test(l)) {
        rawSrParts.push(l);
      } else break;
    }
    const srNoRaw = rawSrParts.join(" ");

    let descFromSlash = "";
    const slashLine = chunk.find(l => l.includes("/"));
    if (slashLine) descFromSlash = extractDescFromSlashLine(slashLine);

    let di = 0;
    while (di < chunk.length &&
           (/^\d+$/.test(chunk[di]) || chunk[di].includes("/") || /^\d{8,}$/.test(chunk[di]))) {
      di++;
    }

    const descLines = descFromSlash ? [descFromSlash] : [];
    let serialStr = "";
    let tailStr = "";
    let stage = descFromSlash ? "serial" : "desc";
    let inlineDesc = "";

    for (let scanIdx = di; scanIdx < chunk.length; scanIdx++) {
      let l = chunk[scanIdx];
      // Find the tail line.
      // Pure digits+commas: HSN is always at position 0 (no serial prefix).
      // With letters: scan backwards for HSN(8)+qty(1), rejecting any where
      //   the qty exceeds Total SKUs count (serial suffix bleeds into HSN).
      const commaVals = [...l.matchAll(/\d{1,3},\d{3}/g)];
      if (commaVals.length >= 1 || l.includes(",")) {
        if (/^[\d,]+$/.test(l)) {
          tailStr = l;
        } else {
          for (let i = l.length - 9; i >= 0; i--) {
            if (!/^\d{9}$/.test(l.slice(i, i + 9))) continue;
            if (l[i + 9] === ",") continue;
            if (expectedN > 0) {
              const qtyDigit = parseInt(l[i + 8], 10);
              if (qtyDigit > expectedN) continue;
            }
            inlineDesc = l.slice(0, i).trim();
            tailStr = l.slice(i);
            break;
          }
          if (!tailStr) tailStr = l;
        }
        break;
      }

      if (stage === "desc") {
        if (descLines.length > 0 && descLines[descLines.length - 1].endsWith("-")) {
          descLines[descLines.length - 1] = descLines[descLines.length - 1].replace(/-$/, "").trimEnd() + " " + l.trimStart();
          continue;
        }
        if (IS_SERIAL(l)) { serialStr = l; stage = "skip"; continue; }
        if (/^\d{4,}$/.test(l) && l.length < 12) { serialStr = l; stage = "skip"; continue; }
        descLines.push(l);
      } else if (stage === "serial") {
        if (IS_SERIAL(l)) { serialStr = l; stage = "skip"; continue; }
        if (!/^\d+$/.test(l) && !/^\d{8,}$/.test(l)) { descLines.push(l); }
      } else if (stage === "skip") {
        serialStr += l; continue;
      }
    }

    if (inlineDesc) {
      if (!serialStr) {
        serialStr = inlineDesc;
      } else {
        descLines.push(inlineDesc);
      }
    }
    if (!tailStr) {
      for (let i = chunk.length - 1; i >= 0; i--) {
        if (chunk[i].includes(",")) { tailStr = chunk[i]; break; }
      }
    }

    const description = descLines.join(" ").trim().replace(/\s+/g, " ");

    let qty = 1, unitPrice = 0, amount = 0, discount = 0;
    if (tailStr) {
      const hm = tailStr.match(/^(\d{8})(\d)/);
      if (hm) {
        qty = parseInt(hm[2], 10) || 1;
        const rest = tailStr.slice(hm[0].length);
        const commaVals = Array.from(rest.matchAll(/\d{1,3},\d{3}/g));
        if (commaVals.length >= 1) {
          const last = commaVals[commaVals.length - 1];
          amount = parseInt(last[0].replace(/,/g, ""), 10);
        }
        if (commaVals.length >= 2) {
          const slm = commaVals[commaVals.length - 2];
          unitPrice = parseInt(slm[0].replace(/,/g, ""), 10);
          const btwn = rest.slice(slm.index + slm[0].length,
            commaVals[commaVals.length - 1].index);
          discount = parseInt(btwn, 10) || 0;
        } else if (commaVals.length === 1) {
          unitPrice = amount;
        }
      }
    }

    items.push({
      description,
      serialNumbers: serialStr ? [serialStr] : [],
      qty,
      rate: Math.round((unitPrice / 1.18) * 100) / 100,
      amount, discount, gstRate: 18, srNoRaw, _endIdx: blockEnd
    });
  }

  const taxMatch = text.match(/Total Taxable Amount\s*:\s*([\d,]+\.?\d*)/);
  const totalTaxable = taxMatch ? parseFloat(taxMatch[1].replace(/,/g, "")) : null;
  const sameAmt = items.length > 0 && items.every(it => it.amount === items[0].amount);
  if (totalTaxable && sameAmt && items.length > 0) {
    const perItem = Math.round((totalTaxable / items.length) * 100) / 100;
    items.forEach(it => { it.rate = perItem; });
  }

  for (const it of items) { delete it._endIdx; delete it.amount; delete it.discount; }
  return { invoiceNumber: invNo, invoiceDate: invDate, vendorName: vendor, items };
}

const GROQ_EXTRACT_PROMPT = `You are a professional GST invoice data extractor for an Indian electronics retailer.
Output ONLY valid JSON — no markdown, no explanation.

EXTRACTION RULES:
1. invoiceNumber: the supplier's own invoice/bill number (e.g. KM/1576, H26-27/1126, SLS2700497)
2. invoiceDate: YYYY-MM-DD format
3. vendorName: the seller/supplier company name (NOT "Hariom Electronics" — that is the buyer)
4. items[]: one entry per LINE ITEM in the invoice table. Each item:
   - description: full product name/model as printed (e.g. "SURYA ACC 3B TRIO SS DT", "Samsung Refrigerator DC RR21H2H25BB/HL")
   - qty: numeric quantity (e.g. 4, 10, 2) — "nos", "pcs", "pc" are units not quantities
   - rate: base price per unit EXCLUDING GST. If only taxable amount shown, divide by qty.
           If discount applied, use the post-discount taxable rate.
           Taxable Amount / qty = rate.
   - gstRate: total GST % as integer (5, 12, 18, or 28). CGST 9% + SGST 9% = 18%.
   - hsnCode: the HSN/SAC code printed for this item (e.g. "85287217", "84182100"). String. Empty string if not visible.
   - serialNumbers: array of serial/IMEI numbers for this item. Can be listed below description,
     as bullet points, or handwritten. Each S/N is a separate string. Empty array if none.

COMMON MISTAKES TO AVOID:
- "rate" must be TAXABLE (ex-GST) value per unit, never the total row amount
- If invoice shows "Taxable Amount" column, that is qty×rate — divide by qty to get rate
- Discount % is already applied in taxable amount — do not re-apply it
- S/Nos on Novel/Samsung invoices are listed as "06274PAL400887" style codes under description
- Handwritten S/Nos (like on Nayan Electronics invoices) must also be captured
- GST rate 9%+9% = 18%, never "9"`;

async function extractWithGroqText(rawText) {
  const completion = await groq.chat.completions.create({
    messages: [
      { role: "system", content: GROQ_EXTRACT_PROMPT },
      { role: "user",   content: `Extract invoice data from this text and return JSON with keys: invoiceNumber, invoiceDate, vendorName, items[].

<INVOICE_TEXT>
${rawText}
</INVOICE_TEXT>` }
    ],
    model: "llama-3.3-70b-versatile",
    temperature: 0,
    response_format: { type: "json_object" }
  });
  const raw = completion.choices[0].message.content.replace(/```json/gi,"").replace(/```/g,"").trim();
  return JSON.parse(raw);
}

async function extractWithGroqVision(imageBuffer, mimeType) {
  const base64 = imageBuffer.toString("base64");
  const completion = await groq.chat.completions.create({
    messages: [
      { role: "system", content: GROQ_EXTRACT_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: "Extract invoice data from this invoice image and return JSON with keys: invoiceNumber, invoiceDate, vendorName, items[]." },
          { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64}` } }
        ]
      }
    ],
    model: "qwen/qwen3.6-27b",
    temperature: 0,
    max_tokens: 2048
  });
  let raw = completion.choices[0].message.content.replace(/```json/gi,"").replace(/```/g,"").trim();
  raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  return JSON.parse(raw);
}

app.post("/api/extract-invoice", authenticate, upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const { mimetype, originalname, buffer, size } = req.file;
    const isImage = mimetype.startsWith("image/");
    const isPdf   = mimetype === "application/pdf";

    console.log(`📄 Received: ${originalname} (${(size/1024).toFixed(0)} KB, ${mimetype})`);

    let result;

    if (isImage) {
      console.log("🖼️  Image invoice — sending to Groq vision (qwen)...");
      result = await extractWithGroqVision(buffer, mimetype);
      console.log(`✅ Vision: ${result.items?.length || 0} items from ${result.vendorName || "?"}`);

    } else if (isPdf) {
      const rawText = (await pdfParse(buffer)).text;

      if (!rawText || rawText.trim().length < 30) {
        return res.status(422).json({
          error: "This PDF appears to be a scanned image. Please take a photo and upload as JPG instead."
        });
      }

      if (rawText.includes("RELIANCE RETAIL LIMITED") && rawText.includes("Tax Invoice No")) {
        console.log("🏷️  Reliance PDF — using deterministic parser...");
        result = parseRelianceInvoice(rawText);
        if (!result || !result.items?.length) {
          console.warn("⚠️  Deterministic parser empty — falling back to Groq text");
          result = await extractWithGroqText(rawText);
        } else {
          console.log(`✅ Deterministic: ${result.items.length} items, invoice ${result.invoiceNumber}`);
        }
      } else {
        console.log("🧠 Non-Reliance PDF — sending to Groq text (llama-3.3)...");
        result = await extractWithGroqText(rawText);
        console.log(`✅ Groq text: ${result.items?.length || 0} items from ${result.vendorName || "?"}`);
      }

    } else {
      return res.status(415).json({ error: `Unsupported file type: ${mimetype}. Use PDF or JPG/PNG.` });
    }

    if (!result?.items?.length) {
      return res.status(422).json({ error: "Could not extract any line items from this invoice." });
    }

    res.json(result);

  } catch (error) {
    console.error("❌ Extraction Error:", error);
    res.status(500).json({ error: "Failed to parse invoice: " + error.message });
  }
});

/* ──────────────────────────────────────────────
   MODEL NUMBER EXTRACTION (List Maker)
   ────────────────────────────────────────────── */

async function extractModelsFromImage(base64, mimetype, prompt) {
  const completion = await groq.chat.completions.create({
    messages: [{
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: `data:${mimetype};base64,${base64}` } }
      ]
    }],
    model: "qwen/qwen3.6-27b",
    temperature: 0,
    max_tokens: 500
  });

  let raw = completion.choices[0].message.content
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  let result = [];
  try {
    result = JSON.parse(raw);
  } catch {
    const arrMatch = raw.match(/\[[\s\S]*?\]/);
    if (arrMatch) {
      try { result = JSON.parse(arrMatch[0]); } catch {}
    }
  }

  if (!Array.isArray(result)) {
    result = typeof result === "string" ? [result] : [];
  }

  return result.filter(m => m && typeof m === "string").map(m => m.trim());
}

app.post("/api/extract-models", authenticate, authorize(["admin", "accountant"]), upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No image uploaded" });

    const { mimetype, buffer } = req.file;

    if (!mimetype.startsWith("image/")) {
      return res.status(415).json({ error: "Only image files are supported (JPEG/PNG)" });
    }

    const base64 = buffer.toString("base64");

    // Primary extraction — tries brand + model
    const primaryPrompt = "You are extracting product info from an electronics product sticker or label image (e.g. BEE energy label, carton sticker). Return ONLY a JSON array of unique strings. Include the brand name before the model number if clearly visible (e.g. 'SAMSUNG UA75U8300HULXL', 'SONY K-65S25M2'). If brand is not visible, return just the model number (e.g. 'UA75U8300HULXL'). If none found, return []. No markdown, no explanation.";

    let modelNumbers = await extractModelsFromImage(base64, mimetype, primaryPrompt);

    // Retry with simpler prompt if empty
    if (!modelNumbers.length) {
      const fallbackPrompt = "Look at this electronics product sticker image. Find any product model numbers, codes, or identifiers shown. Return ONLY a JSON array of unique alphanumeric codes found. If none, return []. No markdown, no explanation.";
      modelNumbers = await extractModelsFromImage(base64, mimetype, fallbackPrompt);
    }

    res.json({ modelNumbers });

  } catch (error) {
    console.error("❌ Model extraction error:", error);
    res.status(500).json({ error: "Failed to extract model numbers: " + error.message });
  }
});

/* ──────────────────────────────────────────────
   LOADED-PHOTO OCR — MODEL + SERIAL + PRODUCT MATCH
   POST /api/loaded-ocr  (multipart: photo)
   Used by the driver app when a loaded photo (carton
   label / BEE sticker) is taken for a DO. Extracts the
   model number + serial number via Groq vision, then
   matches the model against the tally_products index
   + models master to suggest product names.
   ────────────────────────────────────────────── */

/* ──────────────────────────────────────────────
   LOCAL OCR — extract all text from a label photo
   using tesseract.js (WASM, no AI). Deterministic.
   Organizes the raw text into a model number +
   serial candidates with pattern rules, and returns
   the raw text as a fallback so the accountant can
   still see what was read.

   On-demand only: OCR runs exclusively when the
   accountant opens a specific DO popup and calls
   /verify-label/:id for that single delivery. The
   Tesseract worker is created per call and terminated
   immediately afterwards so the heavy WASM heap is
   never held between requests (Render 512 MB).
   ────────────────────────────────────────────── */

// Clean a token: strip surrounding noise, keep [A-Z0-9-/.]
function cleanToken(s) {
  return String(s)
    .replace(/[^A-Za-z0-9\-/.]/g, "")
    .replace(/^[\-/.]+|[\-/.]+$/g, "")
    .trim();
}

// Guess the model number from the raw text (first plausible product-code line).
function findModelNumber(lines, tokens) {
  // 1) Explicit "Model No / Model :" lines
  for (const l of lines) {
    const m = l.match(/(?:model\s*(?:no\.?|number)?\s*[:#]?\s*)([A-Z0-9][A-Z0-9\-]{4,})/i);
    if (m) return m[1].toUpperCase();
  }
  // 2) First token matching a typical product code: letters+digits, 5-24 chars
  for (const t of tokens) {
    if (/^[A-Z]{2,}\d{2,}[A-Z0-9\-]*$/i.test(t) && t.length <= 24) return t.toUpperCase();
  }
  // 3) Fallback: first long alphanumeric token
  for (const t of tokens) {
    if (/[A-Za-z]/.test(t) && /\d/.test(t) && t.length >= 6) return t.toUpperCase();
  }
  return null;
}

// Collect serial-like candidates from the raw text.
function findSerialCandidates(lines, tokens, modelNumber) {
  const out = new Set();
  const modelNorm = modelNumber ? modelNumber.replace(/[^A-Z0-9]/g, "").toUpperCase() : null;

  const consider = (t) => {
    if (!t) return;
    const c = cleanToken(t).toUpperCase();
    if (c.length < 8 || c.length > 40) return;
    // Must look serial-like: digits + letters, OR digits-only long codes.
    // Loose on punctuation (allows "2026-27/102108").
    if (!(/\d/.test(c) && /[A-Za-z]/.test(c)) && !/^\d{8,}$/.test(c)) return;
    // Exclude the model number itself and obvious noise
    if (modelNorm && c.replace(/[^A-Z0-9]/g, "") === modelNorm.replace(/[^A-Z0-9]/g, "")) return;
    if (/^(WWW|HTTP|HTTPS|BEE|QR|INR|RS|GST|PAN|S\/N|SERIAL)$/i.test(c)) return;
    out.add(c);
  };

  // 1) Explicit "S/N:" or "Serial No:" lines
  for (const l of lines) {
    const m = l.match(/(?:s\.?n\.?|serial\s*(?:no\.?|number)?)\s*[:#]?\s*([A-Z0-9\-/.]{8,})/i);
    if (m) consider(m[1]);
  }
  // 2) Every token that looks like a code
  for (const t of tokens) consider(t);

  return Array.from(out).slice(0, 10);
}

async function extractLabelLocal(base64, mimetype) {
  // Create a fresh worker per call. Terminated below so the WASM heap
  // is released as soon as OCR finishes (never held between requests).
  const worker = await createWorker("eng");
  try {
    const buf = Buffer.from(base64, "base64");

    // 1) Barcode decode — serials live in Code-128 on the label.
    //    EAN-13 (13 digits, starts 890) are product codes, NOT serials — drop them.
    let barcodes = [];
    try {
      barcodes = (await readBarcodes(buf)).map(r => r.text).filter(Boolean);
    } catch (e) {
      console.warn("[OCR] barcode decode failed:", e.message);
    }
    const serialCandidates = Array.from(new Set(
      barcodes.filter(b => {
        if (b.length < 8 || b.length > 40 || !/\d/.test(b)) return false;
        // EAN-13 product code: 13 digits, often starts with 890 (India)
        if (/^\d{13}$/.test(b) && /^890/.test(b)) return false;
        // Generic 13-digit numeric-only that looks like EAN/GTIN
        if (/^\d{13}$/.test(b)) return false;
        return true;
      })
    )).slice(0, 10);

    // 2) Preprocessed OCR for the model number (best-effort).
    let rawText = "";
    let modelNumber = null;
    try {
      const pre = await sharp(buf)
        .resize({ width: 2000, withoutEnlargement: true })
        .grayscale()
        .normalize()
        .jpeg({ quality: 85 })
        .toBuffer();
      const { data: { text } } = await worker.recognize(pre);
      rawText = (text || "").trim();
      const lines  = rawText.split("\n").map(l => l.trim()).filter(Boolean);
      const tokens = rawText.split(/[\s\n]+/).map(cleanToken).filter(Boolean);
      modelNumber = findModelNumber(lines, tokens);
    } catch (e) {
      console.warn("[OCR] tesseract failed:", e.message);
    }

    return { modelNumber, serialCandidates, rawText, barcodes };
  } finally {
    // Release the WASM memory immediately — critical on 512 MB Render.
    try { await worker.terminate(); } catch (_) {}
  }
}

/* ════════════════════════════════════════════════
   PROOF STAMP VERIFICATION
   The driver app burns a QR into every proof photo (stampProofPhoto in
   driver_interface.html) carrying:
       H1|<deliveryId>|<tsSec>|<lat>|<lng>|<acc>
   We decode it from the uploaded image and record a verdict on the delivery.
   This is integrity/consistency evidence, NOT cryptographic anti-forgery — the
   payload is produced by the client, so a determined driver could re-stamp.
   A missing, unreadable or mismatched stamp must NEVER reject a delivery; it
   only flags it for audit.
   ════════════════════════════════════════════════ */

const STAMP_PREFIX             = "H1|";
const STAMP_MAX_FUTURE_MS      = 24 * 60 * 60 * 1000;       // tolerate a day of clock skew
const STAMP_MAX_AGE_MS         = 30 * 24 * 60 * 60 * 1000;  // older than this is implausible
const STAMP_COORD_TOLERANCE_M  = 200;                       // stamp coords vs submitted coords

function parseStampPayload(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith(STAMP_PREFIX)) return null;
  const parts = trimmed.split("|");
  if (parts.length < 6) return null;

  const [, deliveryId, tsSec, lat, lng, acc] = parts;
  const num = v => {
    if (v === "-" || v === "" || v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const tsNum = Number(tsSec);
  return {
    version:    parts[0],
    deliveryId: deliveryId || null,
    tsMs:       Number.isFinite(tsNum) ? tsNum * 1000 : null,
    lat:        num(lat),
    lng:        num(lng),
    accM:       num(acc),
    raw:        trimmed
  };
}

/* Decode the burned-in QR from an uploaded image buffer. */
async function decodeProofStamp(buf) {
  if (!buf?.length) return null;
  try {
    const results = await readBarcodes(buf);
    for (const r of results) {
      const text = (r.text || "").trim();
      // Accept it if zxing calls it a QR code, or if it parses as our payload —
      // either signal alone is enough for a stamp we produced ourselves.
      if (r.format !== "QRCode" && !text.startsWith(STAMP_PREFIX)) continue;
      const parsed = parseStampPayload(text);
      if (parsed) return parsed;
    }
  } catch (err) {
    console.warn("[stamp] decode failed:", err.message);
  }
  return null;
}

/* Metres between two coordinates (equirectangular — accurate enough at this scale). */
function metresBetween(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1) * Math.cos(toRad((lat1 + lat2) / 2));
  return Math.sqrt(dLat * dLat + dLng * dLng) * R;
}

function buildStampVerdict(parsed, { deliveryId, formLat, formLng, fromImage }) {
  if (!parsed) {
    return {
      found:  false,
      status: "missing",
      reasons: ["no readable proof stamp in the photo"],
      checked_at: Timestamp.now()
    };
  }

  const reasons = [];
  const now     = Date.now();

  const matchesDelivery = parsed.deliveryId === String(deliveryId);
  if (!matchesDelivery) reasons.push("stamp delivery id does not match this delivery");

  let tsSane = false;
  if (parsed.tsMs != null) {
    const delta = now - parsed.tsMs;
    tsSane = delta > -STAMP_MAX_FUTURE_MS && delta < STAMP_MAX_AGE_MS;
    if (!tsSane) reasons.push("stamp timestamp is implausible");
  } else {
    reasons.push("stamp has no timestamp");
  }

  let coordsMatch = null;
  const fLat = Number(formLat), fLng = Number(formLng);
  if (parsed.lat != null && parsed.lng != null) {
    if (Number.isFinite(fLat) && Number.isFinite(fLng)) {
      const dist = metresBetween(fLat, fLng, parsed.lat, parsed.lng);
      coordsMatch = dist <= STAMP_COORD_TOLERANCE_M;
      if (!coordsMatch) {
        reasons.push(`stamp coordinates differ from the submitted ones by ${Math.round(dist)}m`);
      }
    }
  } else {
    reasons.push("stamp has no coordinates");
  }

  // A payload taken from the submitted form rather than read out of the image is
  // client-asserted, so it can never be "verified".
  if (!fromImage) {
    reasons.push("stamp QR could not be read from the photo — contents not verified against the image");
  }

  return {
    found:             true,
    raw:               parsed.raw,
    delivery_id:       parsed.deliveryId,
    ts:                parsed.tsMs != null ? Timestamp.fromMillis(parsed.tsMs) : null,
    lat:               parsed.lat,
    lng:               parsed.lng,
    accuracy_m:        parsed.accM,
    matches_delivery:  matchesDelivery,
    ts_sane:           tsSane,
    coords_match:      coordsMatch,
    status:            reasons.length ? "flagged" : "verified",
    reasons,
    checked_at:        Timestamp.now()
  };
}

/* Decode + persist the verdict. Called after the response has been sent, so it can
   never delay or fail a driver submission.
   `stage` maps to the proof photo being checked — "loaded" → photo_loaded_url,
   "delivered" → photo_delivered_url (also used by self-pickup), "failed" →
   failure_photo_url. Each stage gets its own field so a later stage cannot
   overwrite an earlier verdict; proof_stamp_status always reflects the latest. */
const STAMP_STAGES = ["loaded", "delivered", "failed"];

async function verifyAndStoreProofStamp({ refDoc, deliveryId, buffer, formLat, formLng, rawFallback, stage = "delivered" }) {
  try {
    let parsed    = await decodeProofStamp(buffer);
    let fromImage = !!parsed;

    // The client also sends the payload it burned in, so an unreadable (but still
    // present) stamp is graded on its contents instead of reported as missing.
    if (!parsed && rawFallback) parsed = parseStampPayload(String(rawFallback));

    const verdict = buildStampVerdict(parsed, { deliveryId, formLat, formLng, fromImage });
    const safeStage = STAMP_STAGES.includes(stage) ? stage : "delivered";

    await updateDoc(refDoc, {
      ["proof_stamp_" + safeStage]: verdict,
      proof_stamp_status: verdict.status,
      proof_stamp_stage:  safeStage
    });
    invalidateDeliveriesCache();
  } catch (err) {
    console.warn("[stamp] verification failed:", err.message);
  }
}

// ── NEW: POST /decode-barcode ──
// Accepts a PNG image buffer from the iOS/Android scanner render loop.
// Decodes barcodes using the zxing-wasm reader and applies format priority
// so CODE_128 / Data Matrix (serials) rank above EAN-13 / UPC (product codes).
app.post("/decode-barcode", authenticate, upload.single("image"), async (req, res) => {
  try {
    if (!req.file?.buffer) return res.status(400).json({ error: "No image uploaded" });
    const buf = req.file.buffer;
    let barcodes = [];
    try {
      barcodes = (await readBarcodes(buf)).map(r => r.text).filter(Boolean);
    } catch (e) {
      console.warn("[decode-barcode] barcode decode failed:", e.message);
    }
    const formatPriority = {
      "code_128":    0, "data_matrix": 1, "qr_code": 2,
      "code_39":     3, "ean_13":      4, "ean_8":      4,
      "upc_a":       4, "upc_e":       4, "itf":        5,
      "codabar":     5, "aztec":       5, "pdf417":    5
    };
    let best = null;
    let bestScore = 99;
    for (const b of barcodes) {
      let score = (formatPriority[b] ?? 99);
      if (/^\d{13}$/.test(b)) score += 10; // penalize pure 13-digit EAN/UPC product codes
      if (best === null || score < bestScore) {
        best = b; bestScore = score;
      }
    }
    // Collect other candidates sorted by priority
    const otherCandidates = barcodes
      .filter(b => b !== best)
      .map(b => ({
        value: b,
        priority: (formatPriority[b] ?? 99) + (/^\d{13}$/.test(b) ? 10 : 0)
      }))
      .sort((a, b) => a.priority - b.priority || b.value.length - a.value.length)
      .slice(0, 9);
    const primary = best || (barcodes.length > 0 ? barcodes[0] : null);
    res.json({ found: !!primary, value: primary || "", candidates: otherCandidates });
  } catch (err) {
    console.error("/decode-barcode error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

async function extractWithGroqLoadedPhoto(base64, mimetype, prompt) {
  const completion = await groq.chat.completions.create({
    messages: [{
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: `data:${mimetype};base64,${base64}` } }
      ]
    }],
    model: "qwen/qwen3.6-27b",
    temperature: 0,
    max_tokens: 500
  });

  let raw = completion.choices[0].message.content
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();
  raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return {
        modelNumber:      parsed.modelNumber  || parsed.model_number  || parsed.model || null,
        serialCandidates: Array.isArray(parsed.serialCandidates)
          ? parsed.serialCandidates
          : (parsed.serialNumber || parsed.serial_number || parsed.serial || parsed.serialNo
            ? [parsed.serialNumber || parsed.serial_number || parsed.serial || parsed.serialNo]
            : []),
      };
    }
  } catch {
    // non-JSON response — try to salvage with regex below
  }
  // Fallback: pull alphanumeric tokens if the model didn't return clean JSON
  const modelMatch = raw.match(/[A-Z][A-Z0-9\-]{5,19}/);
  const serialTokens = raw.match(/[A-Za-z0-9]{8,40}/g) || [];
  return {
    modelNumber: modelMatch ? modelMatch[0] : null,
    serialCandidates: Array.from(new Set(serialTokens)),
  };
}

// Rank product names from tally_products + models master against an extracted model number.
async function matchModelToProducts(modelNumber) {
  if (!modelNumber) return [];
  const needle = modelNumber.toUpperCase().replace(/[^A-Z0-9]/g, "");

  // Load tally product names + models master with a short TTL cache
  const tallyCache = getRefCache("ocr-tally-products", 5 * 60 * 1000);
  let tallyNames = [];
  if (Date.now() < tallyCache.expiry && tallyCache.data) {
    tallyNames = tallyCache.data;
  } else {
    try {
      const snap = await getDoc(doc(db, "tally_products", "index"));
      tallyNames = (snap.exists() ? (snap.data().names || []) : []);
      tallyCache.data = tallyNames;
      tallyCache.expiry = Date.now() + tallyCache.ttl;
    } catch { tallyNames = []; }
  }

  const modelsCache = getRefCache("ocr-models-master", 5 * 60 * 1000);
  let modelNames = [];
  if (Date.now() < modelsCache.expiry && modelsCache.data) {
    modelNames = modelsCache.data;
  } else {
    try {
      const snap = await getDocs(collection(db, "models"));
      modelNames = snap.docs.map(d => d.data().name || "").filter(Boolean);
      modelsCache.data = modelNames;
      modelsCache.expiry = Date.now() + modelsCache.ttl;
    } catch { modelNames = []; }
  }

  const allNames = Array.from(new Set([...tallyNames, ...modelNames]));

  const scored = [];
  for (const name of allNames) {
    if (!name) continue;
    const upper = name.toUpperCase();
    // Strip non-alphanumerics for a robust contains-check (handles "/", "-", spaces)
    const compact = upper.replace(/[^A-Z0-9]/g, "");
    if (!compact.includes(needle)) continue;

    // Prefer exact-token matches: "WW80TA046AB1" appearing as its own word
    const tokenMatch = new RegExp(`(?:^|[^A-Z0-9])${needle}(?:[^A-Z0-9]|$)`, "i").test(upper);
    scored.push({ productName: name, score: tokenMatch ? 1 : 0.9 });
  }

  scored.sort((a, b) => b.score - a.score || a.productName.length - b.productName.length);
  return scored.slice(0, 5);
}

app.post("/api/loaded-ocr", authenticate, upload.single("photo"), async (req, res) => {
  try {
    if (!req.file?.buffer) return res.status(400).json({ error: "No image uploaded" });
    const { mimetype, buffer } = req.file;
    if (!mimetype.startsWith("image/")) {
      return res.status(415).json({ error: "Only image files are supported (JPEG/PNG)" });
    }

    const base64 = buffer.toString("base64");

    const primaryPrompt = "You are looking at a photo of an electronics product carton label / BEE energy sticker / serial sticker. Extract the product MODEL NUMBER and ALL long alphanumeric SERIAL-LIKE STRINGS printed on it. Return ONLY JSON: {\"modelNumber\": string|null, \"serialCandidates\": string[]}. The model number looks like an alphanumeric code e.g. \"UA75U8300HULXL\", \"WW80TA046AB1\", \"HRD-618SS\". serialCandidates: every long string of letters+digits (usually 8-30 chars) that could be a serial number / S/N / IMEI — list ALL of them, do not pick just one. Exclude the model number itself, the brand name, and short words. If none, []. No markdown, no explanation.";

    let result = await extractWithGroqLoadedPhoto(base64, mimetype, primaryPrompt);

    // Retry with a simpler prompt if the model number is empty
    if (!result.modelNumber && (!result.serialCandidates || !result.serialCandidates.length)) {
      const fallbackPrompt = "This is a photo of an electronics carton/label. Return ONLY JSON: {\"modelNumber\": string|null, \"serialCandidates\": string[]}. Find the model number (alphanumeric product code) and ALL long serial-like strings. No markdown.";
      result = await extractWithGroqLoadedPhoto(base64, mimetype, fallbackPrompt);
    }

    // Normalize: uppercase model, strip obvious noise
    let modelNumber = result.modelNumber ? String(result.modelNumber).toUpperCase().trim() : null;
    if (modelNumber && modelNumber.length > 24) modelNumber = null;

    // All long-string candidates — dedupe, drop the model itself + noise
    const serialCandidates = Array.from(new Set(
      (Array.isArray(result.serialCandidates) ? result.serialCandidates : [])
        .map(s => String(s).trim())
        .filter(s => s.length >= 8 && s.length <= 40)
        .filter(s => /[A-Za-z]/.test(s) && /\d/.test(s)) // must mix letters + digits
    )).slice(0, 10);

    const matches = await matchModelToProducts(modelNumber);

    // Match% vs the DO's product name (if supplied) — token-overlap similarity
    let matchPercent = null;
    const doProduct = (req.body.product_name || "").toString().trim().toUpperCase();
    if (modelNumber && doProduct) {
      const modelCompact = modelNumber.replace(/[^A-Z0-9]/g, "");
      const productCompact = doProduct.replace(/[^A-Z0-9]/g, "");
      if (productCompact.includes(modelCompact)) {
        matchPercent = 100;
      } else {
        const modelTokens = new Set(modelCompact.match(/[A-Z0-9]{2,}/g) || []);
        let hit = 0;
        modelTokens.forEach(t => { if (productCompact.includes(t)) hit++; });
        matchPercent = modelTokens.size ? Math.round((hit / modelTokens.size) * 100) : 0;
      }
    }

    res.json({ modelNumber, serialCandidates, serialNumber: serialCandidates[0] || null, matches, matchPercent });

  } catch (error) {
    console.error("❌ Loaded-photo OCR error:", error);
    res.status(500).json({ error: "Failed to extract from photo: " + error.message });
  }
});

/* ──────────────────────────────────────────────
   ACCOUNTANT LABEL VERIFICATION
   POST /verify-label/:id  (no body — reads stored delivery photo)
   Runs ONLY when the accountant opens a specific DO popup and OCR
   is needed for that one delivery. The server pulls the stored
   loaded/handover photo from Storage, runs OCR extraction, persists
   the results (model, serial candidates, match%) on the delivery doc,
   and returns them for the accountant to review.

   Guards:
   - Per-delivery in-flight set: a second request for the same DO while
     one OCR is running returns the in-flight marker instead of starting
     a second OCR job. No unbounded queue.
   - Completed results are reused: if the delivery already has OCR
     results, the request returns them without re-running OCR, unless
     ?force=1 is sent (the explicit "Scan Again" action).
   ────────────────────────────────────────────── */

// Per-delivery in-flight guard. Bounded by the number of DOs whose
// popup is open — entries are deleted the moment OCR finishes.
const _ocrInFlight = new Set();

app.post("/verify-label/:id", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const deliveryId = req.params.id;
    const refDoc = doc(db, "deliveries", deliveryId);
    const snap = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });

    const delivery = snap.data();

    // Reuse completed OCR results unless the user explicitly asked to re-scan.
    if (req.query.force !== "1" && (delivery.ocr_model_number || delivery.ocr_match_percent != null)) {
      return res.json({
        modelNumber: delivery.ocr_model_number || null,
        serialCandidates: Array.isArray(delivery.ocr_serial_candidates) ? delivery.ocr_serial_candidates : [],
        serialNumber: (Array.isArray(delivery.ocr_serial_candidates) && delivery.ocr_serial_candidates[0]) || null,
        matches: [],
        matchPercent: delivery.ocr_match_percent != null ? delivery.ocr_match_percent : null,
        rawText: delivery.ocr_raw_text || "",
        barcodes: [],
        reused: true
      });
    }

    // Duplicate-request protection: never run two OCR jobs for the same DO.
    if (_ocrInFlight.has(deliveryId)) {
      return res.json({ inFlight: true, message: "OCR already running for this delivery" });
    }
    _ocrInFlight.add(deliveryId);

    try {
      const photoUrl = delivery.photo_loaded_url || delivery.photo_delivered_url;
      if (!photoUrl) return res.status(400).json({ error: "No photo on this delivery to verify" });

      // Download the stored photo
      const photoRes = await fetch(photoUrl);
      if (!photoRes.ok) return res.status(502).json({ error: "Failed to fetch stored photo" });
      const buf = photoRes.arrayBuffer ? Buffer.from(await photoRes.arrayBuffer()) : Buffer.from(await photoRes.buffer());
      const mimetype = photoRes.headers.get("content-type") || "image/jpeg";
      const base64 = buf.toString("base64");

      // Local OCR — deterministic, no AI. Extracts all text + organizes it.
      const { modelNumber, serialCandidates, rawText, barcodes } = await extractLabelLocal(base64, mimetype);

      const matches = await matchModelToProducts(modelNumber);

      let matchPercent = null;
      const doProduct = (delivery.product_name || "").toString().trim().toUpperCase();
      if (modelNumber && doProduct) {
        const modelCompact = modelNumber.replace(/[^A-Z0-9]/g, "");
        const productCompact = doProduct.replace(/[^A-Z0-9]/g, "");
        if (productCompact.includes(modelCompact)) {
          matchPercent = 100;
        } else {
          const modelTokens = new Set(modelCompact.match(/[A-Z0-9]{2,}/g) || []);
          let hit = 0;
          modelTokens.forEach(t => { if (productCompact.includes(t)) hit++; });
          matchPercent = modelTokens.size ? Math.round((hit / modelTokens.size) * 100) : 0;
        }
      }

      // Persist the verification result on the delivery for the accountant's review popup
      const update = {
        ocr_model_number: modelNumber,
        ocr_serial_candidates: serialCandidates,
        ocr_match_percent: matchPercent,
        ocr_raw_text: rawText
      };
      await updateDoc(refDoc, update);
      invalidateDeliveriesCache();

      res.json({ modelNumber, serialCandidates, serialNumber: serialCandidates[0] || null, matches, matchPercent, rawText, barcodes });
    } finally {
      _ocrInFlight.delete(deliveryId);
    }

  } catch (error) {
    console.error("❌ /verify-label error:", error);
    res.status(500).json({ error: "Failed to verify label: " + error.message });
  }
});

/* ──────────────────────────────────────────────
   PROOF STAMP RE-CHECK
   POST /verify-stamp/:id   (?force=1 to re-run)
   Re-decodes the burned-in stamp from the STORED photo. Needed for deliveries
   recorded before this feature existed, and to re-check a flagged proof. The
   verdict is persisted on the delivery either way.

   Guards mirror /verify-label: completed results are reused unless ?force=1, and
   a per-delivery in-flight set stops two decodes running for the same DO.
   ────────────────────────────────────────────── */
const _stampInFlight = new Set();

app.post("/verify-stamp/:id", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  const deliveryId = req.params.id;
  try {
    const refDoc = doc(db, "deliveries", deliveryId);
    const snap   = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Delivery not found" });

    const delivery = snap.data();

    // Which proof photo are we checking? Mirrors the stage mapping used on write.
    const stage = delivery.photo_delivered_url ? "delivered"
                : delivery.failure_photo_url  ? "failed"
                : "loaded";
    const stampField = "proof_stamp_" + stage;

    if (req.query.force !== "1" && delivery[stampField]?.status) {
      return res.json({ ...delivery[stampField], reused: true });
    }

    if (_stampInFlight.has(deliveryId)) {
      return res.json({ inFlight: true, message: "Stamp check already running for this delivery" });
    }
    _stampInFlight.add(deliveryId);

    try {
      const photoUrl = stage === "delivered" ? delivery.photo_delivered_url
                     : stage === "failed"    ? delivery.failure_photo_url
                     : delivery.photo_loaded_url;
      if (!photoUrl) return res.status(400).json({ error: "No photo on this delivery to check" });

      const photoRes = await fetch(photoUrl);
      if (!photoRes.ok) return res.status(502).json({ error: "Failed to fetch stored photo" });
      const buf = Buffer.from(
        photoRes.arrayBuffer ? await photoRes.arrayBuffer() : await photoRes.buffer()
      );

      const loc     = stage === "loaded" ? delivery.loaded_location : delivery.delivered_location;
      const parsed  = await decodeProofStamp(buf);
      const verdict = buildStampVerdict(parsed, {
        deliveryId,
        formLat:   loc?.lat,
        formLng:   loc?.lng,
        fromImage: !!parsed
      });

      await updateDoc(refDoc, {
        [stampField]: verdict,
        proof_stamp_status: verdict.status,
        proof_stamp_stage:  stage
      });
      invalidateDeliveriesCache();
      res.json(verdict);
    } finally {
      _stampInFlight.delete(deliveryId);
    }
  } catch (error) {
    console.error("❌ /verify-stamp error:", error);
    res.status(500).json({ error: "Failed to verify stamp: " + error.message });
  }
});

// Express async error handler
app.use((err, req, res, next) => {
  console.error("Unhandled Express error:", err);
  res.status(500).json({ error: "Internal server error" });
});

// Unhandled promise rejections — log but don't crash
process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Promise Rejection:", reason);
});

// Uncaught exceptions — log and gracefully exit (Render will restart)
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
  process.exit(1);
});


/* ════════════════════════════════════════════════
   STOCK MANAGEMENT SYSTEM
   Inventory tracking with serial numbers
═══════════════════════════════════════════════ */

function getCategory(productName) {
  if (!productName) return "OTHER";
  const n = productName.trim().toUpperCase();
  const parts = n.split(/\s+/);
  const twoWord = parts.length >= 2 ? parts[0] + ' ' + parts[1] : '';

  // Two-word categories take priority
  if (twoWord === 'D FREEZE')        return 'D FREEZE';
  if (twoWord === 'AIR FRYER')       return 'AIR FRYER';
  if (twoWord === 'TOWER FAN')       return 'TOWER FAN';
  if (twoWord === 'AIR COOLER')      return 'AIR COOLER';
  if (twoWord === 'AIR PURIFIER')    return 'AIR PURIFIER';
  if (twoWord === 'WASHING MACHINE') return 'WASHING MACHINE';
  if (twoWord === 'WATER PURIFIER')  return 'WATER PURIFIER';
  if (twoWord === 'WATER DISPENSER') return 'WATER DISPENSER';

  // Single-word first-token categories
  const cat = parts[0];
  const knownCats = new Set([
    'AC','REF','LED','WM','COOLER','C-FAN','HT','COOKTOP','E-GEYSER','MIXER',
    'IP','SM','STABILIZER','IC','P-FAN','R-HEATER','VC','VISI','WD','WP',
    'W-FAN','ATTAMAKER','CHIMNEY','LAPTOP','COOKER','GIFT','I-ROD','KETTLE',
    'MOBILE','NUTRI','OTG','PRINTER','SMARTWATCH','T-FAN','V-FAN','BATTERY',
    'TOWER','UTTAM','JUICER','IRON','FAN'
  ]);
  if (knownCats.has(cat)) return cat;
  return cat || 'OTHER';
}

function cleanProductName(name) {
  if (!name) return "";
  return name.replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").trim();
}

function extractQuantity(qtyStr) {
  if (!qtyStr) return 0;
  const match = String(qtyStr).match(/\d+/);
  return match ? parseInt(match[0]) : 0;
}

/**
 * Normalize product key for consistent matching across XML import,
 * inventory_serials, and inventory_products.
 * Removes parenthesized text like (INV), (1.5T), trims, lowercases.
 */
function normalizeProductKey(name) {
  if (!name) return "";
  return name
    .replace(/\s*\([^)]*\)\s*/g, " ")  // remove brackets content
    .replace(/\s+/g, " ")               // collapse whitespace
    .trim()
    .toLowerCase();
}

app.get("/sync-tally", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const tallyRes = await fetch("http://localhost:9000", {
      method: "POST",
      headers: { "Content-Type": "text/xml" },
      body: `<ENVELOPE><HEADER><TALLYREQUEST>Export Data</TALLYREQUEST></HEADER><BODY><EXPORTDATA><REQUESTDESC><REPORTNAME>Stock Summary</REPORTNAME><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES></REQUESTDESC></EXPORTDATA></BODY></ENVELOPE>`,
      signal: AbortSignal.timeout(10000)
    });

    const xmlText = await tallyRes.text();

    const products = [];
    const lines = xmlText.split("\n");

    for (const line of lines) {
      const nameMatch = line.match(/<DSPDISPNAME>([^<]+)<\/DSPDISPNAME>/);
      const qtyMatch = line.match(/<DSPCLQTY>([^<]+)<\/DSPCLQTY>/);

      if (nameMatch && qtyMatch) {
        const rawName = nameMatch[1].trim();
        const qty = extractQuantity(qtyMatch[1]);
        if (rawName && qty > 0) {
          const product = cleanProductName(rawName);
          products.push({
            product,
            tallyQty: qty,
            category: getCategory(product),
            lastSync: Timestamp.now()
          });
        }
      }
    }

    const uniqueProducts = {};
    products.forEach(p => {
      if (!uniqueProducts[p.product] || uniqueProducts[p.product].tallyQty < p.tallyQty) {
        uniqueProducts[p.product] = p;
      }
    });

    let count = 0;
    for (const [product, data] of Object.entries(uniqueProducts)) {
      await setDoc(doc(db, "inventory_products", product.replace(/[^a-zA-Z0-9]/g, "_")), data, { merge: true });
      count++;
    }

    await setDoc(doc(db, "system_config", "sync"), {
      lastSync: Timestamp.now(),
      productCount: count
    }, { merge: true });

    res.json({ success: true, count, synced: Object.keys(uniqueProducts).length });
  } catch (err) {
    console.error("/sync-tally error:", err.message);
    res.status(503).json({
      error: "Tally not reachable",
      hint: "Make sure Tally is running on localhost:9000"
    });
  }
});

app.post("/add-serial", authenticate, async (req, res) => {
  try {
    const { serials, product, location } = req.body;

    if (!serials || !Array.isArray(serials) || serials.length === 0) {
      return res.status(400).json({ error: "Serials array required" });
    }
    if (!product) return res.status(400).json({ error: "Product name required" });
    
    let validLocations = ["warehouse", "display", "in_transit", "delivered"];
    const locSnap = await getDocs(collection(db, "inventory_locations"));
    if (!locSnap.empty) {
      validLocations = locSnap.docs.map(d => d.data().name);
    }
    if (!validLocations.includes(location)) {
      return res.status(400).json({ error: "Valid location required" });
    }

    const category = getCategory(product);
    let saved = 0;
    const duplicateSerials = [];
    const errors = [];

    for (const serial of serials) {
      const cleanSerial = String(serial).trim();
      if (!cleanSerial) continue;

      const existing = await getDocs(query(
        collection(db, "inventory_serials"),
        where("serial", "==", cleanSerial)
      ));

      if (!existing.empty) {
        duplicateSerials.push(cleanSerial);
        continue;
      }

      try {
        await addDoc(collection(db, "inventory_serials"), {
          serial: cleanSerial,
          product: cleanProductName(product),
          category,
          location,
          status: "available",
          deliveryId: null,
          customer: null,
          createdAt: Timestamp.now()
        });
        saved++;
      } catch (e) {
        errors.push({ serial: cleanSerial, error: e.message });
      }
    }

    res.json({ saved, duplicates: duplicateSerials, errors: errors.length > 0 ? errors : undefined });
  } catch (err) {
    console.error("/add-serial error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/transfer-serial", authenticate, async (req, res) => {
  try {
    const { serials, location } = req.body;

    if (!serials || !Array.isArray(serials) || serials.length === 0) {
      return res.status(400).json({ error: "Serials array required" });
    }
    
    let validLocations = ["warehouse", "display", "in_transit", "delivered"];
    const locSnap = await getDocs(collection(db, "inventory_locations"));
    if (!locSnap.empty) {
      validLocations = locSnap.docs.map(d => d.data().name);
    }
    if (!validLocations.includes(location)) {
      return res.status(400).json({ error: "Valid location required" });
    }

    let transferred = 0;
    const errors = [];
    const notAvailable = [];

    for (const serial of serials) {
      const cleanSerial = String(serial).trim();
      if (!cleanSerial) continue;

      const snap = await getDocs(query(
        collection(db, "inventory_serials"),
        where("serial", "==", cleanSerial)
      ));

      if (snap.empty) {
        errors.push({ serial: cleanSerial, error: "Not found" });
        continue;
      }

      const currentStatus = snap.docs[0].data().status;
      if (currentStatus !== "available") {
        notAvailable.push(cleanSerial);
        continue;
      }

      try {
        await updateDoc(doc(db, "inventory_serials", snap.docs[0].id), {
          location,
          updatedAt: Timestamp.now()
        });
        transferred++;
      } catch (e) {
        errors.push({ serial: cleanSerial, error: e.message });
      }
    }

    res.json({ 
      transferred, 
      notAvailable,
      errors: errors.length > 0 ? errors : undefined 
    });
  } catch (err) {
    console.error("/transfer-serial error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/inventory", authenticate, async (req, res) => {
  try {
    const snapshot = await getDocs(collection(db, "inventory_serials"));
    trackReads("inventory", snapshot.docs.length);
    const serials = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    res.json(serials);
  } catch (err) {
    console.error("/inventory error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   GET /inventory/stock-summary
   Returns available unit count per product name.
   Used by accountant dropdown to show "PRODUCT — (qty)".
   Only counts serials with status "available".
════════════════════════════════════════════════ */
app.get("/inventory/stock-summary", authenticate, async (req, res) => {
  try {
    const snapshot = await getDocs(
      query(collection(db, "inventory_serials"), where("status", "==", "available"))
    );
    const summary = {};
    snapshot.docs.forEach(d => {
      const product = d.data().product;
      if (product) summary[product] = (summary[product] || 0) + 1;
    });
    res.json(summary); // { "REF HAIER HRF-618SS": 3, "WM SAMSUNG ...": 1, ... }
  } catch (err) {
    console.error("/inventory/stock-summary error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/inventory/anomalies", authenticate, async (req, res) => {
  try {
    const [serialsSnap, productsSnap] = await Promise.all([
      getDocs(collection(db, "inventory_serials")),
      getDocs(collection(db, "inventory_products"))
    ]);

    const serials = serialsSnap.docs.map(d => d.data());
    const products = productsSnap.docs.map(d => d.data());

    const byProduct = {};
    serials.forEach(s => {
      const p = s.product || "UNKNOWN";
      if (!byProduct[p]) byProduct[p] = 0;
      byProduct[p]++;
    });

    const missing = [];
    const extra = [];
    const mismatch = [];
    const oversold = [];

    products.forEach(p => {
      const productName = p.product || "UNKNOWN";
      const tallyQty = p.tallyQty || 0;
      const systemQty = byProduct[productName] || 0;

      if (tallyQty < 0) {
        oversold.push({ product: productName, tallyQty, systemQty });
      } else if (systemQty === 0 && tallyQty > 0) {
        missing.push({ product: productName, tallyQty, systemQty });
      } else if (systemQty > tallyQty) {
        extra.push({ product: productName, tallyQty, systemQty });
      } else if (systemQty < tallyQty) {
        missing.push({ product: productName, tallyQty, systemQty });
      } else if (systemQty !== tallyQty) {
        mismatch.push({ product: productName, tallyQty, systemQty });
      }
    });

    Object.keys(byProduct).forEach(productName => {
      const exists = products.some(p => p.product === productName);
      if (!exists) {
        extra.push({ product: productName, tallyQty: 0, systemQty: byProduct[productName] });
      }
    });

    res.json({ missing, extra, mismatch, oversold });
  } catch (err) {
    console.error("/inventory/anomalies error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/inventory/locations", authenticate, async (req, res) => {
  try {
    const snap = await getDocs(collection(db, "inventory_locations"));
    const locations = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    if (locations.length === 0) {
      const defaults = [
        { name: "Warehouse" },
        { name: "Display" }
      ];
      for (const loc of defaults) {
        await addDoc(collection(db, "inventory_locations"), loc);
      }
      return res.json(defaults);
    }
    res.json(locations);
  } catch (err) {
    console.error("/inventory/locations error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/inventory/locations", authenticate, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: "Location name required" });
    
    const snap = await getDocs(query(
      collection(db, "inventory_locations"),
      where("name", "==", name.trim())
    ));
    if (!snap.empty) return res.status(409).json({ error: "Location already exists" });

    const docRef = await addDoc(collection(db, "inventory_locations"), { name: name.trim() });
    res.json({ success: true, id: docRef.id });
  } catch (err) {
    console.error("/inventory/locations POST error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/inventory/locations/:id", authenticate, async (req, res) => {
  try {
    await deleteDoc(doc(db, "inventory_locations", req.params.id));
    res.json({ success: true });
  } catch (err) {
    console.error("/inventory/locations DELETE error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/inventory/sync-settings", async (req, res) => {
  try {
    const snap = await getDoc(doc(db, "system_config", "sync"));
    const data = snap.exists() ? snap.data() : {};
    res.json({
      autoSync: data.autoSync || false,
      lastSync: data.lastSync?.toDate?.() || null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/inventory/sync-settings", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const { autoSync } = req.body;
    await setDoc(doc(db, "system_config", "sync"), {
      autoSync: !!autoSync,
      updatedAt: Timestamp.now()
    }, { merge: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/assign-serial-to-delivery", async (req, res) => {
  try {
    const { serial, deliveryId, customer } = req.body;

    if (!serial) return res.status(400).json({ error: "Serial required" });

    const snap = await getDocs(query(
      collection(db, "inventory_serials"),
      where("serial", "==", serial.trim())
    ));

    if (snap.empty) {
      return res.status(404).json({ error: "Serial not found in inventory" });
    }

    const updates = {
      status: "assigned",
      deliveryId: deliveryId || null,
      customer: customer || null,
      updatedAt: Timestamp.now()
    };

    await updateDoc(doc(db, "inventory_serials", snap.docs[0].id), updates);
    res.json({ success: true });
  } catch (err) {
    console.error("/assign-serial-to-delivery error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/update-serial-status", async (req, res) => {
  try {
    const { serial, status, location, customer } = req.body;

    if (!serial) return res.status(400).json({ error: "Serial required" });

    const snap = await getDocs(query(
      collection(db, "inventory_serials"),
      where("serial", "==", serial.trim())
    ));

    if (snap.empty) {
      return res.status(404).json({ error: "Serial not found in inventory" });
    }

    const updates = {};
    if (status) updates.status = status;
    if (location) updates.location = location;
    if (customer !== undefined) updates.customer = customer;
    updates.updatedAt = Timestamp.now();

    await updateDoc(doc(db, "inventory_serials", snap.docs[0].id), updates);
    res.json({ success: true });
  } catch (err) {
    console.error("/update-serial-status error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/parse-tally-xml", async (req, res) => {
  try {
    let xml = req.body?.xml;
    if (!xml || typeof xml !== "string" || !xml.trim()) {
      return res.status(400).json({ error: "XML content required" });
    }

    // Strip UTF-16 BOM (\uFEFF) if the browser passed it through
    xml = xml.replace(/^\uFEFF/, "");

    const products = [];
    const skipped = [];

    // Parse block-by-block: each product is a DSPACCNAME block followed by DSPSTKINFO.
    const blockRegex = /<DSPACCNAME>[\s\S]*?<DSPDISPNAME>([^<]+)<\/DSPDISPNAME>[\s\S]*?<\/DSPACCNAME>\s*<DSPSTKINFO>[\s\S]*?<DSPCLQTY>([^<]*)<\/DSPCLQTY>[\s\S]*?<\/DSPSTKINFO>/g;

    let match;
    while ((match = blockRegex.exec(xml)) !== null) {
      const rawName = match[1].trim();
      const qty = extractQuantity(match[2]);
      if (!rawName) {
        skipped.push({ name: "(empty)", reason: "Empty product name" });
        continue;
      }
      if (qty <= 0) {
        skipped.push({ name: rawName, reason: "Zero or negative quantity" });
        continue;
      }
      const cleaned = cleanProductName(rawName);
      products.push({ product: cleaned, originalXmlName: rawName, tallyQty: qty, category: getCategory(cleaned) });
    }

    // Fallback to parallel array approach if block regex matched nothing
    if (products.length === 0) {
      const nameRegex = /<DSPDISPNAME>([^<]+)<\/DSPDISPNAME>/g;
      const qtyRegex  = /<DSPCLQTY>([^<]*)<\/DSPCLQTY>/g;
      const names = [], qtys = [];
      let nm, qm;
      while ((nm = nameRegex.exec(xml)) !== null) names.push(nm[1].trim());
      while ((qm = qtyRegex.exec(xml))  !== null) qtys.push(extractQuantity(qm[1]));
      const minLen = Math.min(names.length, qtys.length);
      for (let i = 0; i < minLen; i++) {
        if (!names[i]) {
          skipped.push({ name: "(empty)", reason: "Empty product name" });
          continue;
        }
        if (qtys[i] <= 0) {
          skipped.push({ name: names[i], reason: "Zero or negative quantity" });
          continue;
        }
        const cleaned = cleanProductName(names[i]);
        products.push({ product: cleaned, originalXmlName: names[i], tallyQty: qtys[i], category: getCategory(cleaned) });
      }
    }

    if (products.length === 0) {
      return res.json({ products: [], skipped });
    }

    // Deduplicate XML products by normalized key — sum quantities for duplicates
    const deduped = {};
    for (const p of products) {
      const nk = normalizeProductKey(p.product);
      if (deduped[nk]) {
        deduped[nk].tallyQty += p.tallyQty;
      } else {
        deduped[nk] = { ...p, normalizedKey: nk };
      }
    }
    const dedupedList = Object.values(deduped);

    // Build serial counts by normalized product key
    const serialsSnap = await getDocs(collection(db, "inventory_serials"));
    const serialsByNormKey = {};
    serialsSnap.docs.forEach(d => {
      const data = d.data();
      const nk = normalizeProductKey(data.product || "UNKNOWN");
      serialsByNormKey[nk] = (serialsByNormKey[nk] || 0) + 1;
    });

    const result = dedupedList.map(p => {
      const nk = normalizeProductKey(p.product);
      const existing = serialsByNormKey[nk] || 0;
      return {
        product:      p.product,
        originalXmlName: p.originalXmlName,
        category:     p.category,
        tallyQty:     p.tallyQty,
        alreadyAdded: existing,
        missing:      Math.max(0, p.tallyQty - existing)
      };
    });

    res.json({ products: result, skipped, totalXmlProducts: result.length });
  } catch (err) {
    console.error("/parse-tally-xml error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   XML IMPORT — Update inventory_products with tally quantities
   XML does NOT contain serial numbers — do NOT auto-generate serials.
   This endpoint only creates/updates inventory_products records.
════════════════════════════════════════════════ */
app.post("/import-xml-stock", async (req, res) => {
  try {
    const { products, location, mode } = req.body;

    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: "products array required" });
    }

    let totalProcessed = 0;
    let totalUpdated = 0;
    let totalSkipped = 0;
    const productResults = [];
    const skippedItems = [];

    // Fresh serial counts by normalized key
    const serialsSnap = await getDocs(collection(db, "inventory_serials"));
    const serialsByNormKey = {};
    serialsSnap.docs.forEach(d => {
      const data = d.data();
      const nk = normalizeProductKey(data.product || "UNKNOWN");
      serialsByNormKey[nk] = (serialsByNormKey[nk] || 0) + 1;
    });

    for (const p of products) {
      totalProcessed++;
      const productName = cleanProductName(p.product || "");
      if (!productName) {
        totalSkipped++;
        skippedItems.push({ product: p.product || "(empty)", reason: "Invalid product name" });
        continue;
      }

      const nk = normalizeProductKey(productName);
      const tallyQty = parseInt(p.tallyQty) || 0;
      const existingSerials = serialsByNormKey[nk] || 0;
      const missing = Math.max(0, tallyQty - existingSerials);

      // In "missing" or "select" mode, skip products with no missing units
      if ((mode === "missing" || mode === "select") && missing === 0) {
        totalSkipped++;
        skippedItems.push({ product: productName, reason: "No missing units (already complete)" });
        continue;
      }

      const category = getCategory(productName);
      const docId = productName.replace(/[^a-zA-Z0-9]/g, "_");

      // Create/update the inventory_products document with tally data
      await setDoc(doc(db, "inventory_products", docId), {
        product: productName,
        originalName: p.originalXmlName || productName,
        normalizedKey: nk,
        category,
        tallyQty,
        systemQty: existingSerials,
        missing,
        lastImport: Timestamp.now()
      }, { merge: true });

      totalUpdated++;
      productResults.push({
        product: productName,
        tallyQty,
        systemQty: existingSerials,
        missing,
        status: missing > 0 ? "needs_serials" : "complete"
      });
    }

    // Also ensure products are in the tally_products index
    const tallyRef = doc(db, "tally_products", "index");
    const tallySnap = await getDoc(tallyRef);
    const existingNames = tallySnap.exists() ? (tallySnap.data().names || []) : [];
    const existingNormSet = new Set(existingNames.map(n => normalizeProductKey(n)));

    const newNames = productResults
      .map(p => p.product)
      .filter(name => !existingNormSet.has(normalizeProductKey(name)));

    if (newNames.length > 0) {
      const merged = [...existingNames, ...newNames].sort((a, b) =>
        a.toUpperCase().localeCompare(b.toUpperCase())
      );
      await setDoc(tallyRef, { names: merged, count: merged.length }, { merge: true });
    }

    res.json({
      ok: true,
      totalProcessed,
      totalUpdated,
      totalSkipped,
      skippedItems,
      products: productResults,
      // XML does not contain serials — no serials were generated
      totalSaved: 0,
      message: "Tally quantities imported. Scan serials manually to add inventory."
    });
  } catch (err) {
    console.error("/import-xml-stock error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   PRODUCT NAME MAPPING
   PUT  /inventory/products/:docId/rename
   GET  /inventory/product-names
════════════════════════════════════════════════ */
app.put("/inventory/products/:docId/rename", async (req, res) => {
  try {
    const { displayName } = req.body;
    if (!displayName || !displayName.trim()) {
      return res.status(400).json({ error: "displayName required" });
    }

    const docRef = doc(db, "inventory_products", req.params.docId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) {
      return res.status(404).json({ error: "Product not found" });
    }

    const currentData = snap.data();
    await updateDoc(docRef, {
      displayName: displayName.trim(),
      originalName: currentData.originalName || currentData.product || "",
      updatedAt: Timestamp.now()
    });

    res.json({ success: true });
  } catch (err) {
    console.error("/inventory/products rename error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/inventory/product-names", async (req, res) => {
  try {
    const snap = await getDocs(collection(db, "inventory_products"));
    const mapping = {};
    snap.docs.forEach(d => {
      const data = d.data();
      if (data.displayName && data.product) {
        mapping[data.product] = {
          displayName: data.displayName,
          originalName: data.originalName || data.product,
          docId: d.id
        };
      }
    });
    res.json(mapping);
  } catch (err) {
    console.error("/inventory/product-names error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   TRANSFER BY PRODUCT + QUANTITY
   POST /transfer-by-product
   Body: { items: [{ product, quantity }], fromLocation, toLocation }
   Auto-selects available serials from source location.
════════════════════════════════════════════════ */
app.post("/transfer-by-product", async (req, res) => {
  try {
    const { items, fromLocation, toLocation } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "items array required" });
    }
    if (!fromLocation) return res.status(400).json({ error: "fromLocation required" });
    if (!toLocation) return res.status(400).json({ error: "toLocation required" });
    if (fromLocation === toLocation) {
      return res.status(400).json({ error: "Source and destination cannot be the same" });
    }

    // Validate locations
    let validLocations = ["warehouse", "display", "in_transit", "delivered"];
    const locSnap = await getDocs(collection(db, "inventory_locations"));
    if (!locSnap.empty) {
      validLocations = locSnap.docs.map(d => d.data().name);
    }
    if (!validLocations.includes(fromLocation)) {
      return res.status(400).json({ error: `Invalid source location: ${fromLocation}` });
    }
    if (!validLocations.includes(toLocation)) {
      return res.status(400).json({ error: `Invalid destination location: ${toLocation}` });
    }

    let totalTransferred = 0;
    const results = [];
    const errors = [];

    for (const item of items) {
      const product = item.product;
      const requestedQty = parseInt(item.quantity) || 0;

      if (!product || requestedQty <= 0) {
        errors.push({ product: product || "(unknown)", error: "Invalid product or quantity" });
        continue;
      }

      // Query available serials for this product at the source location
      const snap = await getDocs(query(
        collection(db, "inventory_serials"),
        where("product", "==", product),
        where("location", "==", fromLocation),
        where("status", "==", "available")
      ));

      const availableDocs = snap.docs;
      if (availableDocs.length === 0) {
        errors.push({ product, error: "No available units at source location" });
        continue;
      }

      if (availableDocs.length < requestedQty) {
        errors.push({
          product,
          error: `Only ${availableDocs.length} available, requested ${requestedQty}`
        });
        continue;
      }

      // Auto-select first N serials
      const toTransfer = availableDocs.slice(0, requestedQty);
      let transferred = 0;

      for (const serialDoc of toTransfer) {
        try {
          await updateDoc(doc(db, "inventory_serials", serialDoc.id), {
            location: toLocation,
            updatedAt: Timestamp.now()
          });
          transferred++;
        } catch (e) {
          errors.push({ product, serial: serialDoc.data().serial, error: e.message });
        }
      }

      totalTransferred += transferred;
      results.push({
        product,
        requested: requestedQty,
        transferred,
        available: availableDocs.length
      });
    }

    res.json({
      ok: true,
      totalTransferred,
      items: results,
      errors: errors.length > 0 ? errors : undefined
    });
  } catch (err) {
    console.error("/transfer-by-product error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   CLOUD INVOICES
   Fetch and serve invoices uploaded via watcher.js
   GET  /cloud-invoices → List all cloud invoices
   GET  /cloud-invoices/file/:id → Download PDF by Firestore doc ID
═══════════════════════════════════════════════ */

app.get('/cloud-invoices', authenticate, authorize(['accountant', 'admin']), async (req, res) => {
  try {
    const snap = await getDocs(query(
      collection(db, 'cloud_invoices'),
      where('imported', '==', false)
    ));
    
    let invoices = snap.docs.map(d => {
      const data = d.data();
      return {
        id: d.id,
        invoiceNo: data.invoiceNo || '',
        customerName: data.customerName || data.filename?.replace(/\.pdf$/i, '') || 'Unknown',
        filename: data.filename || '',
        storagePath: data.storagePath || '',
        uploadedAt: data.uploadedAt?.toDate?.()?.toISOString() || null
      };
    });
    
    // Sort by uploadedAt descending (newest first)
    invoices.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
    
    res.json({ invoices, count: invoices.length });
  } catch (err) {
    console.error('/cloud-invoices error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Check if invoice number was already imported
app.get('/cloud-invoices/check-duplicate/:invoiceNo', authenticate, authorize(['accountant', 'admin']), async (req, res) => {
  try {
    const invoiceNo = decodeURIComponent(req.params.invoiceNo);
    const snap = await getDocs(query(
      collection(db, 'deliveries'),
      where('invoice_number', '==', invoiceNo),
      where('status', 'in', ['pending', 'booked', 'loaded'])
    ));

    if (snap.empty) {
      return res.json({ duplicate: false });
    }

    const d = snap.docs[0].data();
    const importedAt = d.created_timestamp?.toDate?.()?.toLocaleDateString('en-IN') || 'Unknown';
    res.json({
      duplicate: true,
      customer: d.customer_name || 'Unknown',
      date: importedAt
    });
  } catch (err) {
    console.error('/cloud-invoices/check-duplicate error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Download PDF from Firebase Storage, parse server-side, return data
app.post('/cloud-invoices/parse', authenticate, authorize(['accountant', 'admin']), async (req, res) => {
  const { id, storagePath } = req.body || {};
  if (!id || !storagePath) {
    return res.status(400).json({ error: 'id and storagePath required' });
  }

  try {
    const docSnap = await getDoc(doc(db, 'cloud_invoices', id));
    if (!docSnap.exists()) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    const fileRef = adminBucket.file(storagePath);
    const [buffer] = await fileRef.download();
    const pdfData  = await pdfParse(buffer);
    const parsed   = parseInvoiceText(pdfData.text);

    const products = (parsed.products || []).map(p => ({
      name:    p.product_name    || '',
      qty:     1,
      serial:  p.serial_number   || '',
      invoice: parsed.invoice_number || docSnap.data().invoiceNo || '',
    }));

    res.json({
      customer_name:  parsed.name || docSnap.data().customerName || '',
      phone:          parsed.phone || null,
      alt_phone:      parsed.alt_phone || null,
      address:        parsed.address || null,
      invoice_number: parsed.invoice_number || docSnap.data().invoiceNo || '',
      products,
      _cloudId:       id,
    });
  } catch (err) {
    console.error('/cloud-invoices/parse error:', err.message);
    res.status(500).json({ error: 'Failed to parse invoice: ' + err.message });
  }
});

// Mark invoice as imported after successful DO creation
app.post('/cloud-invoices/mark-imported', authenticate, authorize(['accountant', 'admin']), async (req, res) => {
  const { id } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id required' });

  try {
    await updateDoc(doc(db, 'cloud_invoices', id), {
      imported:   true,
      importedAt: Timestamp.now(),
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('/cloud-invoices/mark-imported error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/cloud-invoices/file/:id', authenticate, authorize(['accountant', 'admin']), async (req, res) => {
  try {
    const docSnap = await getDoc(doc(db, 'cloud_invoices', req.params.id));
    if (!docSnap.exists()) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    const { storagePath, filename } = docSnap.data();
    if (!storagePath) {
      return res.status(404).json({ error: 'Storage path not found' });
    }

    const file = adminBucket.file(storagePath);
    const [exists] = await file.exists();
    if (!exists) {
      return res.status(404).json({ error: 'File not found in storage' });
    }

    // Download file and stream to client (avoids CORS issues from direct Firebase Storage access)
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename || 'invoice.pdf'}"`);
    file.createReadStream().pipe(res);
  } catch (err) {
    console.error('/cloud-invoices/file error:', err.message);
    res.status(500).json({ error: err.message });
  }
});



/* ── Incentive module removed ── */

// Normalize the 5-band price structure used by the price guide.
// Each band is a selling-price range { from, to } (₹), e.g. MINIMUM +5–7.5% over GST-inclusive price.
function normalizeBands(raw) {
  if (raw == null || typeof raw !== "object") return null;
  const keys = ["minimum", "low", "target", "good", "excellent"];
  const bands = {};
  for (const k of keys) {
    const b = raw[k];
    if (!b) return null;
    const from = Number(b.from);
    const to = Number(b.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
    bands[k] = { from, to };
  }
  return bands;
}

function deriveCategory(productName) {
  const first = String(productName || "").trim().split(/\s+/)[0].toUpperCase();
  return /^(LED|REF|WM)$/.test(first) ? first : "";
}

app.post("/price-guide/bulk", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "items array required" });
    const results = [];
    for (const item of items) {
      const productName = item.productName || item.product_name || "";
      const bands = normalizeBands(item.bands);
      const docRef = await addDoc(collection(db, "price_guide"), {
        productName,
        ...(bands ? { bands } : {}),
        category: item.category || deriveCategory(productName),
        mrp: Number(item.mrp) || 0,
        mop: Number(item.mop) || 0,
        msp: Number(item.msp) || 0,
        slabId: item.slabId || "",
        mspEnabled: item.mspEnabled !== undefined ? item.mspEnabled : true,
        updatedAt: Timestamp.now(), updatedBy: req.user.name || "admin"
      });
      results.push({ id: docRef.id, productName });
    }
    invalidateRefCache("price-guide");
    res.json({ success: true, count: results.length, items: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


/* ════════════════════════════════════════════════
   PART 1: HEALTH CHECK ENDPOINT
   GET /health → Plain text "OK" (lightweight & fast)
══════════════════════════════════════════════ */

app.get("/health", (req, res) => {
  res.setHeader("Content-Type", "text/plain");
  res.status(200).send("OK");
});

// Public deployment check — says whether the phone-alarm channel is live,
// without exposing the topic itself.
app.get("/alarm-status", (req, res) => {
  res.json({ configured: !!NTFY_TOPIC, source: NTFY_TOPIC_SOURCE });
});

// ── Server-Sent Events endpoint — pushes refresh signals to browser tabs ──
const sseClients = new Set();
app.get("/sse", (req, res) => {
  const token = req.query.token;
  if (!token) return res.status(401).json({ error: "Token required" });
  try {
    jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  res.write("event: connected\ndata: {}\n\n");
  res.flush?.();
  sseClients.add(res);
  // Comment frames keep proxies from timing the connection out.
  const keepAlive = setInterval(() => {
    try { res.write(": ping\n\n"); res.flush?.(); } catch (_) { clearInterval(keepAlive); }
  }, 25000);
  req.on("close", () => { clearInterval(keepAlive); sseClients.delete(res); });
});

// Broadcast events to all connected SSE clients
function broadcastRefresh(event) {
  const msg = `event: refresh\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try { client.write(msg); client.flush?.(); } catch (_) { sseClients.delete(client); }
  }
}

// ── Read stats dashboard (admin only) ──
app.get("/admin/read-stats", authenticate, authorize(["admin"]), (req, res) => {
  const elapsed = Math.max(1, (Date.now() - readStats.started) / 1000 / 60);
  const entries = Object.entries(readStats.endpoints)
    .map(([k, v]) => ({ endpoint: k, calls: v.calls, docs: v.docs }))
    .sort((a, b) => b.docs - a.docs);
  const totalCalls = entries.reduce((s, e) => s + e.calls, 0);
  const totalDocs  = entries.reduce((s, e) => s + e.docs, 0);
  res.json({
    uptime_min: Math.round(elapsed),
    total_calls: totalCalls,
    total_docs_read: totalDocs,
    docs_per_min: Math.round(totalDocs / elapsed),
    endpoints: entries
  });
});

app.get("/test-fetch", async (req, res) => {
  try {
    const response = await fetch("https://httpbin.org/get");
    const data = await response.json();
    res.json({ success: true, data: data.origin });
  } catch (error) {
    res.json({ success: false, error: error.message });
  }
});

app.get("/weather", async (req, res) => {
  try {
    // Check if we have a valid API key (not the placeholder)
    if (!OPENWEATHER_API_KEY || OPENWEATHER_API_KEY.includes("your_openweathermap_api_key_here")) {
      // Return mock data for development/testing
      console.log("[Weather] Using mock data (no valid API key)");
      return res.json({
        temp: 25,
        condition: "clear",
        description: "clear sky",
        icon: "01d",
        humidity: 60,
        pressure: 1013
      });
    }
    
    // Default to a central location (you can make this configurable)
    const lat = "28.6139";  // Delhi latitude
    const lon = "77.2090";  // Delhi longitude
    const url = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${OPENWEATHER_API_KEY}&units=metric`;
    console.log("[Weather] Fetching from:", url.replace(OPENWEATHER_API_KEY, "KEY_HIDDEN"));
    
    const response = await fetch(url);
    console.log("[Weather] Response status:", response.status);
    
    if (!response.ok) {
      const errorText = await response.text();
      console.error("[Weather] API error:", response.status, errorText);
      throw new Error(`Weather API error: ${response.status}`);
    }
    
    const data = await response.json();
    console.log("[Weather] Data received:", data);
    
    res.json({
      temp: Math.round(data.main.temp),
      condition: data.weather[0].main.toLowerCase(),
      description: data.weather[0].description,
      icon: data.weather[0].icon,
      humidity: data.main.humidity,
      pressure: data.main.pressure
    });
  } catch (error) {
    console.error("[Weather] Error:", error);
    // Return mock data on any failure (network, API key, etc.)
    return res.json({
      temp: 28,
      condition: "clear",
      description: "clear sky",
      humidity: 55,
      pressure: 1013
    });
  }
});

/* ════════════════════════════════════════════════
   PRICE GUIDE & CALENDAR EVENTS
════════════════════════════════════════════════ */

app.get("/price-guide", authenticate, async (req, res) => {
  try {
    const cache = getRefCache("price-guide");
    if (Date.now() < cache.expiry) return res.json(cache.data);
    const pgSnap = await getDocs(collection(db, "price_guide"));
    const items = pgSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    trackReads("price-guide", pgSnap.docs.length);
    cache.data = items; cache.expiry = Date.now() + cache.ttl;
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/price-guide", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const { productName, mrp, mop, msp, slabId, mspEnabled } = req.body;
    if (!productName) return res.status(400).json({ error: "Product name required" });
    const bands = normalizeBands(req.body.bands);
    const docRef = await addDoc(collection(db, "price_guide"), {
      productName,
      ...(bands ? { bands } : {}),
      category: req.body.category || deriveCategory(productName),
      mrp: Number(mrp) || 0, mop: Number(mop) || 0, msp: Number(msp) || 0,
      slabId: slabId || "", mspEnabled: mspEnabled !== undefined ? mspEnabled : true,
      updatedAt: Timestamp.now(), updatedBy: req.user.name || "admin"
    });
    invalidateRefCache("price-guide");
    res.json({ success: true, id: docRef.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   TAG REQUESTS  (staff → Tag Studio)

   Staff submit the product data for one or more shelf tags. tag_studio.html
   reads this collection straight from the browser — the same pattern it already
   uses for tag_studio_files — and flips the status to "done" once the tags are
   in its print queue.
═══════════════════════════════════════════════ */

/* A staff token carries storeId ("store_a"/"store_b"); Tag Studio keys its
   workspaces by the stores doc `key` ("alandi"/"dhanore"). Resolving it here
   keeps that vocabulary out of the client. */
const TAG_STORE_FALLBACK = { store_a: "alandi", store_b: "dhanore" };

async function storeKeyForUser(user) {
  const storeId = user?.storeId;
  if (!storeId) return null;
  try {
    const snap = await getDoc(doc(db, "stores", storeId));
    const key = snap.exists() ? String(snap.data().key || "").trim().toLowerCase() : "";
    if (key) return key;
  } catch { /* fall through to the static map */ }
  return TAG_STORE_FALLBACK[storeId] || null;
}

const TAG_CATEGORIES = ["TV", "REF", "WM", "ATTA"];

/* Custom features typed by staff are remembered in the studio's own feature
   memory, so they show up in the request dropdown next time. */
function decodeHtmlEntities(s) {
  return String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
function normFeatureLabel(s) {
  return decodeHtmlEntities(s).replace(/\s*\n\s*/g, " ").trim().toLowerCase();
}
function customFeatureId(label) {
  const base = normFeatureLabel(label).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 36);
  return "custom_" + (base || "feature");
}

async function persistCustomFeatures(store, tags) {
  if (!store) return 0;

  const snap = await getDocs(query(collection(db, "tag_studio_files"), where("store", "==", store), limit(20)));
  const newest = snap.docs
    .map(d => ({ ref: d.ref, data: d.data() }))
    .sort((a, b) => (Number(b.data.updatedAt) || 0) - (Number(a.data.updatedAt) || 0))[0];

  let memory = newest && Array.isArray(newest.data.featureMemory) && newest.data.featureMemory.length
    ? newest.data.featureMemory.map(f => ({ ...f }))
    : TAG_DEFAULT_FEATURES.map(f => ({ ...f, svgKey: f.id }));

  const catKey = c => String(c || "ALL").toUpperCase();
  const seen = new Set(memory.map(f => normFeatureLabel(f.label) + "|" + catKey(f.cat)));
  let added = 0;

  for (const t of tags) {
    const labels = Array.isArray(t.featureLabels) ? t.featureLabels : [];
    const ids    = Array.isArray(t.featureIds) ? t.featureIds : [];
    labels.forEach((label, i) => {
      if (!label || ids[i]) return;                 // already a known studio feature
      const key = normFeatureLabel(label) + "|" + catKey(t.category);
      if (!key || seen.has(key)) return;
      seen.add(key);
      let id = customFeatureId(label);
      let n = 2;
      while (memory.some(f => f.id === id)) id = customFeatureId(label) + "_" + n++;
      memory.push({ id, cat: t.category || "ALL", label: decodeHtmlEntities(label).trim(), svgKey: "star_5" });
      added++;
    });
  }
  if (!added) return 0;

  const payload = { featureMemory: memory, updatedAt: Date.now(), serverUpdatedAt: Timestamp.now() };
  if (newest) {
    payload.revision = (Number(newest.data.revision) || 0) + 1;
    await updateDoc(newest.ref, payload);
  } else {
    await addDoc(collection(db, "tag_studio_files"), {
      name: "Default", store, schemaVersion: 1,
      queue: [], catalog: [], brandProfiles: {}, customSvgs: {},
      ...payload
    });
  }
  return added;
}

app.post("/tag-requests", authenticate, authorize(["staff", "admin", "accountant"]), async (req, res) => {
  try {
    const tags = Array.isArray(req.body?.tags) ? req.body.tags : [];
    if (!tags.length) return res.status(400).json({ error: "At least one tag is required" });
    if (tags.length > 50) return res.status(400).json({ error: "Up to 50 tags per request" });

    const clean = [];
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i] || {};
      const category = String(t.category || "").toUpperCase();
      if (!TAG_CATEGORIES.includes(category))
        return res.status(400).json({ error: `Tag ${i + 1}: category must be TV, REF, WM or ATTA` });

      const title = String(t.title || "").trim();
      if (!title) return res.status(400).json({ error: `Tag ${i + 1}: product title is required` });

      const specialPrice = Number(t.specialPrice);
      const mrp          = Number(t.mrp);
      if (!Number.isFinite(specialPrice) || !Number.isFinite(mrp))
        return res.status(400).json({ error: `Tag ${i + 1}: prices must be numbers` });

      // Keep feature labels and ids index-aligned: a custom slot has a label but
      // no id, so filtering the arrays independently would pair the wrong icon.
      const rawLabels = Array.isArray(t.featureLabels) ? t.featureLabels : [];
      const rawIds    = Array.isArray(t.featureIds) ? t.featureIds : [];
      const featPairs = rawLabels
        .slice(0, 4)
        .map((label, n) => ({
          label: String(label || "").trim(),
          id:    String(rawIds[n] || "").trim()
        }))
        .filter(p => p.label);

      clean.push({
        category,
        layout: String(t.layout) === "tall" ? "tall" : "std",
        brand:    String(t.brand || "").trim(),
        series:   String(t.series || "").trim(),
        badge:    String(t.badge || "").trim(),
        mainSpec: String(t.mainSpec || "").trim(),
        subSpec:  String(t.subSpec || "").trim(),
        title,
        specialPrice,
        mrp,
        modelNo:  String(t.modelNo || "").trim(),
        beeStars: String(t.beeStars || "none"),
        warranty: String(t.warranty || "").trim(),
        emi:      String(t.emi || "").trim(),
        // Feature TEXT only — Tag Studio picks the icons. featureIds lets the studio
        // match a known feature exactly instead of guessing from the label.
        featureLabels: featPairs.map(p => p.label),
        featureIds:    featPairs.map(p => p.id)
      });
    }

    const store = await storeKeyForUser(req.user);
    if (!store) return res.status(400).json({ error: "This account has no store" });

    const docRef = await addDoc(collection(db, "tag_requests"), {
      store,
      requestedById:   req.user.staff_id || req.user.id || null,
      requestedByName: req.user.name || req.user.email || "Staff",
      requestedAt:     Timestamp.now(),
      status:          "pending",
      note:            String(req.body?.note || "").trim(),
      tags:            clean
    });

    // Remember any custom feature text for future requests. Best-effort: a
    // failure here must never lose the request that was just created.
    let savedFeatures = 0;
    try { savedFeatures = await persistCustomFeatures(store, clean); }
    catch (e) { console.warn("[tag-requests] custom feature save:", e.message); }

    res.json({ success: true, id: docRef.id, count: clean.length, savedFeatures });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/tag-requests", authenticate, authorize(["staff", "admin", "accountant"]), async (req, res) => {
  try {
    // Deliberately no orderBy: a (store + requestedAt) composite index would have
    // to be deployed before this route could run. The set is small, so sort here.
    const store = await storeKeyForUser(req.user);
    const col   = collection(db, "tag_requests");
    const snap  = await getDocs(store ? query(col, where("store", "==", store), limit(200))
                                      : query(col, limit(200)));
    const items = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.requestedAt?.seconds || 0) - (a.requestedAt?.seconds || 0))
      .slice(0, 50);
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   QUOTATIONS  (staff → printable letterhead document)

   Line prices are GST-inclusive, so the client shows the split and the server's
   real job is the sequence number plus keeping a record.
═══════════════════════════════════════════════ */
function financialYearIST(d = new Date()) {
  const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);   // UTC → IST
  const y   = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;        // month 3 = April
  return `${String(start).slice(-2)}-${String(start + 1).slice(-2)}`;
}

app.post("/quotations", authenticate, authorize(["staff", "admin", "accountant"]), async (req, res) => {
  try {
    const { customer = {}, items = [], note = "", includeGst = true } = req.body || {};
    const gst = includeGst !== false;
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "At least one line item is required" });
    if (items.length > 40) return res.status(400).json({ error: "Up to 40 line items" });

    const cleanItems = [];
    for (let i = 0; i < items.length; i++) {
      const it   = items[i] || {};
      const qty  = Number(it.qty);
      const rate = Number(it.rate);
      if (!Number.isFinite(qty) || qty <= 0)  return res.status(400).json({ error: `Line ${i + 1}: quantity must be greater than zero` });
      if (!Number.isFinite(rate) || rate < 0) return res.status(400).json({ error: `Line ${i + 1}: rate must be a number` });
      cleanItems.push({
        productName: String(it.productName || "").trim(),
        qty,
        rate,
        amount: Math.round(qty * rate)
      });
    }

    const total = cleanItems.reduce((s, it) => s + it.amount, 0);
    if (!(total > 0)) return res.status(400).json({ error: "Total must be greater than zero" });

    // House rate 18% = CGST 9 + SGST 9 (see bridge.js). The rounding remainder goes
    // to SGST so taxable + CGST + SGST lands exactly on the inclusive total.
    let totals;
    if (gst) {
      const taxable = Math.round(total / 1.18);
      const tax     = total - taxable;
      const cgst    = Math.round(tax / 2);
      const sgst    = tax - cgst;
      totals = { total, taxable, cgst, sgst, includeGst: true };
    } else {
      totals = { total, taxable: total, cgst: 0, sgst: 0, includeGst: false };
    }

    const counterRef = doc(db, "settings", "quote-counter");
    const seq = await runTransaction(db, async tx => {
      const snap = await tx.get(counterRef);
      const next = (snap.exists() ? Number(snap.data().seq) || 0 : 0) + 1;
      tx.set(counterRef, { seq: next, updatedAt: Timestamp.now() }, { merge: true });
      return next;
    });
    const number = `HOE/QTN/${financialYearIST()}/${String(seq).padStart(4, "0")}`;

    const docRef = await addDoc(collection(db, "quotations"), {
      number,
      store: await storeKeyForUser(req.user),
      customer: {
        name:    String(customer.name || "").trim(),
        phone:   String(customer.phone || "").trim(),
        address: String(customer.address || "").trim()
      },
      items:  cleanItems,
      totals,
      includeGst: gst,
      note:   String(note || "").trim(),
      createdById:   req.user.staff_id || req.user.id || null,
      createdByName: req.user.name || req.user.email || "Staff",
      createdAt:     Timestamp.now()
    });

    res.json({ success: true, id: docRef.id, number, totals });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/quotations", authenticate, authorize(["staff", "admin", "accountant"]), async (req, res) => {
  try {
    // No orderBy: (store + createdAt) would need a composite index that isn't
    // deployed. The set is small, so sort here — same as /tag-requests.
    const store = await storeKeyForUser(req.user);
    const col   = collection(db, "quotations");
    const snap  = await getDocs(store ? query(col, where("store", "==", store), limit(200))
                                      : query(col, limit(200)));
    const items = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0))
      .slice(0, 100);
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/quotations/:id/sent", authenticate, authorize(["staff", "admin", "accountant"]), async (req, res) => {
  try {
    const refDoc = doc(db, "quotations", req.params.id);
    const snap   = await getDoc(refDoc);
    if (!snap.exists()) return res.status(404).json({ error: "Quotation not found" });

    await updateDoc(refDoc, {
      sentAt:     Timestamp.now(),
      sentTo:     String(req.body?.to || "").trim(),
      sentVia:    String(req.body?.channel || "whatsapp").trim(),
      lastSentBy: req.user.name || req.user.email || "Staff",
      sentCount:  increment(1)
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   TAG OPTIONS  (the studio's own dropdown lists, for the staff request form)

   Tag Studio writes its live brand map and feature list into every
   tag_studio_files doc, so the server can hand staff exactly what the studio has
   configured. The constants below are only a SEED for a store whose studio has
   never saved a file — tag_studio.html stays the source of truth.
═══════════════════════════════════════════════ */
const TAG_DEFAULT_BRANDS = {
  Samsung:   { color: "#002F6C", series: "LED TV",           badge: "4K ULTRA HD" },
  LG:        { color: "#68001D", series: "UHD AI ThinQ",     badge: "4K ULTRA HD" },
  Sony:      { color: "#111111", series: "BRAVIA",           badge: "4K HDR" },
  Hisense:   { color: "#008B9B", series: "Smart QLED TV",    badge: "4K ULTRA HD" },
  Haier:     { color: "#005BAC", series: "Google TV",        badge: "4K ULTRA HD" },
  TCL:       { color: "#D91B24", series: "QLED Google TV",   badge: "4K HDR" },
  Whirlpool: { color: "#003366", series: "INTELLIFRESH",     badge: "6TH SENSE" },
  Godrej:    { color: "#7A1753", series: "EDGE DUO",         badge: "5 STAR INVERTER" },
  IFB:       { color: "#C8102E", series: "SENATOR SMART",    badge: "AI POWERED" },
  Bosch:     { color: "#1C2833", series: "SERIES 6",         badge: "GERMAN TECH" },
  BPL:       { color: "#004B87", series: "VIVID 4K",         badge: "SMART TV" },
  Foxsky:    { color: "#1E293B", series: "ANDROID 11",       badge: "4K SMART LED" },
  Bush:      { color: "#22313F", series: "FRAMELESS",        badge: "HD READY" },
  NVY:       { color: "#1E1B4B", series: "PRO SERIES",       badge: "FRAMELESS" },
  Zebronics: { color: "#111111", series: "CINEMA SERIES",    badge: "DOLBY AUDIO" },
  Akiva:     { color: "#0F766E", series: "TROPICAL",         badge: "SMART TV" },
  Other:     { color: "#1E293B", series: "SMART APPLIANCE",  badge: "SPECIAL" }
};

const TAG_DEFAULT_FEATURES = [
  { id: "resolution_4k",     cat: "TV",  label: "4K\nResolution" },
  { id: "crystal_processor", cat: "TV",  label: "AI Crystal\nProcessor" },
  { id: "smart_tv_box",      cat: "TV",  label: "Smart TV\n(Tizen)" },
  { id: "wifi",              cat: "ALL", label: "Wi-Fi\nBuilt-in" },
  { id: "google_tv",         cat: "TV",  label: "Google\nAssistant" },
  { id: "dolby_atmos",       cat: "TV",  label: "Dolby\nVision • Atmos" },
  { id: "sound_ai",          cat: "TV",  label: "AI Sound\nPro" },
  { id: "game_mode",         cat: "TV",  label: "Game\nMode" },
  { id: "qled",              cat: "TV",  label: "QLED\nDisplay" },
  { id: "ai_chip",           cat: "TV",  label: "α5 AI\nProcessor" },
  { id: "star_5",            cat: "ALL", label: "3 Star\nRating" },
  { id: "inverter_motor",    cat: "ALL", label: "Digital\nInverter" },
  { id: "frost_free",        cat: "REF", label: "Frost\nFree" },
  { id: "warranty_shield",   cat: "ALL", label: "10 Year\nWarranty" },
  { id: "convertible",       cat: "REF", label: "Convertible\nZone" },
  { id: "wash_drum",         cat: "WM",  label: "Front\nLoad" },
  { id: "heater",            cat: "WM",  label: "In-built\nHeater" },
  { id: "atta_power",        cat: "ATTA", label: "Power :\n<number> HP" },
  { id: "atta_type",         cat: "ATTA", label: "Type :\nNormal / 2in1" },
  { id: "atta_rpm",          cat: "ATTA", label: "RPM :\n<number>" },
  { id: "atta_clean",        cat: "ATTA", label: "Clean Type :\nAuto Clean / Vacuum" }
];

const TAG_CATEGORY_OPTIONS = [
  { value: "TV",   label: "Television (LED / QLED / OLED)" },
  { value: "REF",  label: "Refrigerator (Fridge)" },
  { value: "WM",   label: "Washing Machine" },
  { value: "ATTA", label: "Atta Maker" }
];

const TAG_STAR_OPTIONS = [
  { value: "none", label: "None / Not Applicable" },
  { value: "5", label: "5 Star BEE India" },
  { value: "4", label: "4 Star BEE India" },
  { value: "3", label: "3 Star BEE India" },
  { value: "2", label: "2 Star BEE India" },
  { value: "1", label: "1 Star BEE India" }
];

app.get("/tag-options", authenticate, authorize(["staff", "admin", "accountant"]), async (req, res) => {
  try {
    const store = await storeKeyForUser(req.user);
    let brands = null, brandProfiles = null, features = null;

    if (store) {
      // Newest studio file for this store (sorted in JS, so no composite index).
      const snap = await getDocs(query(
        collection(db, "tag_studio_files"), where("store", "==", store), limit(20)
      ));
      const file = snap.docs
        .map(d => d.data())
        .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0];

      if (file) {
        if (file.brandProfiles && Object.keys(file.brandProfiles).length) {
          brandProfiles = file.brandProfiles;
          brands = Object.keys(file.brandProfiles);
        }
        if (Array.isArray(file.featureMemory) && file.featureMemory.length) {
          features = file.featureMemory
            .filter(f => f && f.id)
            .map(f => ({ id: f.id, cat: f.cat || "ALL", label: f.label || f.id }));
        }
      }
    }

    res.json({
      source:        brandProfiles ? "studio" : "defaults",
      brands:        brands || Object.keys(TAG_DEFAULT_BRANDS),
      brandProfiles: brandProfiles || TAG_DEFAULT_BRANDS,
      features:      features || TAG_DEFAULT_FEATURES,
      categories:    TAG_CATEGORY_OPTIONS,
      beeStars:      TAG_STAR_OPTIONS
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   MSP GLOBAL SETTING (must be before /:id routes)
════════════════════════════════════════════════ */

app.get("/price-guide/msp-global", authenticate, async (req, res) => {
  try {
    const snap = await getDoc(doc(db, "settings", "msp-global"));
    res.json({ mspGlobalEnabled: snap.exists() ? snap.data().mspGlobalEnabled : true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/price-guide/msp-global", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const { mspGlobalEnabled } = req.body;
    if (typeof mspGlobalEnabled !== "boolean") return res.status(400).json({ error: "mspGlobalEnabled boolean required" });
    await setDoc(doc(db, "settings", "msp-global"), { mspGlobalEnabled }, { merge: true });
    res.json({ success: true, mspGlobalEnabled });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/price-guide/:id", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const ref = doc(db, "price_guide", req.params.id);
    if (!(await getDoc(ref)).exists()) return res.status(404).json({ error: "Not found" });
    const clean = { ...req.body };
    delete clean.id;
    if (req.body.bands !== undefined) {
      const bands = normalizeBands(req.body.bands);
      if (!bands) return res.status(400).json({ error: "Invalid bands — each of minimum/low/target/good/excellent needs numeric from/to" });
      clean.bands = bands;
    }
    if (clean.productName && clean.category === undefined) clean.category = deriveCategory(clean.productName);
    await updateDoc(ref, { ...clean, updatedAt: Timestamp.now(), updatedBy: req.user.name || "admin" });
    invalidateRefCache("price-guide");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/price-guide/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    await deleteDoc(doc(db, "price_guide", req.params.id));
    invalidateRefCache("price-guide");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ════════════════════════════════════════════════
   SLABS — incentive slabs for salesmen
════════════════════════════════════════════════ */

app.get("/slabs", authenticate, async (req, res) => {
  try {
    const cache = getRefCache("slabs");
    if (Date.now() < cache.expiry) return res.json(cache.data);
    const snap = await getDocs(collection(db, "slabs"));
    const items = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    trackReads("slabs", snap.docs.length);
    items.sort((a, b) => (a.slabName || "").localeCompare(b.slabName || ""));
    cache.data = items; cache.expiry = Date.now() + cache.ttl;
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/slabs", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const { slabName, description } = req.body;
    if (!slabName || !slabName.trim()) return res.status(400).json({ error: "Slab name required" });
    const docRef = await addDoc(collection(db, "slabs"), {
      slabName: slabName.trim(), description: description || "",
      createdAt: Timestamp.now(), updatedAt: Timestamp.now()
    });
    invalidateRefCache("slabs");
    res.json({ success: true, id: docRef.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/slabs/:id", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    const ref = doc(db, "slabs", req.params.id);
    if (!(await getDoc(ref)).exists()) return res.status(404).json({ error: "Not found" });
    const clean = { ...req.body };
    delete clean.id;
    clean.updatedAt = Timestamp.now();
    await updateDoc(ref, clean);
    invalidateRefCache("slabs");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/slabs/:id", authenticate, authorize(["admin", "accountant"]), async (req, res) => {
  try {
    await deleteDoc(doc(db, "slabs", req.params.id));
    invalidateRefCache("slabs");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Categories ──
app.get("/categories", authenticate, async (req, res) => {
  try {
    const cache = getRefCache("categories");
    if (Date.now() < cache.expiry) return res.json(cache.data);
    const snap = await getDocs(collection(db, "categories"));
    const items = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    trackReads("categories", snap.docs.length);
    items.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    cache.data = items; cache.expiry = Date.now() + cache.ttl;
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/categories", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: "Category name required" });
    const docRef = await addDoc(collection(db, "categories"), { name: name.trim().toUpperCase() });
    invalidateRefCache("categories");
    res.json({ success: true, id: docRef.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/categories/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    const ref = doc(db, "categories", req.params.id);
    if (!(await getDoc(ref)).exists()) return res.status(404).json({ error: "Not found" });
    const { name } = req.body;
    await updateDoc(ref, { name: name.trim().toUpperCase() });
    invalidateRefCache("categories");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/categories/:id", authenticate, authorize(["admin"]), async (req, res) => {
  try {
    await deleteDoc(doc(db, "categories", req.params.id));
    invalidateRefCache("categories");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Calendar Events ──

app.get("/calendar-events", authenticate, async (req, res) => {
  try {
    const snap = await getDocs(collection(db, "calendar_events"));
    trackReads("calendar-events", snap.docs.length);
    let items = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    items.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    const role = req.user.role;
    const userId = req.user.staff_id || req.user.id || "";
    const userStoreId = req.user.storeId || "";
    if (role !== "admin" && role !== "accountant") {
      items = items.filter(e => {
        if (e.visibility === "public") {
          if (e.storeId && e.storeId !== userStoreId) return false;
          return true;
        }
        if (e.visibility === "staff_only" && e.targetStaffId === userId) return true;
        if (e.visibility === "admin_only" && e.createdById === userId) return true;
        return false;
      });
    } else {
      const storeFilter = req.query.store;
      if (storeFilter && storeFilter !== "all") {
        items = items.filter(e => !e.storeId || e.storeId === storeFilter);
      }
    }
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/calendar-events", authenticate, async (req, res) => {
  try {
    const { date, type, title, description, visibility, targetStaffId, storeId } = req.body;
    if (!date || !type || !title) return res.status(400).json({ error: "date, type, title required" });
    if (!["leave", "note", "agenda"].includes(type)) return res.status(400).json({ error: "Invalid type" });
    if (date < new Date().toISOString().slice(0,10)) return res.status(400).json({ error: "Cannot create events in the past" });
    const isAdmin = req.user.role === "admin" || req.user.role === "accountant";
    if (isAdmin) {
      if (!["note", "agenda"].includes(type)) return res.status(403).json({ error: "Admin can only create note or agenda events" });
      if (type === "agenda" && visibility === "staff_only") return res.status(400).json({ error: "Agenda must be public" });
    } else {
      if (!["leave", "note"].includes(type)) return res.status(403).json({ error: "Staff can only create leave or note events" });
    }
    const userId = req.user.staff_id || req.user.id || "";
    const finalVisibility = type === "leave" ? "public" : (visibility || "public");
    if (finalVisibility === "staff_only" && !targetStaffId) return res.status(400).json({ error: "targetStaffId required for staff_only visibility" });
    // Auto-set storeId for non-admin users, or use provided value
    const finalStoreId = !isAdmin ? (req.user.storeId || "") : (storeId || "");
    if (type === "leave") {
      const dupeQ = query(
        collection(db, "calendar_events"),
        where("createdById", "==", userId),
        where("date", "==", date),
        where("type", "==", "leave")
      );
      const dupeSnap = await getDocs(dupeQ);
      if (!dupeSnap.empty) {
        return res.status(409).json({ error: "You already have a leave on this date" });
      }
    }
    const docRef = await addDoc(collection(db, "calendar_events"), {
      date, type, title, description: description || "",
      createdBy: req.user.name || "Admin", createdById: userId,
      createdByRole: req.user.role,
      visibility: finalVisibility,
      targetStaffId: finalVisibility === "staff_only" ? targetStaffId : null,
      storeId: finalStoreId,
      createdAt: Timestamp.now(), updatedAt: Timestamp.now()
    });
    res.json({ success: true, id: docRef.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/calendar-events/:id", authenticate, async (req, res) => {
  try {
    const ref = doc(db, "calendar_events", req.params.id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ error: "Not found" });
    const event = snap.data();
    const isAdmin = req.user.role === "admin" || req.user.role === "accountant";
    const userId = req.user.staff_id || req.user.id || "";
    if (!isAdmin && event.createdById !== userId) return res.status(403).json({ error: "Forbidden" });
    const clean = { ...req.body };
    delete clean.id;
    await updateDoc(ref, { ...clean, updatedAt: Timestamp.now() });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/calendar-events/:id", authenticate, async (req, res) => {
  try {
    const ref = doc(db, "calendar_events", req.params.id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ error: "Not found" });
    const event = snap.data();
    const isAdmin = req.user.role === "admin" || req.user.role === "accountant";
    const userId = req.user.staff_id || req.user.id || "";
    if (!isAdmin && event.createdById !== userId) return res.status(403).json({ error: "Forbidden" });
    await deleteDoc(ref);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ══════════════════════════════════════════════════
   PART 2: OPTIONAL SELF-PING (SAFE)
   - Every 5 minutes, check current hour
   - Only ping during active hours (9 AM - 10 PM)
   - Uses native Node.js fetch (no external libs)
   - Non-blocking, minimal load
═══════════════════════════════════════════════ */

function startSelfPing() {
  const externalUrl = process.env.RENDER_EXTERNAL_URL;

  if (!externalUrl) {
    console.log("[KEEP-ALIVE] RENDER_EXTERNAL_URL not set — self-ping disabled");
    return;
  }

  console.log("[KEEP-ALIVE] Self-ping enabled (active hours: 9 AM - 10 PM, interval: 5 min)");

  setInterval(async () => {
    const now = new Date();
    const hour = now.getHours();

    if (hour < 9 || hour >= 22) {
      return;
    }

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3000);

      const response = await fetch(`${externalUrl}/health`, {
        method: "GET",
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (response.ok) {
        console.log(`[KEEP-ALIVE] Ping OK at ${now.toISOString()}`);
      } else {
        console.warn(`[KEEP-ALIVE] Ping returned status ${response.status}`);
      }
    } catch (err) {
      console.warn(`[KEEP-ALIVE] Ping failed: ${err.message}`);
    }
  }, 5 * 60 * 1000);
}

/* ════════════════════════════════════════════════
   START
══════════════════════════════════════════════ */

// ==========================================
// TALLY PRIME PROXY ROUTE
// Bypasses browser CORS for local XML posts
// ==========================================
app.post("/api/tally-proxy", express.text({ type: 'text/xml' }), async (req, res) => {
  try {
    const xmlPayload = req.body;
    const tallyResponse = await fetch("http://localhost:9000", {
      method: "POST",
      headers: { "Content-Type": "text/xml" },
      body: xmlPayload
    });
    const responseText = await tallyResponse.text();
    res.status(tallyResponse.status).send(responseText);
  } catch (error) {
    console.error("[Tally Proxy Error]:", error.message);
    res.status(500).json({
      error: "Could not connect to TallyPrime.",
      details: error.message
    });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, "0.0.0.0", async () => {
  console.log(`Server running on port ${PORT}`);
  runStartupMigration();
  runPorterDriverMigration();
  runPorterBackfillMigration();
  runBrandsSeedMigration();
  startSelfPing();

  // Backfill deliveries with null storeId (e.g., from failed resolveStoreIdCached before the fix)
  try {
    const nullSnap = await getDocs(query(collection(db, "deliveries"), where("storeId", "==", null)));
    if (!nullSnap.empty) {
      const updates = nullSnap.docs.map(d => updateDoc(doc(db, "deliveries", d.id), { storeId: "store_a" }));
      await Promise.all(updates);
      console.log(`[STARTUP] Fixed ${nullSnap.size} deliveries with null storeId → store_a`);
    }
  } catch (e) {
    console.error("[STARTUP] null storeId fix error:", e.message);
  }
});