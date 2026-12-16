# Server MCP pentru MT5 (Claude ↔ MetaApi)

Un server MCP pe care îl adaugi în Claude ca **conector personalizat**. Claude poate
apoi să vadă toate conturile tale MT5 din MetaApi (demo, cash, funded), să facă
analiză pe grafice și să plaseze/modifice/închidă tranzacții **cu confirmarea ta**.
Merge și din aplicația Claude de pe iPhone, pentru că rulează pe Vercel.

## Ce poate face Claude

| Unealtă | Ce face |
|---|---|
| `list_accounts` | Toate conturile, tipul (demo / cash / funded), sold, dacă se poate tranzacționa |
| `get_account` | Sold, equity, marjă, poziții deschise, ordine în așteptare |
| `get_history` | Tranzacții închise, profit net, rată de câștig, profit pe simbol |
| `get_price` | Bid/ask, spread, volum minim/maxim |
| `get_candles` | Lumânări OHLCV brute |
| `analyze_market` | Trend SMC (BOS/CHoCH), premium/discount, order blocks, FVG, EMA 20/50/200, RSI, ATR, volume profile, suport/rezistență |
| `scan_setups` | Strategia ta pe mai multe simboluri: trend 4H + 1H aliniat → doji care ia lichiditatea pe 5m/10m/15m → mișcare mare → ordin limit la retragerea Fibonacci (implicit 0.768, se poate schimba), SL după doji, TP 1:2 / 1:3 |
| `get_prop_status` | Situația față de regulile FundedNext: cât mai ai până la limita zilnică și cea maximă, risc deschis vs 3%, progres spre țintă |
| `calculate_position_size` | Lotul pentru un risc în % la un stop dat |
| `deploy_account` | Pornește un cont oprit în MetaApi |
| `preview_trade` | **Pasul 1**: verifică tranzacția și arată riscul. Nu trimite nimic. |
| `execute_trade` | **Pasul 2**: trimite tranzacția, doar cu codul din preview (valabil 10 min) |

## Protecții

- **Conturile cash și funded sunt doar-citire** până pui login-ul lor în `TRADING_LOGINS`.
  Conturile de la firme prop (FundedNext, FTMO etc.) sunt recunoscute după nume/server
  și tratate ca funded chiar dacă MT5 le raportează „demo”.
- **Preview + confirmare**: orice ordin trece întâi prin `preview_trade`; Claude îți arată
  rezumatul și abia după „da” apelează `execute_trade`. Codul e semnat, deci nu poate fi
  modificat între preview și execuție. Regulile se verifică din nou la execuție.
- **Limite de risc**: stop loss obligatoriu, max `MAX_LOT` loturi pe ordin, max
  `MAX_RISK_PERCENT`% din sold pierdut la stop. Lărgirea stopului peste limită e blocată.
- **Buton de oprire**: `TRADING_ENABLED=false` oprește orice tranzacție pe toate conturile.
- **Parolă**: doar cine știe `MCP_PASSWORD` poate conecta un client.
- Cel mai sigur pentru un cont pe care vrei doar să-l urmărești: adaugă-l în MetaApi cu
  **parola de investitor** (read-only). Atunci nici MetaApi nu poate tranzacționa pe el.

## Reguli FundedNext pe orice cont (simulare)

Cu variabilele de mai jos, serverul aplică regulile unui challenge FundedNext pe contul ales (de exemplu un demo) și **refuză** orice tranzacție care, dacă toate stopurile s-ar atinge, ar trece de limita zilnică, de pierderea maximă sau de riscul total de 3%. Refuză și a 201-a tranzacție din zi.

| Nume | Exemplu | Ce face |
|---|---|---|
| `PROP_RULES` | `2step` | `2step` (țintă 8%/5%, 5% zilnic, 10% maxim), `1step`, `lite`, `funded` |
| `PROP_ACCOUNT_SIZE` | `100000` | Mărimea contului pe care se calculează procentele |
| `PROP_START_BALANCE` | `100000` | Soldul real de start. Diferit de mărime = simulezi alt cont (ex. 200k pe un demo de 100k) |
| `PROP_LOGINS` | `116714995` | Doar pe aceste conturi (gol = toate) |
| `PROP_START_DATE` | `2026-12-05` | De când se numără zilele de tranzacționare |

Limita zilnică se resetează la 00:00 ora serverului FundedNext (GMT+2, vara GMT+3) și include profitul închis în aceeași zi.

## MT5 direct, fără MetaApi (robot în MT5)

Un robot (EA) care rulează în terminalul MT5 de pe calculatorul tău (merge și pe Mac)
întreabă serverul la câteva secunde dacă are ceva de făcut: citește contul, prețuri,
lumânări și istoric, și plasează doar ordinele pe care serverul le-a verificat și tu
le-ai confirmat. Toate uneltele și regulile de mai sus rămân la fel.

- Calculatorul trebuie să stea pornit, **fără sleep**, cu MT5 deschis și robotul pe un grafic.
  Pe termen lung un VPS Windows ieftin e mai sigur.
- Serverul ține cererile într-o bază Redis mică (Upstash, din Vercel → Storage).
  În repaus robotul întreabă la 5 secunde, adică o comandă Redis la fiecare întrebare.
