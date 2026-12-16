"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");
const express = require("express");
const compression = require("compression");
const { Pool } = require("pg");

// ---------- Config ----------
loadDotEnv(path.join(__dirname, "..", ".env"));
const PORT = Number(process.env.PORT || 8123);
// 127.0.0.1 locally; the Docker image sets HOST=0.0.0.0 so the container port is reachable.
const HOST = process.env.HOST || "127.0.0.1";
// Number of reverse proxies in front of the app (load balancer, ingress…), so client IPs are
// read correctly for login rate limiting. 0 = no proxy.
const TRUST_PROXY = Number(process.env.TRUST_PROXY || 0);
const DATABASE_SSL = process.env.DATABASE_SSL === "true";
const DATABASE_URL = process.env.DATABASE_URL || "postgres://cv_editor:cv_editor_dev@127.0.0.1:5433/cv_editor";
const COOKIE_SECURE = process.env.COOKIE_SECURE === "true";
const SESSION_COOKIE = "cv_session";
const SESSION_DAYS = 30;

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (m && !line.trim().startsWith("#") && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  }
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  // Managed databases (RDS, Cloud SQL, Azure…) usually require TLS.
  ssl: DATABASE_SSL ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false" } : undefined,
});
// Don't crash if an idle connection drops (e.g. database restart); the pool reconnects on next use.
pool.on("error", (e) => console.error("Database connection error:", e.message));

// ---------- Design (layout + format) ----------
const TEMPLATES = ["modern", "classic", "minimal"];
const FONTS = ["helvetica", "calibri", "georgia", "garamond"];
const DEFAULT_DESIGN = { template: "modern", accent: "#0f5e73", font: "helvetica", fontSize: 9.5, lang: "en" };
const LAYOUT_KEYS = ["template"];
const FORMAT_KEYS = ["accent", "font", "fontSize", "lang"];
const HEADING_LANGS = ["en", "fr"];

function cleanDesign(d) {
  d = d && typeof d === "object" ? d : {};
  const size = Number(d.fontSize);
  return {
    template: TEMPLATES.includes(d.template) ? d.template : DEFAULT_DESIGN.template,
    accent: /^#[0-9a-f]{6}$/i.test(d.accent || "") ? d.accent.toLowerCase() : DEFAULT_DESIGN.accent,
    font: FONTS.includes(d.font) ? d.font : DEFAULT_DESIGN.font,
    fontSize: Number.isFinite(size) ? Math.min(12, Math.max(8, Math.round(size * 2) / 2)) : DEFAULT_DESIGN.fontSize,
    lang: HEADING_LANGS.includes(d.lang) ? d.lang : DEFAULT_DESIGN.lang,
  };
}

// Stable stringify so key order never makes two equal documents look different.
function stable(v) {
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}

function diffKinds(prev, next) {
  if (!prev) return ["content", "layout", "format"];
  const kinds = [];
  if (stable(prev.content) !== stable(next.content)) kinds.push("content");
  if (LAYOUT_KEYS.some((k) => prev.design[k] !== next.design[k])) kinds.push("layout");
  if (FORMAT_KEYS.some((k) => prev.design[k] !== next.design[k])) kinds.push("format");
  return kinds;
}

// ---------- Passwords & sessions ----------
const scrypt = promisify(crypto.scrypt);
const SCRYPT_KEYLEN = 64;

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

const DUMMY_HASH = `scrypt$${crypto.randomBytes(16).toString("base64")}$${crypto.randomBytes(64).toString("base64")}`;
async function verifyPassword(pw, stored) {
  const [, saltB64, keyB64] = String(stored || DUMMY_HASH).split("$");
  const expected = Buffer.from(keyB64 || "", "base64");
  const actual = await scrypt(pw, Buffer.from(saltB64 || "", "base64"), SCRYPT_KEYLEN);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

async function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  await pool.query(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))",
    [sha256(token), userId, SESSION_DAYS]
  );
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: "lax", secure: COOKIE_SECURE, path: "/",
    maxAge: SESSION_DAYS * 24 * 3600 * 1000,
  });
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

