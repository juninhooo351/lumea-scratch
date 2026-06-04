/**
 * Lumea Scratch Ticket — Backend API v2
 * Creates real Shopify discount codes via GraphQL API
 */

'use strict';

const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const crypto = require('crypto');
const path = require('path');
const https = require('https');

const app = express();
app.use(express.json());

/* ── CORS ── */
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Admin-Secret');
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
    shopify_id  TEXT,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    revealed    INTEGER DEFAULT 0,
    redeemed    INTEGER DEFAULT 0,
    redeemed_at TEXT
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_code ON tickets(code)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_visitor ON tickets(visitor_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_fp ON tickets(fingerprint)`);
  db.run(`CREATE TABLE IF NOT EXISTS monthly_rare (
    month_key TEXT NOT NULL,
    pct       INTEGER NOT NULL,
    ticket_id TEXT NOT NULL,
    PRIMARY KEY (month_key, pct)
  )`);
});

/* ── Config ── */
const SHOPIFY_STORE = process.env.SHOPIFY_STORE || '';
const SHOPIFY_TOKEN = process.env.SHOPIFY_TOKEN || '';
const RARE_PRIZES   = [20, 15, 5];
const DEFAULT_PCT   = 2;
const EXPIRY_DAYS   = 14;

/* ── Helpers ── */
function currentMonth() { return new Date().toISOString().slice(0, 7); }

function randomSuffix() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let r = '';
  for (let i = 0; i < 6; i++) r += chars[Math.floor(Math.random() * chars.length)];
  return r;
}

function makeCode(pct) { return `LUMEA-${pct}-${randomSuffix()}`; }

function expiresAt() {
  const d = new Date();
  d.setDate(d.getDate() + EXPIRY_DAYS);
  return d.toISOString();
}

function formatDate(iso) {
  return new Date(iso).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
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

/* ── DB promise wrappers ── */
const dbGet = (sql, p) => new Promise((res, rej) => db.get(sql, p, (e, r) => e ? rej(e) : res(r)));
const dbRun = (sql, p) => new Promise((res, rej) => db.run(sql, p, function(e) { e ? rej(e) : res(this); }));
const dbAll = (sql, p) => new Promise((res, rej) => db.all(sql, p, (e, r) => e ? rej(e) : res(r)));

/* ── Shopify GraphQL ── */
async function shopifyGraphQL(query, variables) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ query, variables });
    const options = {
      hostname: SHOPIFY_STORE,
      path: '/admin/api/2024-04/graphql.json',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': SHOPIFY_TOKEN,
        'Content-Length': Buffer.byteLength(body),
      },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/* ── Create Shopify discount code ── */
async function createShopifyDiscount(pct, code, expiresIso) {
  // First create a price rule
  const priceRuleMutation = `
    mutation priceRuleCreate($input: PriceRuleInput!) {
      priceRuleCreate(input: $input) {
        priceRule { id }
        priceRuleUserErrors { message }
      }
    }
  `;

  const endsAt = new Date(expiresIso).toISOString();

  const priceRuleVars = {
    input: {
      title: `Scratch ${pct}% - ${code}`,
      target: "LINE_ITEM",
      value: { percentageValue: -pct },
      allocationMethod: "ACROSS",
      customerSelection: { forAllCustomers: true },
      itemEntitlements: { targetAllLineItems: true },
      combinesWith: {
        orderDiscounts: true,
        productDiscounts: true,
        shippingDiscounts: true,
      },
      usageLimit: 1,
      endsAt: endsAt,
    }
  };

  const priceRuleResult = await shopifyGraphQL(priceRuleMutation, priceRuleVars);
  const errors = priceRuleResult?.data?.priceRuleCreate?.priceRuleUserErrors;
  if (errors && errors.length > 0) throw new Error(errors[0].message);

  const priceRuleId = priceRuleResult?.data?.priceRuleCreate?.priceRule?.id;
  if (!priceRuleId) throw new Error('No price rule ID returned');

  // Then create the discount code
  const discountMutation = `
    mutation discountCodeCreate($priceRuleId: ID!, $code: String!) {
      priceRuleDiscountCodeCreate(priceRuleId: $priceRuleId, code: $code) {
        priceRuleDiscountCode { code }
        userErrors { message }
      }
    }
  `;

  const discountResult = await shopifyGraphQL(discountMutation, { priceRuleId, code });
  const discountErrors = discountResult?.data?.priceRuleDiscountCodeCreate?.userErrors;
  if (discountErrors && discountErrors.length > 0) throw new Error(discountErrors[0].message);

  return priceRuleId;
}

/* ── POST /api/scratch/assign ── */
app.post('/api/scratch/assign', async (req, res) => {
  try {
    const fp = req.body?.fp || 'unknown';
    const ip = getIp(req);
    const cookies = parseCookies(req);
    const visitorId = cookies.lumea_vid || crypto.randomUUID();

    // Check existing
    const existing = await dbGet(
      `SELECT id, pct, code, expires_at FROM tickets WHERE visitor_id = ? OR fingerprint = ? LIMIT 1`,
      [visitorId, fp]
    );
    if (existing) {
      return res.json({ pct: existing.pct, code: existing.code, expires: formatDate(existing.expires_at), id: existing.id, returning: true });
    }

    // Determine prize
    const month = currentMonth();
    let assignedPct = DEFAULT_PCT;
    for (const pct of RARE_PRIZES) {
      const taken = await dbGet(`SELECT ticket_id FROM monthly_rare WHERE month_key = ? AND pct = ?`, [month, pct]);
      if (!taken) {
        const thresholds = { 20: 0.01, 15: 0.02, 5: 0.05 };
        if (Math.random() < thresholds[pct]) { assignedPct = pct; break; }
      }
    }

    // Generate unique code
    let code, attempts = 0;
    do {
      code = makeCode(assignedPct);
      const dupe = await dbGet(`SELECT id FROM tickets WHERE code = ?`, [code]);
      if (!dupe) break;
    } while (++attempts < 50);

    const ticketId = crypto.randomUUID();
    const now = new Date().toISOString();
    const exp = expiresAt();

    // Create in Shopify
    let shopifyId = null;
    if (SHOPIFY_STORE && SHOPIFY_TOKEN) {
      try {
        shopifyId = await createShopifyDiscount(assignedPct, code, exp);
      } catch (shopifyErr) {
        console.error('[Shopify] Failed to create discount:', shopifyErr.message);
        // Continue without Shopify — store locally
      }
    }

    await dbRun(
      `INSERT INTO tickets (id, visitor_id, fingerprint, ip_address, pct, code, shopify_id, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      [ticketId, visitorId, fp, ip, assignedPct, code, shopifyId, now, exp]
    );

    if (assignedPct !== DEFAULT_PCT) {
      await dbRun(`INSERT OR IGNORE INTO monthly_rare (month_key, pct, ticket_id) VALUES (?,?,?)`, [month, assignedPct, ticketId]);
    }

    res.setHeader('Set-Cookie', `lumea_vid=${visitorId};Max-Age=${60*60*24*30};Path=/;SameSite=Lax;HttpOnly`);
    return res.json({ pct: assignedPct, code, expires: formatDate(exp), id: ticketId });

  } catch (err) {
    console.error('[assign error]', err);
    const pct = DEFAULT_PCT;
    return res.json({ pct, code: makeCode(pct), expires: formatDate(expiresAt()), id: null, offline: true });
  }
});

