'use strict';

const crypto = require('crypto');

const GRID_SIZE = 5;
const MAX_CASCADES = 25;

// Stejné symboly, váhy a výplaty jako v klientské hře.
// Veškeré vyhodnocení běží na serveru, klient dostane jen výsledek.
const SYMBOLS = [
  { id: 'cherry', icon: '🍒', weight: 24.419, payout: 10 },
  { id: 'lemon', icon: '🍋', weight: 20.931, payout: 15 },
  { id: 'bell', icon: '🔔', weight: 17.442, payout: 25 },
  { id: 'diamond', icon: '💎', weight: 11.337, payout: 50 },
  { id: 'seven', icon: '7️⃣', weight: 7.849, payout: 100 },
  { id: 'joker', icon: '🃏', weight: 7.028, payout: 0, wild: 2 },
  { id: 'sparkle', icon: '✨', weight: 5.622, payout: 0, wild: 3 },
  { id: 'lightning', icon: '⚡', weight: 4.076, payout: 0, wild: 5 },
  { id: 'jackpot', icon: '🏆', weight: 1.296, payout: 0, jackpot: true }
];

const WILD_MULTIPLIERS = Object.fromEntries(
  SYMBOLS.filter(symbol => symbol.wild).map(symbol => [symbol.icon, symbol.wild])
);

const PAY_SYMBOLS = SYMBOLS.filter(symbol => symbol.payout > 0);
const JACKPOT_SYMBOL = SYMBOLS.find(symbol => symbol.jackpot);
const TOTAL_WEIGHT = SYMBOLS.reduce((sum, symbol) => sum + symbol.weight, 0);

// Cílové RTP ≈ 98 % celkem: ~93 % běžné výhry + ~5 % příspěvek do jackpotu.
// Původní konstanta v klientském prototypu odpovídala cca 277 % RTP, což by
// při reálných výběrech rychle vyčerpalo merchant účet. Hodnota je ověřená
// simulací 200 000 spinů (průměr 2178 jednotek × průměrné kolo 250,5).
const RTP_SCALE = 0.0000017045;

function isWild(icon) {
  return Object.hasOwn(WILD_MULTIPLIERS, icon);
}

function pickSymbol() {
  // crypto.randomInt je vhodnější než Math.random i pro herní výsledky.
  let value = (crypto.randomInt(0, 1_000_000) / 1_000_000) * TOTAL_WEIGHT;

  for (const symbol of SYMBOLS) {
    value -= symbol.weight;
    if (value < 0) return symbol;
  }

  return SYMBOLS[0];
}

function generateGrid() {
  return Array.from(
    { length: GRID_SIZE },
    () => Array.from({ length: GRID_SIZE }, pickSymbol)
  );
}

function scanLineForSymbol(grid, coords, definition, orientation, matches) {
  const size = GRID_SIZE;

  for (let i = 0; i < coords.length; i++) {
    const position = coords[i];
    const icon = grid[position.row][position.col].icon;

    if (icon !== definition.icon && !isWild(icon)) continue;

    // Začínáme jen na začátku souvislého úseku, aby se stejný úsek
    // nevyhodnotil vícekrát.
    if (i > 0) {
      const previous = coords[i - 1];
      const previousIcon = grid[previous.row][previous.col].icon;
      if (previousIcon === definition.icon || isWild(previousIcon)) continue;
    }

    const cells = [];
    let j = i;

    while (j < coords.length) {
      const current = coords[j];
      const currentIcon = grid[current.row][current.col].icon;
      if (currentIcon !== definition.icon && !isWild(currentIcon)) break;
      cells.push(current);
      j++;
    }

    const baseCount = cells.filter(
      cell => grid[cell.row][cell.col].icon === definition.icon
    ).length;

    if (cells.length < 3 || baseCount < 1) continue;

    const key = `${orientation}:${definition.icon}:${cells
      .map(cell => cell.row * size + cell.col)
      .join(',')}`;

    if (matches.has(key)) continue;

    const wildMultiplier = cells.reduce(
      (max, cell) => Math.max(max, WILD_MULTIPLIERS[grid[cell.row][cell.col].icon] || 1),
      1
    );

    matches.set(key, {
      symbol: definition.icon,
      payout: definition.payout * cells.length * wildMultiplier,
      cells,
      jackpot: false
    });
  }
}