// Very small in-memory limiter for login/register attempts.
const attempts = new Map();
function tooManyAttempts(key) {
  const now = Date.now();
  const rec = attempts.get(key) || { n: 0, reset: now + 15 * 60 * 1000 };
  if (now > rec.reset) { rec.n = 0; rec.reset = now + 15 * 60 * 1000; }
  rec.n += 1;
  attempts.set(key, rec);
  return rec.n > 10;
}

// ---------- App ----------
const app = express();
app.disable("x-powered-by");
if (TRUST_PROXY > 0) app.set("trust proxy", TRUST_PROXY);

// Health check for Docker / load balancers / Kubernetes probes. Reports 503 if the database is unreachable.
app.get("/healthz", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok" });
  } catch (e) {
    res.status(503).json({ status: "database unavailable" });
  }
});
app.use(compression()); // the ESCO data files are several MB of JSON
app.use(express.json({ limit: "512kb" }));

// Cross-site request protection: a custom header can't be added by a plain cross-site form/link.
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && req.get("X-CV-Editor") !== "1") {
    return res.status(403).json({ error: "Missing request header." });
  }
  next();
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const requireUser = wrap(async (req, res, next) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return res.status(401).json({ error: "Please log in." });
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)]
  );
  if (!rows[0]) return res.status(401).json({ error: "Please log in." });
  req.user = rows[0];
  next();
});

const publicUser = (u) => ({ id: Number(u.id), email: u.email, name: u.display_name });

// ----- Auth -----
app.post("/api/auth/register", wrap(async (req, res) => {
  const email = String(req.body.email || "").trim();
  const password = String(req.body.password || "");
  const name = String(req.body.name || "").trim().slice(0, 120);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: "Please enter a valid email address." });
  }
  if (password.length < 8 || password.length > 200) {
    return res.status(400).json({ error: "Password must be at least 8 characters." });
  }
  if (tooManyAttempts("reg:" + req.ip)) return res.status(429).json({ error: "Too many attempts. Try again later." });
  try {
    const { rows } = await pool.query(
      "INSERT INTO users (email, display_name, password_hash) VALUES ($1, $2, $3) RETURNING id, email, display_name",
      [email, name, await hashPassword(password)]
    );
    await createSession(res, rows[0].id);
    res.status(201).json({ user: publicUser(rows[0]) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "An account with that email already exists." });
    throw e;
  }
}));

app.post("/api/auth/login", wrap(async (req, res) => {
  const email = String(req.body.email || "").trim();
  const password = String(req.body.password || "");
  if (tooManyAttempts("login:" + req.ip + ":" + email.toLowerCase())) {
    return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  }
  const { rows } = await pool.query(
    "SELECT id, email, display_name, password_hash FROM users WHERE lower(email) = lower($1)", [email]
  );
  const ok = await verifyPassword(password, rows[0] && rows[0].password_hash);
  if (!rows[0] || !ok) return res.status(401).json({ error: "Email or password is incorrect." });
  await createSession(res, rows[0].id);
  res.json({ user: publicUser(rows[0]) });
}));

app.post("/api/auth/logout", wrap(async (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) await pool.query("DELETE FROM sessions WHERE token_hash = $1", [sha256(token)]);
  res.clearCookie(SESSION_COOKIE, { path: "/" });
  res.json({ ok: true });
}));

app.get("/api/auth/me", requireUser, (req, res) => res.json({ user: publicUser(req.user) }));

// ----- CVs -----
const cvRow = (r) => ({
  id: Number(r.id), title: r.title, createdAt: r.created_at, updatedAt: r.updated_at,
  latestVersion: r.latest_version == null ? null : Number(r.latest_version),
});
const versionRow = (r, full) => ({
  id: Number(r.id), versionNo: r.version_no, changes: r.changes, note: r.note, createdAt: r.created_at,
  ...(full ? { content: r.content, design: cleanDesign(r.design) } : {}),
});

function cleanContent(c) {
  if (!c || typeof c !== "object" || Array.isArray(c)) {
    const err = new Error("CV content must be an object.");
    err.status = 400;
    throw err;
  }
  return c;
}

async function ownedCv(client, userId, cvId, lock = false) {
  const id = Number(cvId);
  if (!Number.isSafeInteger(id)) return null;
  const { rows } = await client.query(
    `SELECT * FROM cvs WHERE id = $1 AND user_id = $2 ${lock ? "FOR UPDATE" : ""}`, [id, userId]
  );
  return rows[0] || null;
}