/* ── POST /api/scratch/reveal ── */
app.post('/api/scratch/reveal', async (req, res) => {
  const { id } = req.body || {};
  if (id) await dbRun(`UPDATE tickets SET revealed = 1 WHERE id = ?`, [id]).catch(() => {});
  return res.json({ ok: true });
});

/* ── POST /api/scratch/redeem ── */
app.post('/api/scratch/redeem', async (req, res) => {
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ error: 'Missing code' });
  const ticket = await dbGet(`SELECT id, pct, expires_at, redeemed FROM tickets WHERE code = ?`, [code.toUpperCase().trim()]);
  if (!ticket) return res.json({ valid: false, message: 'Code introuvable' });
  if (ticket.redeemed) return res.json({ valid: false, message: 'Code déjà utilisé' });
  if (new Date(ticket.expires_at) < new Date()) return res.json({ valid: false, message: 'Code expiré' });
  await dbRun(`UPDATE tickets SET redeemed = 1, redeemed_at = ? WHERE id = ?`, [new Date().toISOString(), ticket.id]);
  return res.json({ valid: true, pct: ticket.pct, message: `${ticket.pct}% de réduction appliqué` });
});

/* ── GET /api/scratch/admin ── */
app.get('/api/scratch/admin', async (req, res) => {
  const secret = req.headers['x-admin-secret'] || req.query.secret;
  if (secret !== (process.env.ADMIN_SECRET || 'lumea2026')) return res.status(401).json({ error: 'Non autorisé' });
  const month = currentMonth();
  const totals = await dbAll(`SELECT pct, COUNT(*) as count, SUM(redeemed) as redeemed FROM tickets GROUP BY pct`, []);
  const rareMonth = await dbAll(`SELECT mr.pct, t.code, t.created_at, t.redeemed FROM monthly_rare mr JOIN tickets t ON t.id = mr.ticket_id WHERE mr.month_key = ?`, [month]);
  const recent = await dbAll(`SELECT id, pct, code, created_at, expires_at, revealed, redeemed FROM tickets ORDER BY created_at DESC LIMIT 20`, []);
  return res.json({ month, totals, rareMonth, recent });
});

/* ── Health check ── */
app.get('/health', (_req, res) => res.json({ ok: true, store: SHOPIFY_STORE || 'not configured' }));

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`[LumeaScratch] Running on port ${PORT}`));
module.exports = app;
