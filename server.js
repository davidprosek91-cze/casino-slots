'use strict';

const crypto = require('crypto');
const path = require('path');

const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const { Pool } = require('pg');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const {
  playSpin,
  calculateWin
} = require('./lib/slots');

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 3000;

function envInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

const CONFIG = {
  startingCredits: envInt('STARTING_CREDITS', 50),
  minBet: 1,
  maxBet: 5000,
  jackpotRate: 0.05,
  jackpotSeed: 1000,
  minWithdrawSatoshi: 100,
  maxWithdrawSatoshi: 1_000_000,
  creditsPerUsdt: envInt('CREDITS_PER_USDT', 10_000_000),
  creditsPerSatoshi: envInt('CREDITS_PER_SATOSHI', 10_000),
  faucetpayCurrency: (process.env.FAUCETPAY_CURRENCY || 'BTC').toUpperCase()
};

// Jackpot ukládáme v setinách kreditů, aby přesně sedělo 5 % i u malých sázek.
const JACKPOT_SCALE = 100;

const FAUCETPAY_BASE_URL = (process.env.FAUCETPAY_BASE_URL || 'https://faucetpay.io')
  .replace(/\/+$/, '');
const FAUCETPAY_MERCHANT_USERNAME = (process.env.FAUCETPAY_MERCHANT_USERNAME || '').trim();
const FAUCETPAY_API_KEY = (process.env.FAUCETPAY_API_KEY || '').trim();

const SESSION_SECRET = process.env.SESSION_SECRET
  || (IS_PRODUCTION ? null : 'dev-only-session-secret-change-me');

if (!SESSION_SECRET) {
  console.error('Chybí SESSION_SECRET. Nastav ho v prostředí (Render ho umí vygenerovat).');
  process.exit(1);
}

if (!process.env.DATABASE_URL) {
  console.error('Chybí DATABASE_URL. Nastav připojení k PostgreSQL (Render ho dodá z databáze).');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: IS_PRODUCTION ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000
});

pool.on('error', error => {
  console.error('Neočekávaná chyba PostgreSQL poolu', error);
});

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: false
}));
app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  store: new PgSession({
    pool,
    createTableIfMissing: true,
    pruneSessionInterval: 60 * 60
  }),
  name: 'faucet_slots.sid',
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: IS_PRODUCTION,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));

const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 180,
  standardHeaders: 'draft-7',
  legacyHeaders: false
});

const moneyLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false
});