async function inTx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

app.get("/api/cvs", requireUser, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.*, (SELECT max(version_no) FROM cv_versions v WHERE v.cv_id = c.id) AS latest_version
     FROM cvs c WHERE c.user_id = $1 ORDER BY c.updated_at DESC`, [req.user.id]
  );
  res.json({ cvs: rows.map(cvRow) });
}));

app.post("/api/cvs", requireUser, wrap(async (req, res) => {
  const title = String(req.body.title || "").trim().slice(0, 120) || "Untitled CV";
  const content = cleanContent(req.body.content);
  const design = cleanDesign(req.body.design);
  const note = String(req.body.note || "Created").slice(0, 500);
  const out = await inTx(async (db) => {
    const { rows: [cv] } = await db.query(
      "INSERT INTO cvs (user_id, title) VALUES ($1, $2) RETURNING *", [req.user.id, title]
    );
    const { rows: [v] } = await db.query(
      `INSERT INTO cv_versions (cv_id, version_no, content, design, changes, note)
       VALUES ($1, 1, $2, $3, $4, $5) RETURNING *`,
      [cv.id, content, design, diffKinds(null), note]
    );
    return { cv: cvRow({ ...cv, latest_version: 1 }), version: versionRow(v, true) };
  });
  res.status(201).json(out);
}));

app.get("/api/cvs/:id", requireUser, wrap(async (req, res) => {
  const cv = await ownedCv(pool, req.user.id, req.params.id);
  if (!cv) return res.status(404).json({ error: "CV not found." });
  const { rows: [v] } = await pool.query(
    "SELECT * FROM cv_versions WHERE cv_id = $1 ORDER BY version_no DESC LIMIT 1", [cv.id]
  );
  res.json({ cv: cvRow({ ...cv, latest_version: v ? v.version_no : null }), version: v ? versionRow(v, true) : null });
}));

app.patch("/api/cvs/:id", requireUser, wrap(async (req, res) => {
  const title = String(req.body.title || "").trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: "Title can't be empty." });
  const { rows: [cv] } = await pool.query(
    "UPDATE cvs SET title = $1, updated_at = now() WHERE id = $2 AND user_id = $3 RETURNING *",
    [title, Number(req.params.id) || 0, req.user.id]
  );
  if (!cv) return res.status(404).json({ error: "CV not found." });
  res.json({ cv: cvRow(cv) });
}));

app.delete("/api/cvs/:id", requireUser, wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    "DELETE FROM cvs WHERE id = $1 AND user_id = $2", [Number(req.params.id) || 0, req.user.id]
  );
  if (!rowCount) return res.status(404).json({ error: "CV not found." });
  res.json({ ok: true });
}));

// ----- Versions -----
app.get("/api/cvs/:id/versions", requireUser, wrap(async (req, res) => {
  const cv = await ownedCv(pool, req.user.id, req.params.id);
  if (!cv) return res.status(404).json({ error: "CV not found." });
  const { rows } = await pool.query(
    "SELECT id, version_no, changes, note, created_at FROM cv_versions WHERE cv_id = $1 ORDER BY version_no DESC",
    [cv.id]
  );
  res.json({ versions: rows.map((r) => versionRow(r, false)) });
}));

app.get("/api/cvs/:id/versions/:no", requireUser, wrap(async (req, res) => {
  const cv = await ownedCv(pool, req.user.id, req.params.id);
  if (!cv) return res.status(404).json({ error: "CV not found." });
  const { rows: [v] } = await pool.query(
    "SELECT * FROM cv_versions WHERE cv_id = $1 AND version_no = $2", [cv.id, Number(req.params.no) || 0]
  );
  if (!v) return res.status(404).json({ error: "Version not found." });
  res.json({ version: versionRow(v, true) });
}));

app.post("/api/cvs/:id/versions", requireUser, wrap(async (req, res) => {
  const content = cleanContent(req.body.content);
  const design = cleanDesign(req.body.design);
  const note = String(req.body.note || "").slice(0, 500);
  const out = await inTx(async (db) => {
    const cv = await ownedCv(db, req.user.id, req.params.id, true); // row lock serialises version numbers
    if (!cv) return { status: 404, body: { error: "CV not found." } };
    const { rows: [prev] } = await db.query(
      "SELECT * FROM cv_versions WHERE cv_id = $1 ORDER BY version_no DESC LIMIT 1", [cv.id]
    );
    const prevDoc = prev && { content: prev.content, design: cleanDesign(prev.design) };
    const changes = diffKinds(prevDoc, { content, design });
    if (prev && changes.length === 0) {
      return { status: 200, body: { unchanged: true, version: versionRow(prev, true) } };
    }
    const { rows: [v] } = await db.query(
      `INSERT INTO cv_versions (cv_id, version_no, content, design, changes, note)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [cv.id, (prev ? prev.version_no : 0) + 1, content, design, changes, note]
    );
    await db.query("UPDATE cvs SET updated_at = now() WHERE id = $1", [cv.id]);
    return { status: 201, body: { version: versionRow(v, true) } };
  });
  res.status(out.status).json(out.body);
}));