- Trailing stop-ul (break-even la +0,5R, apoi 0,3R în urma celui mai bun preț, în pași de 0,1R) îl ține robotul în MT5. Unealta `compare_trailing` arată, pe istoric, ce ar fi dat trailing-ul vechi de 1R.
- Conturi prop (FundedNext etc.): robotul pornește pe ele doar cu `AllowPropAccount=true`. Cash și prop rămân doar-citire până pui login-ul în `TRADING_LOGINS`.
- Același login în MetaApi și în robot: când robotul e online câștigă el, altfel MetaApi.

Instalare:
1. Vercel → proiect → *Storage* → *Upstash for Redis* → *Connect to project* (pune singur `KV_REST_API_URL` și `KV_REST_API_TOKEN`) → *Redeploy*.
2. Deschide `/mt5` pe server (logat cu parola): acolo e cheia robotului și linkul de descărcare.
3. În MT5: *Tools → Options → Expert Advisors* → bifează *Allow WebRequest for listed URL* și adaugă adresa serverului.
4. Pune `TradersInsightBridge.mq5` în `MQL5/Experts`, compilează-l în MetaEditor, trage-l pe un grafic al contului demo, lipește cheia la `BridgeKey`, pornește *Algo Trading*.

| Nume | Implicit | Ce face |
|---|---|---|
| `MT5_BACKEND` | `auto` | `auto` = robot unde e online, MetaApi în rest; `bridge` = doar robot; `metaapi` = doar MetaApi |
| `BRIDGE_SECRET` | derivat | cheia robotului, dacă vrei să o alegi tu (min. 16 caractere) |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | — | baza Redis (sau `UPSTASH_REDIS_REST_URL` / `_TOKEN`) |

## Variabile de mediu (Vercel → Settings → Environment Variables)

| Nume | Obligatoriu | Exemplu / implicit |
|---|---|---|
| `METAAPI_TOKEN` | da, dacă folosești MetaApi | tokenul din app.metaapi.cloud → API access |
| `MCP_PASSWORD` | da | o parolă lungă, minim 12 caractere |
| `TRADING_LOGINS` | nu | `12345678,87654321` — conturi cash/funded pe care permiți tranzacții |
| `READONLY_LOGINS` | nu | conturi pe care nu se tranzacționează niciodată |
| `MAX_LOT` | nu | `1` |
| `MAX_RISK_PERCENT` | nu | `0.5` |
| `STRATEGY_RULES` | nu | `on` (`off` oprește regulile de mai jos) |
| `STRATEGY_SESSION` | nu | `08:30-11:30` ora New York (`off` = oricând) |
| `DAILY_STOP_PERCENT` | nu | `1` (stop pe zi, % din cont; `0` = oprit) |
| `REQUIRE_STOP_LOSS` | nu | `true` |
| `TRADING_ENABLED` | nu | `true` (pune `false` ca să oprești tot) |
| `AUTH_SECRET` | nu | se generează din token + parolă dacă lipsește |

Dacă schimbi `MCP_PASSWORD`, Claude e deconectat și trebuie să te loghezi din nou.

## Instalare de pe iPhone

1. **MetaApi** (app.metaapi.cloud în Safari): adaugă fiecare cont MT5 (login, parolă, server).
   Pentru demo pune parola principală; pentru cash/funded poți pune parola de investitor
   dacă vrei doar citire. Copiază tokenul din *API access*.
2. **Vercel** (vercel.com în Safari): *Add New → Project* → importă `tradersinsight` →
   la *Root Directory* alege `mcp-server` → adaugă `METAAPI_TOKEN` și `MCP_PASSWORD` →
   *Deploy*. Deschide adresa primită: pagina arată ✅ dacă variabilele sunt setate.
3. **Claude** (claude.ai în Safari): *Settings → Connectors → Add custom connector* →
   URL: `https://<proiectul-tău>.vercel.app/api/mcp` → *Connect* → scrii parola →
   *Permite accesul*. Conectorul apare apoi și în aplicația Claude de pe iPhone.
4. Într-o conversație nouă: „Ce conturi MT5 am?” sau „Analizează XAUUSD pe contul demo”.

## Dezvoltare

```bash
npm install
npm test        # reguli de risc, tokenuri, flux OAuth + MCP cap-coadă cu MetaApi simulat
npm run build
```

## Strategia combinată (Florin + Andrew NFX)

1. Trend 4H și 1H în aceeași direcție.
2. Doji care a luat lichiditatea pe 5m/10m/15m, urmat de o mișcare mare.
3. Ordin limit la Fibonacci 0.768, SL dincolo de doji.
4. Un ordin cu TP la 1:3 și trailing stop (robotul MT5 sau MetaApi): la +0,5R SL la break-even, apoi SL urmează cel mai bun preț la 0,3R distanță în pași de 0,1R. Minim 1:1.8. (Până la 16.12: BE la +1R, apoi 1R în urmă, pași 0,5R.)
5. Risc 0,5% pe setup, stop pe zi la -1% din cont.
6. Tranzacții noi doar 08:30–11:30 ora New York, și nu cu 15 minute înainte/după știri importante
   pe monedele simbolului (calendar ForexFactory, verificat la fiecare preview).

Serverul blochează în `preview_trade` tranzacțiile noi care încalcă punctele 4 (TP minim), 5 și 6.
Stopul zilnic de 1% se aplică pe conturile cu `PROP_RULES`.