app.use('/api', apiLimiter);

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS players (
      id UUID PRIMARY KEY,
      credits BIGINT NOT NULL DEFAULT ${CONFIG.startingCredits},
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS game_state (
      id INTEGER PRIMARY KEY,
      jackpot BIGINT NOT NULL DEFAULT ${CONFIG.jackpotSeed},
      jackpot_centi BIGINT NOT NULL DEFAULT ${CONFIG.jackpotSeed * JACKPOT_SCALE},
      total_visitors BIGINT NOT NULL DEFAULT 0
    );

    ALTER TABLE game_state
      ADD COLUMN IF NOT EXISTS total_visitors BIGINT;

    UPDATE game_state
    SET total_visitors = COALESCE(total_visitors, 0)
    WHERE id = 1 AND total_visitors IS NULL;

    INSERT INTO game_state (id, jackpot, jackpot_centi, total_visitors)
    VALUES (1, ${CONFIG.jackpotSeed}, ${CONFIG.jackpotSeed * JACKPOT_SCALE}, 0)
    ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS ledger (
      id BIGSERIAL PRIMARY KEY,
      player_id UUID REFERENCES players(id),
      kind TEXT NOT NULL,
      delta BIGINT NOT NULL,
      balance_after BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS deposits (
      order_id TEXT PRIMARY KEY,
      player_id UUID NOT NULL REFERENCES players(id),
      amount_usdt NUMERIC(18, 8) NOT NULL,
      credits BIGINT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      faucetpay_token TEXT,
      faucetpay_txn_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      credited_at TIMESTAMPTZ
    );

    ALTER TABLE deposits
      ADD COLUMN IF NOT EXISTS faucetpay_txn_id TEXT;

    CREATE INDEX IF NOT EXISTS deposits_player_idx
      ON deposits (player_id, status);

    CREATE UNIQUE INDEX IF NOT EXISTS deposits_txn_idx
      ON deposits (faucetpay_txn_id)
      WHERE faucetpay_txn_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS withdrawals (
      id BIGSERIAL PRIMARY KEY,
      player_id UUID NOT NULL REFERENCES players(id),
      address TEXT NOT NULL,
      amount_satoshi BIGINT NOT NULL,
      credits BIGINT NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      payout_id TEXT,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS withdrawals_player_idx
      ON withdrawals (player_id, created_at DESC);
  `);
}

async function getOrCreatePlayer(req, db = pool) {
  if (req.session.playerId) {
    const result = await db.query(
      `UPDATE players
       SET last_seen = NOW()
       WHERE id = $1
       RETURNING id, credits`,
      [req.session.playerId]
    );

    if (result.rowCount) return result.rows[0];

    delete req.session.playerId;
  }

  const id = crypto.randomUUID();

  const result = await db.query(
    `INSERT INTO players (id, credits)
     VALUES ($1, $2)
     RETURNING id, credits`,
    [id, CONFIG.startingCredits]
  );

  req.session.playerId = id;

  return result.rows[0];
}

function publicConfig() {
  return {
    minBet: CONFIG.minBet,
    maxBet: CONFIG.maxBet,
    creditsPerUsdt: CONFIG.creditsPerUsdt,
    creditsPerSatoshi: CONFIG.creditsPerSatoshi,
    minWithdrawSatoshi: CONFIG.minWithdrawSatoshi,
    maxWithdrawSatoshi: CONFIG.maxWithdrawSatoshi,
    faucetpayCurrency: CONFIG.faucetpayCurrency,
    merchantUsername: FAUCETPAY_MERCHANT_USERNAME || null
  };
}

function getBaseUrl(req) {
  const configured = (process.env.APP_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').trim();

  if (configured) return configured.replace(/\/+$/, '');

  return `${req.protocol}://${req.get('host')}`;
}

async function faucetPayVerifyPayment(token) {
  const response = await fetch(
    `${FAUCETPAY_BASE_URL}/merchant/get-payment/${encodeURIComponent(token)}`,
    {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000)
    }
  );

  const body = await response.text();

  if (!response.ok) {
    console.error('FaucetPay verify HTTP', response.status, body.slice(0, 500));
    return null;
  }

  let data;

  try {
    data = JSON.parse(body);
  } catch {
    console.error('FaucetPay verify: neplatný JSON', body.slice(0, 500));
    return null;
  }

  if (data.valid !== true && data.valid !== 'true') {
    console.error('FaucetPay verify: platba není validní', body.slice(0, 500));
    return null;
  }

  return data;
}

async function faucetPaySend({ to, amount, currency, refId }) {
  const params = new URLSearchParams({
    api_key: FAUCETPAY_API_KEY,
    amount: String(amount),
    to,
    currency
  });

  if (refId) params.set('ref_id', String(refId));

  const response = await fetch(`${FAUCETPAY_BASE_URL}/api/v1/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
    signal: AbortSignal.timeout(20_000)
  });

  const body = await response.text();

  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`FaucetPay vrátil neplatnou odpověď (HTTP ${response.status}).`);
  }
}

// ------------------------------------------------------------------
//  Herní API
// ------------------------------------------------------------------

app.get('/api/state', async (req, res) => {
  try {
    const player = await getOrCreatePlayer(req);

    const [jackpotResult, onlineResult, depositsResult, visitorResult] = await Promise.all([
      pool.query('SELECT jackpot_centi, total_visitors FROM game_state WHERE id = 1'),
      pool.query(
        `SELECT COUNT(*)::int AS count
         FROM players
         WHERE last_seen > NOW() - INTERVAL '5 minutes'`
      ),
      pool.query(
        `SELECT COALESCE(SUM(credits), 0)::bigint AS total
         FROM deposits
         WHERE player_id = $1 AND status = 'paid'`,
        [player.id]
      ),
      pool.query(
        `SELECT total_visitors FROM game_state WHERE id = 1`
      )
    ]);

    // Increase total visitors if this is a new player
    if (visitorResult.rows[0].total_visitors === 0) {
      await pool.query(
        `UPDATE game_state SET total_visitors = total_visitors + 1 WHERE id = 1`
      );
    }

    res.json({
      success: true,
      credits: Number(player.credits),
      depositCredits: Number(depositsResult.rows[0].total),
      jackpot: Number(jackpotResult.rows[0].jackpot_centi) / JACKPOT_SCALE,
      online: onlineResult.rows[0].count,
      totalVisitors: Number(visitorResult.rows[0].total_visitors),
      config: publicConfig()
    });
  } catch (error) {
    console.error('GET /api/state', error);
    res.status(500).json({ success: false, error: 'Server error' });
  }
});

app.get('/api/jackpot', async (req, res) => {
  try {
    const result = await pool.query('SELECT jackpot_centi FROM game_state WHERE id = 1');

    res.json({
      success: true,
      jackpotCredits: Number(result.rows[0].jackpot_centi) / JACKPOT_SCALE
    });
  } catch (error) {
    console.error('GET /api/jackpot', error);
    res.status(500).json({ success: false, error: 'Jackpot není dostupný.' });
  }
});

app.post('/api/spin', async (req, res) => {
  const bet = Number(req.body.bet);

  if (!Number.isSafeInteger(bet) || bet < CONFIG.minBet || bet > CONFIG.maxBet) {
    return res.status(400).json({
      success: false,
      error: `Neplatná sázka. Zadej celé číslo od ${CONFIG.minBet} do ${CONFIG.maxBet}.`
    });
  }

  const spin = playSpin();
  const wheel = crypto.randomInt(1, 501);

  const client = await pool.connect();
  let inTransaction = false;

  try {
    await client.query('BEGIN');
    inTransaction = true;

    const player = await getOrCreatePlayer(req, client);

    const balanceResult = await client.query(
      'SELECT credits FROM players WHERE id = $1 FOR UPDATE',
      [player.id]
    );

    const balance = Number(balanceResult.rows[0].credits);

    if (balance < bet) {
      await client.query('ROLLBACK');
      inTransaction = false;

      return res.status(400).json({
        success: false,
        error: 'Nemáš dostatek kreditů.'
      });
    }

    const jackpotResult = await client.query(
      'SELECT jackpot_centi FROM game_state WHERE id = 1 FOR UPDATE'
    );

    let jackpotCenti = Number(jackpotResult.rows[0].jackpot_centi);
    jackpotCenti += Math.round(bet * CONFIG.jackpotRate * JACKPOT_SCALE);

    let jackpotWin = 0;

    if (spin.jackpotHit) {
      // Vyplácíme celé kredity; případné setiny zůstávají v novém fondu.
      jackpotWin = Math.floor(jackpotCenti / JACKPOT_SCALE);
      jackpotCenti = CONFIG.jackpotSeed * JACKPOT_SCALE;
    }

    const regularWin = calculateWin(spin.totalUnits, bet, wheel);
    const win = spin.jackpotHit ? jackpotWin : regularWin;
    const newBalance = balance - bet + win;

    await client.query(
      'UPDATE players SET credits = $1 WHERE id = $2',
      [newBalance, player.id]
    );

    await client.query(
      `UPDATE game_state
       SET jackpot_centi = $1,
           jackpot = $2
       WHERE id = 1`,
      [jackpotCenti, Math.floor(jackpotCenti / JACKPOT_SCALE)]
    );

    await client.query(
      `INSERT INTO ledger (player_id, kind, delta, balance_after)
       VALUES ($1, 'spin', $2, $3)`,
      [player.id, -bet + win, newBalance]
    );

    await client.query('COMMIT');
    inTransaction = false;

    res.json({
      success: true,
      bet,
      wheel,
      startGrid: spin.startGrid,
      steps: spin.steps,
      grid: spin.grid,
      cascadeCount: spin.cascadeCount,
      jackpotHit: spin.jackpotHit,
      regularWin,
      jackpotWin,
      win,
      credits: newBalance,
      jackpot: jackpotCenti / JACKPOT_SCALE
    });
  } catch (error) {
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('ROLLBACK /api/spin', rollbackError);
      }
    }

    console.error('POST /api/spin', error);
    res.status(500).json({ success: false, error: 'Chyba při otáčení.' });
  } finally {
    client.release();
  }
});

// Zpětná kompatibilita pro starší klienty. Jackpot se nyní přičítá
// a vyplácí atomicky přímo v /api/spin.
app.post('/api/jackpot/contribute', async (req, res) => {
  try {
    const result = await pool.query('SELECT jackpot_centi FROM game_state WHERE id = 1');

    res.json({
      success: true,
      jackpotCredits: Number(result.rows[0].jackpot_centi) / JACKPOT_SCALE,
      legacy: true
    });
  } catch (error) {
    console.error('POST /api/jackpot/contribute', error);
    res.status(500).json({ success: false, error: 'Jackpot není dostupný.' });
  }
});

app.post('/api/jackpot/claim', (req, res) => {
  res.status(410).json({
    success: false,
    error: 'Jackpot se vyplácí automaticky při serverovém spinu. Obnov stránku.'
  });
});

app.get('/api/balance', async (req, res) => {
  try {
    const player = await getOrCreatePlayer(req);

    const deposits = await pool.query(
      `SELECT COALESCE(SUM(credits), 0)::bigint AS total
       FROM deposits
       WHERE player_id = $1 AND status = 'paid'`,
      [player.id]
    );

    res.json({
      success: true,
      credits: Number(player.credits),
      depositCredits: Number(deposits.rows[0].total)
    });
  } catch (error) {
    console.error('GET /api/balance', error);
    res.status(500).json({ success: false, error: 'Server error' });
  }
});

// ------------------------------------------------------------------
//  FaucetPay – vklady
// ------------------------------------------------------------------

app.post('/api/deposit/create', moneyLimiter, async (req, res) => {
  const requestedAmount = Number(req.body.amountUSDT ?? req.body.amountUsdt);
  const amountUsdt = Math.round(requestedAmount * 100) / 100;

  if (
    !Number.isFinite(amountUsdt) ||
    amountUsdt < 0.01 ||
    amountUsdt > 100_000
  ) {
    return res.status(400).json({
      success: false,
      error: 'Zadej částku od 0,01 do 100 000 USDT.'
    });
  }

  if (!FAUCETPAY_MERCHANT_USERNAME) {
    return res.status(503).json({
      success: false,
      error: 'FaucetPay merchant není nakonfigurovaný (FAUCETPAY_MERCHANT_USERNAME).'
    });
  }

  try {
    const player = await getOrCreatePlayer(req);
    const credits = Math.round(amountUsdt * CONFIG.creditsPerUsdt);

    if (!Number.isSafeInteger(credits) || credits <= 0) {
      return res.status(400).json({ success: false, error: 'Neplatná částka.' });
    }

    const orderId = crypto.randomBytes(12).toString('hex');
    const baseUrl = getBaseUrl(req);

    await pool.query(
      `INSERT INTO deposits (order_id, player_id, amount_usdt, credits)
       VALUES ($1, $2, $3, $4)`,
      [orderId, player.id, amountUsdt, credits]
    );

    res.json({
      success: true,
      orderId,
      checkout: {
        action: `${FAUCETPAY_BASE_URL}/merchant/webscr`,
        fields: {
          merchant_username: FAUCETPAY_MERCHANT_USERNAME,
          item_description: `Faucet Slots – dobití ${credits} kreditů`,
          amount1: amountUsdt.toFixed(2),
          currency1: 'USDT',
          currency2: '',
          custom: orderId,
          callback_url: `${baseUrl}/api/faucetpay/callback`,
          success_url: `${baseUrl}/?deposit=success`,
          cancel_url: `${baseUrl}/?deposit=cancel`
        }
      }
    });
  } catch (error) {
    console.error('POST /api/deposit/create', error);
    res.status(500).json({
      success: false,
      error: 'Platební objednávku se nepodařilo vytvořit.'
    });
  }
});

async function handleFaucetPayCallback(req, res) {
  const token = String(req.query.token || req.body.token || '').trim();
  const requestOrderId = String(req.query.custom || req.body.custom || '').trim();

  if (!token) {
    return res.status(400).json({ success: false, error: 'Chybí token platby.' });
  }

  try {
    const payment = await faucetPayVerifyPayment(token);

    if (!payment) {
      return res.status(400).json({ success: false, error: 'Platba nebyla ověřena.' });
    }

    if (
      FAUCETPAY_MERCHANT_USERNAME &&
      String(payment.merchant_username || '').toLowerCase()
        !== FAUCETPAY_MERCHANT_USERNAME.toLowerCase()
    ) {
      console.error('FaucetPay callback: cizí merchant', payment.merchant_username);
      return res.status(400).json({ success: false, error: 'Neplatný merchant.' });
    }

    if (String(payment.currency1 || '').toUpperCase() !== 'USDT') {
      console.error('FaucetPay callback: neočekávaná měna', payment.currency1);
      return res.status(400).json({ success: false, error: 'Neplatná měna platby.' });
    }

    const orderId = String(payment.custom || '').trim();

    if (!orderId) {
      return res.status(400).json({ success: false, error: 'Chybí custom (order id).' });
    }

    if (requestOrderId && requestOrderId !== orderId) {
      console.error('FaucetPay callback: custom nesouhlasí', { requestOrderId, orderId });
      return res.status(400).json({ success: false, error: 'Objednávka nesouhlasí.' });
    }

    const transactionId = String(payment.transaction_id || '').trim();

    if (!transactionId) {
      return res.status(400).json({ success: false, error: 'Chybí ID transakce.' });
    }

    const orderResult = await pool.query(
      `SELECT order_id, player_id, amount_usdt, credits, status
       FROM deposits
       WHERE order_id = $1`,
      [orderId]
    );

    if (!orderResult.rowCount) {
      console.error('FaucetPay callback: neznámá objednávka', orderId);
      return res.status(404).json({ success: false, error: 'Neznámá objednávka.' });
    }

    const order = orderResult.rows[0];

    if (order.status === 'paid') {
      return res.json({ success: true, alreadyCredited: true });
    }

    const paidAmount = Number(payment.amount1);

    if (
      !Number.isFinite(paidAmount) ||
      paidAmount + 0.005 < Number(order.amount_usdt)
    ) {
      console.error('FaucetPay callback: částka nesouhlasí', {
        orderId,
        expected: order.amount_usdt,
        received: payment.amount1
      });
      return res.status(400).json({ success: false, error: 'Částka platby nesouhlasí.' });
    }

    const usedTransaction = await pool.query(
      'SELECT order_id FROM deposits WHERE faucetpay_txn_id = $1',
      [transactionId]
    );

    if (usedTransaction.rowCount) {
      if (usedTransaction.rows[0].order_id === orderId) {
        return res.json({ success: true, alreadyCredited: true });
      }

      console.error('FaucetPay callback: transakce už patří jiné objednávce', transactionId);
      return res.status(400).json({ success: false, error: 'Transakce už byla použita.' });
    }

    const client = await pool.connect();
    let inTransaction = false;

    try {
      await client.query('BEGIN');
      inTransaction = true;

      const updated = await client.query(
        `UPDATE deposits
         SET status = 'paid',
             faucetpay_token = $2,
             faucetpay_txn_id = $3,
             credited_at = NOW()
         WHERE order_id = $1 AND status = 'pending'
         RETURNING player_id, credits`,
        [orderId, token, transactionId]
      );

      if (!updated.rowCount) {
        await client.query('COMMIT');
        inTransaction = false;
        return res.json({ success: true, alreadyCredited: true });
      }

      const balanceResult = await client.query(
        `UPDATE players
         SET credits = credits + $1
         WHERE id = $2
         RETURNING credits`,
        [updated.rows[0].credits, updated.rows[0].player_id]
      );

      await client.query(
        `INSERT INTO ledger (player_id, kind, delta, balance_after)
         VALUES ($1, 'deposit', $2, $3)`,
        [
          updated.rows[0].player_id,
          updated.rows[0].credits,
          balanceResult.rows[0].credits
        ]
      );

      await client.query('COMMIT');
      inTransaction = false;

      res.json({ success: true, credits: Number(balanceResult.rows[0].credits) });
    } catch (error) {
      if (inTransaction) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('ROLLBACK /api/faucetpay/callback', rollbackError);
        }
      }

      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('FaucetPay callback', error);
    res.status(500).json({ success: false, error: 'Callback se nepodařilo zpracovat.' });
  }
}

app.get('/api/faucetpay/callback', handleFaucetPayCallback);
app.post('/api/faucetpay/callback', handleFaucetPayCallback);

// ------------------------------------------------------------------
//  FaucetPay – výběry
// ------------------------------------------------------------------

app.post('/api/withdraw', moneyLimiter, async (req, res) => {
  const address = String(req.body.address || '').trim();
  const amountSatoshi = Number(req.body.amountSat);

  if (address.length < 3 || address.length > 256) {
    return res.status(400).json({
      success: false,
      error: 'Zadej platnou FaucetPay adresu nebo e-mail.'
    });
  }

  if (
    !Number.isSafeInteger(amountSatoshi) ||
    amountSatoshi < CONFIG.minWithdrawSatoshi ||
    amountSatoshi > CONFIG.maxWithdrawSatoshi
  ) {
    return res.status(400).json({
      success: false,
      error: `Výběr musí být celé číslo od ${CONFIG.minWithdrawSatoshi} do ${CONFIG.maxWithdrawSatoshi} satoshi.`
    });
  }

  if (!FAUCETPAY_API_KEY) {
    return res.status(503).json({
      success: false,
      error: 'FaucetPay výběry nejsou nakonfigurované (FAUCETPAY_API_KEY).'
    });
  }

  const requiredCredits = amountSatoshi * CONFIG.creditsPerSatoshi;

  if (!Number.isSafeInteger(requiredCredits)) {
    return res.status(400).json({ success: false, error: 'Neplatná částka.' });
  }

  const client = await pool.connect();
  let inTransaction = false;
  let withdrawalId = null;

  try {
    await client.query('BEGIN');
    inTransaction = true;

    const player = await getOrCreatePlayer(req, client);

    const balanceResult = await client.query(
      'SELECT credits FROM players WHERE id = $1 FOR UPDATE',
      [player.id]
    );

    if (Number(balanceResult.rows[0].credits) < requiredCredits) {
      await client.query('ROLLBACK');
      inTransaction = false;

      return res.status(400).json({
        success: false,
        error: `Nemáš dost kreditů. Potřebuješ ${requiredCredits}.`
      });
    }

    const balanceAfter = Number(balanceResult.rows[0].credits) - requiredCredits;

    await client.query(
      'UPDATE players SET credits = $1 WHERE id = $2',
      [balanceAfter, player.id]
    );

    const withdrawalResult = await client.query(
      `INSERT INTO withdrawals
       (player_id, address, amount_satoshi, credits, currency)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [
        player.id,
        address,
        amountSatoshi,
        requiredCredits,
        CONFIG.faucetpayCurrency
      ]
    );

    withdrawalId = withdrawalResult.rows[0].id;

    await client.query(
      `INSERT INTO ledger (player_id, kind, delta, balance_after)
       VALUES ($1, 'withdraw', $2, $3)`,
      [player.id, -requiredCredits, balanceAfter]
    );

    await client.query('COMMIT');
    inTransaction = false;

    let payout;

    try {
      payout = await faucetPaySend({
        to: address,
        amount: amountSatoshi,
        currency: CONFIG.faucetpayCurrency,
        refId: withdrawalId
      });
    } catch (transportError) {
      // Nevíme, zda platba odešla. Kredity zůstávají stržené a výběr
      // zůstává pending – nikdy automaticky nevracíme peníze zpět.
      console.error('FaucetPay send transport error', transportError);

      await pool.query(
        `UPDATE withdrawals
         SET status = 'unknown', error = $2, updated_at = NOW()
         WHERE id = $1`,
        [withdrawalId, String(transportError.message || transportError)]
      );

      return res.status(502).json({
        success: false,
        error: 'Platební brána neodpověděla. Výběr je pozastavený, zkontroluj ho prosím později.'
      });
    }

    if (Number(payout.status) === 200) {
      await pool.query(
        `UPDATE withdrawals
         SET status = 'sent', payout_id = $2, updated_at = NOW()
         WHERE id = $1`,
        [withdrawalId, payout.payout_id ? String(payout.payout_id) : null]
      );

      return res.json({
        success: true,
        payoutId: payout.payout_id ? String(payout.payout_id) : null,
        credits: balanceAfter
      });
    }

    // FaucetPay výplatu odmítl – kredity vrátíme atomicky spolu se stavem.
    await client.query('BEGIN');
    inTransaction = true;

    const refund = await client.query(
      'UPDATE players SET credits = credits + $1 WHERE id = $2 RETURNING credits',
      [requiredCredits, player.id]
    );

    await client.query(
      `UPDATE withdrawals
       SET status = 'failed', error = $2, updated_at = NOW()
       WHERE id = $1`,
      [withdrawalId, String(payout.message || 'FaucetPay výplatu odmítl.')]
    );

    await client.query(
      `INSERT INTO ledger (player_id, kind, delta, balance_after)
       VALUES ($1, 'withdraw_refund', $2, $3)`,
      [player.id, requiredCredits, refund.rows[0].credits]
    );

    await client.query('COMMIT');
    inTransaction = false;

    return res.status(400).json({
      success: false,
      error: String(payout.message || 'FaucetPay výplatu odmítl.'),
      credits: Number(refund.rows[0].credits)
    });
  } catch (error) {
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('ROLLBACK /api/withdraw', rollbackError);
      }
    }

    console.error('POST /api/withdraw', error);
    res.status(500).json({ success: false, error: 'Výběr se nezdařil.' });
  } finally {
    client.release();
  }
});

// ------------------------------------------------------------------
//  Health
// ------------------------------------------------------------------

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (error) {
    console.error('GET /health', error);
    res.status(503).json({ ok: false });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ success: true, ok: true });
});

app.use('/api', (req, res) => {
  res.status(404).json({ success: false, error: 'Endpoint neexistuje.' });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  console.error('Unhandled error', error);
  res.status(500).json({ success: false, error: 'Server error' });
});

// ------------------------------------------------------------------
//  Start
// ------------------------------------------------------------------

async function start() {
  const maxAttempts = 10;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await initDatabase();
      break;
    } catch (error) {
      console.error(`Init DB (${attempt}/${maxAttempts})`, error.message);

      if (attempt === maxAttempts) {
        console.error('Databázi se nepodařilo inicializovat. Ukončuji.');
        process.exit(1);
      }

      await delay(3000);
    }
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Faucet Slots běží na portu ${PORT}`);
  });

  const shutdown = signal => {
    console.log(`${signal} – ukončuji server…`);

    server.close(async () => {
      try {
        await pool.end();
      } finally {
        process.exit(0);
      }
    });

    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start();

module.exports = app;
