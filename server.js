"use strict";
/* Fair Share: trip receipt splitting. Node 18+, Express, Postgres (or a local JSON file when DATABASE_URL is not set). */
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const DEPLOYED = Boolean(process.env.DATABASE_URL || process.env.RENDER || process.env.NODE_ENV === "production");
if (DEPLOYED && String(process.env.SESSION_SECRET || "").length < 32) {
  // Trip tokens are signed with this. The fallback below is public, so a deployed server must never use it.
  console.error("Refusing to start: SESSION_SECRET must be set to 32 or more characters on a deployed server.");
  process.exit(1);
}
const SECRET = process.env.SESSION_SECRET || "dev-only-secret-change-me";
const API_KEY = process.env.ANTHROPIC_API_KEY || "";
const API_BASE = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
const MODEL_QUICK = process.env.SCAN_MODEL || "claude-haiku-4-5-20251001";
const MODEL_CAREFUL = process.env.SCAN_MODEL_CAREFUL || "claude-sonnet-5";
const MAX_SCANS_PER_DAY = Number(process.env.MAX_SCANS_PER_DAY || 150); // across all trips, protects your API bill
const MAX_EXPENSES = 2000;

/* ---------------- storage ---------------- */
function pgStore(url) {
  const { Pool } = require("pg");
  const needsSsl = /render\.com|sslmode=require/.test(url);
  const pool = new Pool({ connectionString: url, ssl: needsSsl ? { rejectUnauthorized: false } : undefined, max: 5 });
  const q = (text, params) => pool.query(text, params);
  return {
    kind: "postgres",
    async init() {
      await q(`CREATE TABLE IF NOT EXISTS fs_trips (id TEXT PRIMARY KEY, name TEXT NOT NULL, pin_hash TEXT NOT NULL, rate DOUBLE PRECISION NOT NULL, settle TEXT NOT NULL, people JSONB NOT NULL, version INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS fs_expenses (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await q(`CREATE INDEX IF NOT EXISTS fs_expenses_trip ON fs_expenses (trip_id)`);
      await q(`CREATE TABLE IF NOT EXISTS fs_images (expense_id TEXT PRIMARY KEY, trip_id TEXT NOT NULL, data TEXT NOT NULL)`);
    },
    async createTrip(t) { await q(`INSERT INTO fs_trips (id,name,pin_hash,rate,settle,people) VALUES ($1,$2,$3,$4,$5,$6)`, [t.id, t.name, t.pin_hash, t.rate, t.settle, JSON.stringify(t.people)]); },
    async getTrip(id) { const r = await q(`SELECT id,name,pin_hash,rate,settle,people,version FROM fs_trips WHERE id=$1`, [id]); return r.rows[0] || null; },
    async saveTrip(t) { await q(`UPDATE fs_trips SET name=$2, rate=$3, settle=$4, people=$5, version=version+1 WHERE id=$1`, [t.id, t.name, t.rate, t.settle, JSON.stringify(t.people)]); },
    async bump(id) { await q(`UPDATE fs_trips SET version=version+1 WHERE id=$1`, [id]); },
    async listExpenses(tripId) { const r = await q(`SELECT data FROM fs_expenses WHERE trip_id=$1`, [tripId]); return r.rows.map(x => x.data); },
    async putExpense(tripId, e) { await q(`INSERT INTO fs_expenses (id,trip_id,data) VALUES ($1,$2,$3) ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data WHERE fs_expenses.trip_id=EXCLUDED.trip_id`, [e.id, tripId, JSON.stringify(e)]); },
    async setAllRates(tripId, rate) { for (const e of await this.listExpenses(tripId)) await this.putExpense(tripId, { ...e, rate }); },
    async delExpense(tripId, id) { await q(`DELETE FROM fs_expenses WHERE id=$1 AND trip_id=$2`, [id, tripId]); await q(`DELETE FROM fs_images WHERE expense_id=$1 AND trip_id=$2`, [id, tripId]); },
    async putImage(tripId, id, data) { await q(`INSERT INTO fs_images (expense_id,trip_id,data) VALUES ($1,$2,$3) ON CONFLICT (expense_id) DO UPDATE SET data=EXCLUDED.data WHERE fs_images.trip_id=EXCLUDED.trip_id`, [id, tripId, data]); },
    async getImage(tripId, id) { const r = await q(`SELECT data FROM fs_images WHERE expense_id=$1 AND trip_id=$2`, [id, tripId]); return r.rows[0] ? r.rows[0].data : null; },
  };
}

function fileStore() {
  const dir = path.join(__dirname, "data"), file = path.join(dir, "fairshare.json");
  let db = { trips: {}, expenses: {}, images: {} }, timer = null;
  const save = () => { clearTimeout(timer); timer = setTimeout(() => { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(db)); } catch (e) { console.error("save failed", e.message); } }, 200); };
  return {
    kind: "file",
    async init() { try { db = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) {} },
    async createTrip(t) { db.trips[t.id] = { ...t, version: 1 }; db.expenses[t.id] = {}; save(); },
    async getTrip(id) { return db.trips[id] ? { ...db.trips[id] } : null; },
    async saveTrip(t) { const c = db.trips[t.id]; Object.assign(c, { name: t.name, rate: t.rate, settle: t.settle, people: t.people }); c.version++; save(); },
    async bump(id) { db.trips[id].version++; save(); },
    async listExpenses(tripId) { return Object.values(db.expenses[tripId] || {}); },
    async putExpense(tripId, e) { (db.expenses[tripId] = db.expenses[tripId] || {})[e.id] = e; save(); },
    async setAllRates(tripId, rate) { Object.values(db.expenses[tripId] || {}).forEach(e => { e.rate = rate; }); save(); },
    async delExpense(tripId, id) { if (db.expenses[tripId]) delete db.expenses[tripId][id]; delete db.images[tripId + "/" + id]; save(); },
    async putImage(tripId, id, data) { db.images[tripId + "/" + id] = data; save(); },
    async getImage(tripId, id) { return db.images[tripId + "/" + id] || null; },
  };
}

const store = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : fileStore();

/* ---------------- helpers ---------------- */
const newId = n => crypto.randomBytes(n).toString("base64url").replace(/[-_]/g, "x").slice(0, n);
const hashPin = pin => { const salt = crypto.randomBytes(12).toString("hex"); return salt + ":" + crypto.scryptSync(String(pin), salt, 32).toString("hex"); };
const checkPin = (pin, stored) => { const [salt, h] = String(stored).split(":"); const a = crypto.scryptSync(String(pin), salt, 32), b = Buffer.from(h, "hex"); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const tokenFor = tripId => crypto.createHmac("sha256", SECRET).update(tripId).digest("base64url");
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const validId = v => typeof v === "string" && /^[A-Za-z0-9]{4,24}$/.test(v);
const pub = t => ({ id: t.id, name: t.name, rate: Number(t.rate), settle: t.settle, people: t.people, version: t.version });

// small in-memory limiter: key -> [timestamps]
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(), arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.some(t => now - t < 86400000)) hits.delete(k); }, 3600000).unref();

const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: "server_error" }); });

/* ---------------- app ---------------- */
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "8mb" }));
app.use((req, res, next) => { res.set("X-Content-Type-Options", "nosniff"); res.set("Referrer-Policy", "no-referrer"); next(); });
app.get("/healthz", (req, res) => res.json({ ok: true, store: store.kind, scanning: !!API_KEY }));

// create a trip
app.post("/api/trips", wrap(async (req, res) => {
  if (limited("create:" + req.ip, 10, 3600000)) return res.status(429).json({ error: "slow_down" });
  const name = str(req.body.name, 60) || "Our trip", pin = str(req.body.pin, 12);
  if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: "pin_format" });
  const t = { id: newId(10), name, pin_hash: hashPin(pin), rate: 1.15, settle: "USD", people: [] };
  await store.createTrip(t);
  res.json({ id: t.id, token: tokenFor(t.id) });
}));

// join with the PIN
app.post("/api/trips/:id/join", wrap(async (req, res) => {
  const id = req.params.id;
  if (limited("join:" + id, 12, 900000) || limited("joinip:" + req.ip, 20, 900000)) return res.status(429).json({ error: "slow_down" });
  const t = validId(id) && await store.getTrip(id);
  if (!t || !checkPin(str(req.body.pin, 12), t.pin_hash)) return res.status(403).json({ error: "bad_pin" });
  res.json({ token: tokenFor(id), name: t.name });
}));

// everything below needs the trip token
const guard = (req, res, next) => {
  (async () => {
    const id = req.params.id, tok = String(req.get("x-trip-token") || "");
    const want = validId(id) ? tokenFor(id) : "";
    if (!want || tok.length !== want.length || !crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(want))) return res.status(401).json({ error: "unauthorized" });
    const t = await store.getTrip(id);
    if (!t) return res.status(404).json({ error: "not_found" });
    req.trip = t; next();
  })().catch(e => { console.error(e); res.status(500).json({ error: "server_error" }); });
};

app.get("/api/trips/:id", guard, wrap(async (req, res) => {
  const t = req.trip;
  if (String(req.query.v || "") === String(t.version)) return res.json({ unchanged: true });
  res.json({ trip: pub(t), expenses: await store.listExpenses(t.id), scanning: !!API_KEY });
}));

app.put("/api/trips/:id", guard, wrap(async (req, res) => {
  const t = req.trip, b = req.body || {};
  if (b.name != null) t.name = str(b.name, 60) || t.name;
  if (b.settle === "USD" || b.settle === "EUR") t.settle = b.settle;
  if (b.rate != null) { const r = Number(b.rate); if (!(r > 0.2 && r < 5)) return res.status(400).json({ error: "rate_range" }); t.rate = r; if (b.applyToAll) await store.setAllRates(t.id, r); }
  await store.saveTrip(t);
  res.json({ ok: true });
}));

app.post("/api/trips/:id/people", guard, wrap(async (req, res) => {
  const t = req.trip, name = str(req.body.name, 40);
  if (!name) return res.status(400).json({ error: "name_required" });
  if (t.people.length >= 30) return res.status(400).json({ error: "too_many" });
  if (t.people.some(p => p.name.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: "exists" });
  t.people.push({ id: newId(8), name });
  await store.saveTrip(t);
  res.json({ ok: true });
}));

app.delete("/api/trips/:id/people/:pid", guard, wrap(async (req, res) => {
  const t = req.trip, pid = req.params.pid;
  const used = (await store.listExpenses(t.id)).some(e => e.paidBy === pid || (e.split || []).includes(pid));
  if (used) return res.status(409).json({ error: "has_receipts" });
  t.people = t.people.filter(p => p.id !== pid);
  await store.saveTrip(t);
  res.json({ ok: true });
}));

app.put("/api/trips/:id/expenses/:eid", guard, wrap(async (req, res) => {
  const t = req.trip, eid = req.params.eid, b = (req.body && req.body.expense) || {};
  if (!validId(eid)) return res.status(400).json({ error: "bad_id" });
  const ids = new Set(t.people.map(p => p.id));
  const amount = Math.round(Number(b.amount) * 100) / 100, rate = Number(b.rate);
  const split = Array.isArray(b.split) ? [...new Set(b.split)].filter(i => ids.has(i)) : [];
  if (!(amount > 0 && amount < 1e7) || !ids.has(b.paidBy) || !split.length || !["USD", "EUR"].includes(b.cur)) return res.status(400).json({ error: "invalid_expense" });
  const existing = await store.listExpenses(t.id);
  const prior = existing.find(e => e.id === eid);
  if (!prior && existing.length >= MAX_EXPENSES) return res.status(400).json({ error: "too_many" });
  const img = typeof req.body.image === "string" && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(req.body.image) && req.body.image.length < 400000 ? req.body.image : null;
  const e = {
    id: eid, desc: str(b.desc, 80) || "Receipt", amount, cur: b.cur,
    date: /^\d{4}-\d{2}-\d{2}$/.test(b.date || "") ? b.date : "",
    paidBy: b.paidBy, split, rate: rate > 0.2 && rate < 5 ? rate : Number(t.rate),
    hasImg: !!(img || (prior && prior.hasImg)), createdAt: prior ? prior.createdAt : Date.now(),
  };
  await store.putExpense(t.id, e);
  if (img) await store.putImage(t.id, eid, img);
  await store.bump(t.id);
  res.json({ ok: true });
}));

app.delete("/api/trips/:id/expenses/:eid", guard, wrap(async (req, res) => {
  await store.delExpense(req.trip.id, req.params.eid);
  await store.bump(req.trip.id);
  res.json({ ok: true });
}));

app.get("/api/trips/:id/images/:eid", guard, wrap(async (req, res) => {
  res.json({ data: await store.getImage(req.trip.id, req.params.eid) });
}));

/* ---------------- receipt reading ---------------- */
const PROMPT = [
  "The image is a photo of a purchase receipt from a trip. Read it and reply with only one JSON object:",
  '{"merchant": string or null, "total": number or null, "currency": "EUR" or "USD" or null, "date": "YYYY-MM-DD" or null}',
  "Rules:",
  "- total is the final amount actually paid, including tax, service and any tip written on the receipt. Use a plain number with a dot as the decimal separator. European receipts often print 45,80 meaning 45.80.",
  "- currency: use the symbol or code printed on the receipt. If none is printed, infer it from the country, language or tax wording (IVA, TVA, MwSt, VAT with a eurozone address means EUR; US state sales tax or a US address means USD). If it is some other currency or you cannot tell, use null.",
  '- merchant is the short business name, plus the city if it is printed, for example "Da Enzo, Rome".',
  "- date is the purchase date. European receipts usually print day before month.",
  "- If the image is not a receipt or a field is unreadable, use null for that field.",
].join("\n");

app.post("/api/trips/:id/scan", guard, wrap(async (req, res) => {
  if (!API_KEY) return res.status(503).json({ error: "scanning_off" });
  if (limited("scan:all", MAX_SCANS_PER_DAY, 86400000) || limited("scan:" + req.trip.id, 20, 600000)) return res.status(429).json({ error: "slow_down" });
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.image || ""));
  if (!m || m[2].length > 7000000) return res.status(400).json({ error: "bad_image" });
  const r = await fetch(API_BASE + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: req.body.careful ? MODEL_CAREFUL : MODEL_QUICK, max_tokens: 300,
      messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } }, { type: "text", text: PROMPT }] }],
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) { console.error("anthropic", r.status, (await r.text()).slice(0, 300)); return res.status(502).json({ error: r.status === 429 ? "slow_down" : "read_failed" }); }
  const out = await r.json();
  const text = (out.content || []).filter(c => c.type === "text").map(c => c.text).join("");
  let o = null;
  try { o = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch (_) {}
  if (!o || typeof o !== "object") return res.status(502).json({ error: "read_failed" });
  const total = Number(o.total);
  res.json({
    merchant: typeof o.merchant === "string" ? o.merchant.slice(0, 80) : null,
    total: total > 0 && total < 1e7 ? Math.round(total * 100) / 100 : null,
    currency: o.currency === "EUR" || o.currency === "USD" ? o.currency : null,
    date: /^\d{4}-\d{2}-\d{2}$/.test(o.date || "") ? o.date : null,
  });
}));

app.use(express.static(path.join(__dirname, "public"), { maxAge: "5m" }));
app.get("/t/:id", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

store.init().then(() => {
  app.listen(PORT, () => console.log(`Fair Share running on port ${PORT} (store: ${store.kind}, receipt reading: ${API_KEY ? "on" : "off"})`));
  if (store.kind === "file") console.warn("DATABASE_URL is not set. Using data/fairshare.json, which does not survive redeploys on Render.");
}).catch(e => { console.error("startup failed", e); process.exit(1); });
