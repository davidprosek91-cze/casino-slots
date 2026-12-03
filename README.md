# Faucet Slots

Server-authoritative 5×5 automat s kaskádami, sdíleným jackpotem a volitelnou
FaucetPay integrací pro vklady a výběry. Připraveno pro deploy na Render.

## Co je potřeba

- Node.js 20+
- PostgreSQL (Render Blueprint ho vytvoří automaticky)

## Lokální spuštění

```bash
npm install
cp .env.example .env
# uprav DATABASE_URL a SESSION_SECRET
export $(grep -v '^#' .env | xargs)
npm start
```

Aplikace běží na `http://localhost:3000`.

## Deploy na Render

1. Nahraj repo na GitHub.
2. V Render dashboardu zvol **New → Blueprint** a vyber repo.
3. Render načte `render.yaml`, vytvoří webovou službu i PostgreSQL databázi.
4. Po vytvoření doplň v **Environment**:
   - `FAUCETPAY_MERCHANT_USERNAME` – tvůj FaucetPay merchant username
   - `FAUCETPAY_API_KEY` – API klíč pro výplaty (nech ho jen na serveru)
5. Otevři URL služby. Health check je na `/health`.

`render.yaml` používá free plán pro web i databázi. Free web se po nečinnosti
uspí a free PostgreSQL má omezenou životnost; pro ostrý provoz přepni v
`render.yaml` (nebo v dashboardu) oba plány na placené.

### FaucetPay callback

Callback URL se nastavuje automaticky na:

```
https://<tvoje-domena>/api/faucetpay/callback
```

Pro vlastní doménu nastav `APP_BASE_URL`. Bez `FAUCETPAY_MERCHANT_USERNAME`
se tlačítko vkladu vrátí srozumitelnou chybu; bez `FAUCETPAY_API_KEY`
se vypnou výběry. Hra samotná funguje i bez FaucetPay.

## Ekonomika

| Proměnná | Význam | Default |
| --- | --- | --- |
| `STARTING_CREDITS` | startovní zůstatek | `50` |
| `CREDITS_PER_USDT` | kredity za 1 USDT vkladu | `10000000` |
| `CREDITS_PER_SATOSHI` | kredity za 1 satoshi výběru | `10000` |
| `FAUCETPAY_CURRENCY` | měna výplaty | `BTC` |

`CREDITS_PER_SATOSHI` určuje, kolik kreditů se strhne za 1 satoshi výběru.
Klient dostává ekonomické konstanty ze serveru, takže se nemusí ručně synchronizovat.
Výchozí nastavení `10 000 000 / 10 000` odpovídá zhruba 1 000 satoshi za 1 USDT
(při ceně BTC kolem 100 000 USD), tedy vklad a výběr jsou přibližně 1:1.

UI počítá výběry v satoshi, proto nech `FAUCETPAY_CURRENCY=BTC`. Pro jinou měnu
by se musely upravit přepočty i popisky v klientovi.

RTP je nastavené na cca 98 % celkem (93 % běžné výhry + 5 % do jackpotu).
Původní klientská konstanta odpovídala cca 277 % RTP, což by při reálných
výběrech vyčerpalo merchant účet – server proto používá přepočtenou hodnotu
v `lib/slots.js`.

## Bezpečnost

- Výsledky spinů počítá pouze server (`lib/slots.js`), klient je jen vykresluje.
- Zůstatek, jackpot i vklady jsou v PostgreSQL; session je v DB.
- Výběr nejdřív atomicky strhne kredity, potom zavolá FaucetPay. Při odmítnutí
  se kredity vrátí; při síťové chybě zůstane výběr ve stavu `unknown`.
- FaucetPay callback se ověřuje server-to-server přes `/merchant/get-payment/:token`
  a každá objednávka se připíše maximálně jednou.
- `SESSION_SECRET` je povinný v produkci.

## Struktura

```
public/index.html   frontend (herní UI)
lib/slots.js        herní logika a RTP
server.js           Express API, DB, FaucetPay
render.yaml         Render Blueprint
```
# casino-slots
