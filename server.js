'use strict';

const crypto = require('crypto');
const path = require('path');

let DataType;
try {
  const pgMem = require('pg-mem');
  DataType = pgMem.DataType;
} catch {
  DataType = null;
}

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

// Vytvoření připojení k databázi s bezpečnou chybovou handlers
let pool;
try {
  if (!process.env.DATABASE_URL) {
    console.warn('⚠️ DATABASE_URL není nastaven - server běží bez připojení k databázi');
    console.warn('   Pro plnou funkčnost (vklady, výběry, jackpot) nastav DATABASE_URL.');
    pool = new (require('pg').Pool)({});
  } else {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: IS_PRODUCTION ? { rejectUnauthorized: false } : false,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000
    });
    console.log('✅ Připojeno k PostgreSQL databázi');
  }
} catch (error) {
  console.warn('⚠️ Nepodařilo se vytvořit připojení k databázi');
  console.warn('   Hra běží bez trvalého úložiště - pro testování postačí.');
  pool = new (require('pg').Pool)({});
}

start();
