/**
 * Lumea Scratch Ticket — Backend API
 * ============================================================
 * Node.js + Express + SQLite (swap for PostgreSQL in production)
 *
 * Endpoints:
 *   POST /api/scratch/assign   — Assign a prize to a visitor
 *   POST /api/scratch/reveal   — Mark ticket as revealed
 *   POST /api/scratch/redeem   — Validate & redeem a code at checkout
 *   GET  /api/scratch/admin    — Admin stats (protected)
 *
 * Environment variables (create a .env file):
 *   PORT=3001
 *   ADMIN_SECRET=change-me
 *   DB_PATH=./lumea_scratch.db    (or DATABASE_URL for Postgres)
 * ============================================================
 */

'use strict';

const express = require('express');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json());

/* ── CORS — tighten in production ── */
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
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS tickets (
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
  );

  CREATE INDEX IF NOT EXISTS idx_tickets_code        ON tickets(code);
  CREATE INDEX IF NOT EXISTS idx_tickets_visitor     ON tickets(visitor_id);
  CREATE INDEX IF NOT EXISTS idx_tickets_fingerprint ON tickets(fingerprint);

  CREATE TABLE IF NOT EXISTS monthly_rare (
    month_key   TEXT NOT NULL,    -- 'YYYY-MM'
    pct         INTEGER NOT NULL, -- 5, 10, or 15
    ticket_id   TEXT NOT NULL,
    PRIMARY KEY (month_key, pct)
  );
`);

/* ── Prize configuration ── */
const RARE_PRIZES = [15, 10, 5]; // checked in descending order
const DEFAULT_PRIZE_PCT = 2;
const CODE_EXPIRY_DAYS = 14;

/* ── Helpers ── */
function currentMonthKey() {
  return new Date().toISOString().slice(0, 7); // 'YYYY-MM'
}

function generateCode(pct) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let r = '';
  for (let i = 0; i < 6; i++) r += chars[Math.floor(Math.random() * chars.length)];
  return `LUMEA-${pct}-${r}`;
}

function expiresAt(days) {
  const d = new Date();
  d.setDate(d.getDate() + (days || CODE_EXPIRY_DAYS));
  return d.toISOString();
}

function formatExpDisplay(isoDate) {
  const d = new Date(isoDate);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function getVisitorId(req) {
  // Use session cookie if present, otherwise generate one
  let id = req.cookies?.lumea_vid;
  if (!id) {
    id = crypto.randomUUID();
  }
  return id;
}

function getIp(req) {
  return (
    req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
    req.socket?.remoteAddress ||
    'unknown'
  );
}

/* ── Cookie middleware (simple, no cookie-parser dep) ── */
app.use((req, _res, next) => {
  req.cookies = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach(pair => {
    const [k, ...v] = pair.trim().split('=');
    if (k) req.cookies[k.trim()] = decodeURIComponent(v.join('='));
  });
  next();
});

/* ─────────────────────────────────────────────────────────
   POST /api/scratch/assign
   Body: { fp: string (browser fingerprint), ts: number }
   Returns: { pct, code, expires, id }
───────────────────────────────────────────────────────── */
app.post('/api/scratch/assign', (req, res) => {
  const { fp } = req.body || {};
  const ip = getIp(req);
  const visitorId = getVisitorId(req);

  /* ── Anti-abuse: check if visitor already has a ticket ── */
  const existing = db.prepare(`
    SELECT id, pct, code, expires_at FROM tickets
    WHERE visitor_id = ? OR fingerprint = ?
    LIMIT 1
  `).get(visitorId, fp || '');

  if (existing) {
    // Return existing prize — do not generate a new one
    return res.json({
      pct: existing.pct,
      code: existing.code,
      expires: formatExpDisplay(existing.expires_at),
      id: existing.id,
      returning: true,
    });
  }

  /* ── Determine prize ── */
  const month = currentMonthKey();
  let assignedPct = DEFAULT_PRIZE_PCT;

  // Check rare prize availability (server is authoritative)
  const assignRare = db.transaction((monthKey) => {
    for (const pct of RARE_PRIZES) {
      const taken = db.prepare(
        'SELECT ticket_id FROM monthly_rare WHERE month_key = ? AND pct = ?'
      ).get(monthKey, pct);

      if (!taken) {
        // Rare prize available — use random chance
        // (1 winner per month per tier, triggered only when no winner yet)
        // We use a small probability per visitor; once assigned it's locked.
        const roll = Math.random();
        const threshold = pct === 15 ? 0.02 : pct === 10 ? 0.03 : 0.05;
        if (roll < threshold) {
          return pct;
        }
      }
    }
    return DEFAULT_PRIZE_PCT;
  });

  assignedPct = assignRare(month);

  /* ── Generate unique code ── */
  let code;
  let attempts = 0;
  do {
    code = generateCode(assignedPct);
    attempts++;
    if (attempts > 20) { assignedPct = DEFAULT_PRIZE_PCT; }
  } while (
    db.prepare('SELECT id FROM tickets WHERE code = ?').get(code) && attempts < 50
  );

  const ticketId = crypto.randomUUID();
  const now = new Date().toISOString();
  const exp = expiresAt(CODE_EXPIRY_DAYS);

  /* ── Persist ticket ── */
  const insert = db.transaction(() => {
    db.prepare(`
      INSERT INTO tickets (id, visitor_id, fingerprint, ip_address, pct, code, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ticketId, visitorId, fp || null, ip, assignedPct, code, now, exp);

    if (assignedPct !== DEFAULT_PRIZE_PCT) {
      db.prepare(`
        INSERT OR IGNORE INTO monthly_rare (month_key, pct, ticket_id)
        VALUES (?, ?, ?)
      `).run(month, assignedPct, ticketId);
    }
  });

  insert();

  /* ── Set visitor cookie ── */
  res.setHeader('Set-Cookie', `lumea_vid=${visitorId};Max-Age=${60 * 60 * 24 * 30};Path=/;SameSite=Lax;HttpOnly`);

  return res.json({
    pct: assignedPct,
    code,
    expires: formatExpDisplay(exp),
    id: ticketId,
  });
});

