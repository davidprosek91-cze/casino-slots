const gridElement = document.getElementById('grid');

const symbols = [
  '🍒','🍋','🔔','💎','7️⃣',
  '🃏','✨','⚡','🏆'
];

let busy = false;

async function api(url, data) {

  const response = await fetch(url, {
    method: data ? 'POST' : 'GET',
    headers: data ? {
      'Content-Type': 'application/json'
    } : {},
    body: data ? JSON.stringify(data) : undefined
  });

  const result = await response.json();

  if (!response.ok) {
    throw new Error(result.error || 'Server error');
  }

  return result;
}

function renderGrid(grid) {

  gridElement.innerHTML = '';

  grid.forEach(row => {

    row.forEach(symbol => {

      const cell = document.createElement('div');

      cell.className = 'cell';
      cell.textContent = symbol.icon;

      gridElement.appendChild(cell);

    });

  });

}

async function refreshState() {

  const data = await api('/api/state');

  document.getElementById('credits').textContent =
    data.credits.toLocaleString('cs-CZ');

  document.getElementById('jackpot').textContent =
    data.jackpot.toLocaleString('cs-CZ');

  document.getElementById('online').textContent =
    data.online;
}

async function spin() {

  if (busy) return;

  const bet = Number(
    document.getElementById('bet').value
  );

  if (!Number.isInteger(bet) || bet < 1 || bet > 5000) {
    document.getElementById('result').textContent =
      'Zadej sázku mezi 1 a 5000 kredity.';
    return;
  }

  busy = true;

  const button = document.getElementById('spin');
  button.disabled = true;

  document.getElementById('result').textContent =
    'Točíme...';

  try {

    const data = await api('/api/spin', { bet });

    renderGrid(data.grid);

    document.getElementById('credits').textContent =
      data.credits.toLocaleString('cs-CZ');

    document.getElementById('jackpot').textContent =
      data.jackpot.toLocaleString('cs-CZ');

    if (data.jackpotWin > 0) {

      document.getElementById('result').textContent =
        `🏆 JACKPOT! +${data.win} virtuálních kreditů`;

    } else if (data.win > 0) {

      document.getElementById('result').textContent =
        `Výhra: +${data.win} virtuálních kreditů`;

    } else {

      document.getElementById('result').textContent =
        'Tentokrát bez výhry. Zkus další spin!';

    }

  } catch (error) {

    document.getElementById('result').textContent =
      error.message;

  } finally {

    busy = false;
    button.disabled = false;

  }
}

document.getElementById('spin').addEventListener(
  'click',
  spin
);

refreshState().catch(console.error);

setInterval(() => {
  refreshState().catch(() => {});
}, 30000);
