/**
 * Lumea Scratch Ticket — Backend API (Render-compatible)
 * Uses sqlite3 instead of better-sqlite3 for compatibility
 */

'use strict';

const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json());

/* ── CORS ── */
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* ── Database ── */
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'lumea_scratch.db');
const db = new sqlite3.Database(DB_PATH);

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS tickets (
    id          TEXT PRIMARY KEY,
    visitor_id  TEXT NOT NULL,
    fingerprint TEXT,
    ip_address  TEXT,
    pct         INTEGER NOT NULL,
    code        TEXT NOT NULL UNIQUE,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    revealed    INTEGER DEFAULT 0,
    redeemed    INTEGER DEFAULT 0,
    redeemed_at TEXT
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_tickets_code ON tickets(code)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_tickets_visitor ON tickets(visitor_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_tickets_fp ON tickets(fingerprint)`);
  db.run(`CREATE TABLE IF NOT EXISTS monthly_rare (
    month_key   TEXT NOT NULL,
    pct         INTEGER NOT NULL,
    ticket_id   TEXT NOT NULL,
    PRIMARY KEY (month_key, pct)
  )`);
});

/* ── Helpers ── */
const RARE_PRIZES = [15, 10, 5];
const DEFAULT_PCT = 2;
const EXPIRY_DAYS = 14;

function currentMonth() { return new Date().toISOString().slice(0, 7); }

function generateCode(pct) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let r = '';
  for (let i = 0; i < 6; i++) r += chars[Math.floor(Math.random() * chars.length)];
  return `LUMEA-${pct}-${r}`;
}

function expiresAt() {
  const d = new Date();
  d.setDate(d.getDate() + EXPIRY_DAYS);
  return d.toISOString();
}

function formatDate(iso) {
  return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function getIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const [k, ...v] = p.trim().split('=');
    if (k) out[k.trim()] = decodeURIComponent(v.join('='));
  });
  return out;
}

function getBrowserFp(req) {
  const body = req.body || {};
  return body.fp || 'unknown';
}

/* ── Promise wrappers for sqlite3 ── */
function dbGet(sql, params) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
  });
}

function dbRun(sql, params) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function(err) { err ? reject(err) : resolve(this); });
  });
}

function dbAll(sql, params) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows));
  });
}

/* ── POST /api/scratch/assign ── */
app.post('/api/scratch/assign', async (req, res) => {
  try {
    const fp = getBrowserFp(req);
    const ip = getIp(req);
    const cookies = parseCookies(req);
    const visitorId = cookies.lumea_vid || crypto.randomUUID();

    // Check existing ticket
    const existing = await dbGet(
      `SELECT id, pct, code, expires_at FROM tickets WHERE visitor_id = ? OR fingerprint = ? LIMIT 1`,
      [visitorId, fp]
    );

    if (existing) {
      return res.json({
        pct: existing.pct, code: existing.code,
        expires: formatDate(existing.expires_at), id: existing.id, returning: true
      });
    }

    // Check rare prize availability
    const month = currentMonth();
    let assignedPct = DEFAULT_PCT;

    for (const pct of RARE_PRIZES) {
      const taken = await dbGet(
        `SELECT ticket_id FROM monthly_rare WHERE month_key = ? AND pct = ?`, [month, pct]
      );
      if (!taken) {
        const thresholds = { 15: 0.02, 10: 0.03, 5: 0.05 };
        if (Math.random() < thresholds[pct]) { assignedPct = pct; break; }
      }
    }

    // Generate unique code
    let code, attempts = 0;
    do {
      code = generateCode(assignedPct);
      const dupe = await dbGet(`SELECT id FROM tickets WHERE code = ?`, [code]);
      if (!dupe) break;
      attempts++;
    } while (attempts < 50);

    const ticketId = crypto.randomUUID();
    const now = new Date().toISOString();
    const exp = expiresAt();

    await dbRun(
      `INSERT INTO tickets (id, visitor_id, fingerprint, ip_address, pct, code, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)`,
      [ticketId, visitorId, fp, ip, assignedPct, code, now, exp]
    );

    if (assignedPct !== DEFAULT_PCT) {
      await dbRun(
        `INSERT OR IGNORE INTO monthly_rare (month_key, pct, ticket_id) VALUES (?,?,?)`,
        [month, assignedPct, ticketId]
      );
    }

    res.setHeader('Set-Cookie', `lumea_vid=${visitorId};Max-Age=${60*60*24*30};Path=/;SameSite=Lax;HttpOnly`);
    return res.json({ pct: assignedPct, code, expires: formatDate(exp), id: ticketId });

  } catch (err) {
    console.error(err);
    // Fallback offline prize
    const pct = 2;
    const code = generateCode(pct);
    return res.json({ pct, code, expires: formatDate(expiresAt()), id: null, offline: true });
  }
});

/* ── POST /api/scratch/reveal ── */
app.post('/api/scratch/reveal', async (req, res) => {
  const { id } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing id' });
  await dbRun(`UPDATE tickets SET revealed = 1 WHERE id = ?`, [id]);
  return res.json({ ok: true });
});

/* ── POST /api/scratch/redeem ── */
app.post('/api/scratch/redeem', async (req, res) => {
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ error: 'Missing code' });

  const ticket = await dbGet(
    `SELECT id, pct, expires_at, redeemed FROM tickets WHERE code = ?`,
    [code.toUpperCase().trim()]
  );

  if (!ticket) return res.json({ valid: false, message: 'Code not found' });
  if (ticket.redeemed) return res.json({ valid: false, message: 'Code already used' });
  if (new Date(ticket.expires_at) < new Date()) return res.json({ valid: false, message: 'Code expired' });

  await dbRun(`UPDATE tickets SET redeemed = 1, redeemed_at = ? WHERE id = ?`, [new Date().toISOString(), ticket.id]);
  return res.json({ valid: true, pct: ticket.pct, message: `${ticket.pct}% extra discount applied` });
});

/* ── GET /api/scratch/admin ── */
app.get('/api/scratch/admin', async (req, res) => {
  const secret = req.headers['x-admin-secret'] || req.query.secret;
  if (secret !== (process.env.ADMIN_SECRET || 'change-me')) return res.status(401).json({ error: 'Unauthorized' });

  const month = currentMonth();
  const totals = await dbAll(`SELECT pct, COUNT(*) as count, SUM(redeemed) as redeemed FROM tickets GROUP BY pct`, []);
  const rareMonth = await dbAll(
    `SELECT mr.pct, t.code, t.created_at, t.redeemed FROM monthly_rare mr JOIN tickets t ON t.id = mr.ticket_id WHERE mr.month_key = ?`,
    [month]
  );
  const recent = await dbAll(
    `SELECT id, pct, code, created_at, expires_at, revealed, redeemed FROM tickets ORDER BY created_at DESC LIMIT 20`, []
  );
  return res.json({ month, totals, rareMonth, recent });
});

/* ── Health check ── */
app.get('/health', (_req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`[LumeaScratch] Running on port ${PORT}`));

module.exports = app;