/* ─────────────────────────────────────────────────────────
   POST /api/scratch/reveal
   Body: { id: string, fp: string }
───────────────────────────────────────────────────────── */
app.post('/api/scratch/reveal', (req, res) => {
  const { id } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing ticket id' });

  db.prepare('UPDATE tickets SET revealed = 1 WHERE id = ?').run(id);
  return res.json({ ok: true });
});

/* ─────────────────────────────────────────────────────────
   POST /api/scratch/redeem
   Called by your Shopify checkout webhook or discount app.
   Body: { code: string }
   Returns: { valid, pct, message }
───────────────────────────────────────────────────────── */
app.post('/api/scratch/redeem', (req, res) => {
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ error: 'Missing code' });

  const ticket = db.prepare(`
    SELECT id, pct, expires_at, redeemed FROM tickets WHERE code = ?
  `).get(code.toUpperCase().trim());

  if (!ticket) {
    return res.json({ valid: false, message: 'Code not found' });
  }

  if (ticket.redeemed) {
    return res.json({ valid: false, message: 'Code already used' });
  }

  if (new Date(ticket.expires_at) < new Date()) {
    return res.json({ valid: false, message: 'Code expired' });
  }

  /* ── Mark as redeemed ── */
  db.prepare(`
    UPDATE tickets SET redeemed = 1, redeemed_at = ? WHERE id = ?
  `).run(new Date().toISOString(), ticket.id);

  return res.json({
    valid: true,
    pct: ticket.pct,
    message: `${ticket.pct}% extra discount applied`,
  });
});

/* ─────────────────────────────────────────────────────────
   GET /api/scratch/admin
   Protected by ADMIN_SECRET header or query param.
───────────────────────────────────────────────────────── */
app.get('/api/scratch/admin', (req, res) => {
  const secret = req.headers['x-admin-secret'] || req.query.secret;
  if (secret !== (process.env.ADMIN_SECRET || 'change-me')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const month = currentMonthKey();

  const totals = db.prepare(`
    SELECT pct, COUNT(*) as count,
           SUM(redeemed) as redeemed
    FROM tickets
    GROUP BY pct
  `).all();

  const rareMonth = db.prepare(`
    SELECT mr.pct, t.code, t.created_at, t.redeemed
    FROM monthly_rare mr
    JOIN tickets t ON t.id = mr.ticket_id
    WHERE mr.month_key = ?
  `).all(month);

  const recent = db.prepare(`
    SELECT id, pct, code, created_at, expires_at, revealed, redeemed
    FROM tickets ORDER BY created_at DESC LIMIT 20
  `).all();

  return res.json({ month, totals, rareMonth, recent });
});

/* ── Start server ── */
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`[LumeaScratch] API listening on port ${PORT}`);
});

module.exports = app;