// ---------- Static frontend ----------
// Career explorer (public: ESCO is open data). Its data files rarely change, so let browsers cache them.
app.get("/vendor/d3.min.js", (req, res) => res.sendFile(path.join(__dirname, "..", "node_modules", "d3", "dist", "d3.min.js"), { maxAge: "7d" }));
app.get("/careers", (req, res) => res.sendFile(path.join(__dirname, "..", "public", "careers.html")));
app.get("/help", (req, res) => res.sendFile(path.join(__dirname, "..", "public", "help.html")));

// ---- ESCO labels in every language (career explorer) ----
const esco = require("./esco");
app.get("/api/esco/search", (req, res) => {
  const q = String(req.query.q || "").slice(0, 80);
  const lang = String(req.query.lang || "all");
  if (lang !== "all" && !esco.isLanguage(lang)) return res.status(400).json({ error: "Unknown language" });
  if (!esco.available()) return res.status(503).json({ error: "Label files missing: run npm run build:esco" });
  res.json(esco.search(q, lang));
});
app.get("/api/esco/names/:kind/:i", (req, res) => {
  const { kind } = req.params;
  const i = Number(req.params.i);
  if (!["occ", "skill"].includes(kind) || !Number.isInteger(i) || i < 0) return res.status(400).json({ error: "Bad request" });
  if (!esco.available()) return res.status(503).json({ error: "Label files missing: run npm run build:esco" });
  res.set("Cache-Control", "public, max-age=3600").json({ names: esco.names(kind, i) });
});
app.use("/esco", express.static(path.join(__dirname, "..", "public", "esco"), { maxAge: "1h" }));
app.use(express.static(path.join(__dirname, "..", "public")));

app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err.type === "entity.too.large") return res.status(413).json({ error: "CV is too large to save." });
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  if (isDatabaseDown(err)) {
    console.error(`Database unavailable: ${err.code || ""} ${err.message}`);
    return res.status(503).set("Retry-After", "5")
      .json({ error: "The database is temporarily unavailable. Your draft is kept in this browser; please try again shortly." });
  }
  console.error(err);
  res.status(500).json({ error: "Something went wrong on the server." });
});

// Connection-level failures (DB stopped, restarting, unreachable) as opposed to query bugs.
function isDatabaseDown(err) {
  const netCodes = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH"];
  const pgCodes = ["57P01", "57P02", "57P03", "08000", "08001", "08003", "08006"]; // shutdown / connection exceptions
  return netCodes.includes(err.code) || pgCodes.includes(err.code) ||
    /Connection terminated|timeout exceeded when trying to connect/i.test(err.message || "");
}

// ---------- Start ----------
// The database may still be starting (e.g. in Docker), so retry for a while before giving up.
async function waitForDatabase(attempts = 30) {
  for (let i = 1; ; i++) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (e) {
      if (i >= attempts) throw e;
      console.log(`Waiting for database (${i}/${attempts}): ${e.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function main() {
  await waitForDatabase();
  await pool.query(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
  await pool.query("DELETE FROM sessions WHERE expires_at < now()");
  const server = app.listen(PORT, HOST, () => console.log(`CV editor listening on http://${HOST}:${PORT}`));

  // Graceful shutdown so container stops/redeploys don't cut requests off mid-way.
  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down…`);
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e) => {
  console.error("Could not start. Is the database running? Try: npm run db:up\n", e.message);
  process.exit(1);
});