function scanLineForJackpot(grid, coords, orientation, matches) {
  const size = GRID_SIZE;

  for (let i = 0; i < coords.length; i++) {
    const position = coords[i];
    if (grid[position.row][position.col].icon !== JACKPOT_SYMBOL.icon) continue;

    if (i > 0) {
      const previous = coords[i - 1];
      if (grid[previous.row][previous.col].icon === JACKPOT_SYMBOL.icon) continue;
    }

    const cells = [];
    let j = i;

    while (j < coords.length) {
      const current = coords[j];
      if (grid[current.row][current.col].icon !== JACKPOT_SYMBOL.icon) break;
      cells.push(current);
      j++;
    }

    if (cells.length < 3) continue;

    const key = `JACKPOT:${orientation}:${cells
      .map(cell => cell.row * size + cell.col)
      .join(',')}`;

    if (matches.has(key)) continue;

    matches.set(key, {
      symbol: JACKPOT_SYMBOL.icon,
      payout: 0,
      cells,
      jackpot: true
    });
  }
}

function findMatches(grid) {
  const matches = new Map();

  for (let row = 0; row < GRID_SIZE; row++) {
    const coords = Array.from({ length: GRID_SIZE }, (_, col) => ({ row, col }));

    for (const definition of PAY_SYMBOLS) {
      scanLineForSymbol(grid, coords, definition, 'H', matches);
    }

    scanLineForJackpot(grid, coords, 'H', matches);
  }

  for (let col = 0; col < GRID_SIZE; col++) {
    const coords = Array.from({ length: GRID_SIZE }, (_, row) => ({ row, col }));

    for (const definition of PAY_SYMBOLS) {
      scanLineForSymbol(grid, coords, definition, 'V', matches);
    }

    scanLineForJackpot(grid, coords, 'V', matches);
  }

  return [...matches.values()];
}

function evaluateMatches(matches) {
  const winning = new Set();
  let winUnits = 0;
  let jackpotHit = false;

  for (const match of matches) {
    winUnits += match.payout;

    if (match.jackpot) jackpotHit = true;

    for (const position of match.cells) {
      winning.add(position.row * GRID_SIZE + position.col);
    }
  }

  return {
    winUnits,
    winningCells: [...winning].sort((a, b) => a - b),
    jackpotHit
  };
}

function toPublicGrid(grid) {
  return grid.map(row =>
    row.map(symbol => ({ id: symbol.id, icon: symbol.icon }))
  );
}

function collapseGrid(grid, removed) {
  const next = Array.from(
    { length: GRID_SIZE },
    () => Array(GRID_SIZE).fill(null)
  );

  for (let col = 0; col < GRID_SIZE; col++) {
    const survivors = [];

    for (let row = GRID_SIZE - 1; row >= 0; row--) {
      if (!removed.has(row * GRID_SIZE + col)) {
        survivors.push(grid[row][col]);
      }
    }

    const nextColumn = Array.from(
      { length: GRID_SIZE - survivors.length },
      pickSymbol
    ).concat(survivors.reverse());

    for (let row = 0; row < GRID_SIZE; row++) {
      next[row][col] = nextColumn[row];
    }
  }

  return next;
}

/**
 * Odehraje celý spin včetně kaskád.
 * Vrací průběh pro animaci v klientovi a finální čistou mřížku.
 */
function playSpin() {
  let grid = generateGrid();
  const startGrid = toPublicGrid(grid);
  const steps = [];
  let totalUnits = 0;
  let cascadeCount = 0;
  let jackpotHit = false;

  while (cascadeCount < MAX_CASCADES) {
    const matches = findMatches(grid);

    if (!matches.length) break;

    const result = evaluateMatches(matches);
    totalUnits += result.winUnits;
    jackpotHit = jackpotHit || result.jackpotHit;
    cascadeCount++;

    const removed = new Set(result.winningCells);
    grid = collapseGrid(grid, removed);

    steps.push({
      removed: result.winningCells,
      grid: toPublicGrid(grid)
    });
  }

  return {
    startGrid,
    grid: toPublicGrid(grid),
    steps,
    totalUnits,
    cascadeCount,
    jackpotHit
  };
}

/**
 * Přepočet výhry na kredity. Stejný vzorec jako v původní klientské hře:
 * součet výherních jednotek × sázka × násobič kola × RTP_SCALE.
 */
function calculateWin(totalUnits, bet, wheelMultiplier) {
  return Math.round(totalUnits * bet * wheelMultiplier * RTP_SCALE);
}

module.exports = {
  GRID_SIZE,
  MAX_CASCADES,
  SYMBOLS,
  RTP_SCALE,
  findMatches,
  evaluateMatches,
  generateGrid,
  playSpin,
  calculateWin,
  toPublicGrid
};
