//+------------------------------------------------------------------+
//| TradersInsightF.mq5                                              |
//| Strategia F-lite (Fabio Valentini, Auction Market Theory         |
//| aproximat din volum pe tick), rulată CONTINUU în MT5.            |
//|                                                                  |
//| - La fiecare lumânare de 1m închisă: starea pieței (value area   |
//|   ziua anterioară, VWAP, structură), locația (LVN pe impuls sau  |
//|   pe piciorul de recâștigare), trigger-ul (bară agresivă + volum)|
//| - Pe fiecare secundă: SL / TP / scratch / închidere la 15:55 NY. |
//| - Ordine reale dacă simbolul permite tranzacționarea, altfel     |
//|   tranzacții VIRTUALE (USTEC pe MetaQuotes-Demo e dezactivat).   |
//| - Trimite evenimentele la server (Claude le citește cu           |
//|   get_f_events) și notificări pe iPhone (MetaQuotes ID).         |
//|                                                                  |
//| Aceleași reguli ca unealta scan_auction de pe server (F-lite v1).|
//|                                                                  |
//| Instalare: copiază în MQL5/Experts, compilează (F7), trage pe    |
//| orice grafic al contului DEMO, lipește BridgeKey (aceeași ca la  |
//| TradersInsightBridge), pornește Algo Trading. ServerUrl trebuie  |
//| să fie deja în Tools > Options > Expert Advisors > WebRequest.   |
//+------------------------------------------------------------------+
#property copyright "Traders Insight"
#property version   "1.20"
#property description "Strategia F-lite rulată continuu (Auction Market Theory aproximat)."

#include <Trade\Trade.mqh>

input string ServerUrl     = "https://traders-insight-mcp.vercel.app"; // Adresa serverului
input string BridgeKey     = "";      // Aceeași cheie ca la TradersInsightBridge
input string SignalSymbol  = "USTEC"; // Simbolul (CFD Nasdaq 100)
input bool   RealOrders    = true;    // Ordine reale când simbolul permite; altfel virtual
input double RiskPctA      = 0.25;    // Risc setup A (% din sold)
input double RiskPctB      = 0.125;   // Risc setup B (% din sold)
input double MaxLots       = 5.0;     // Plafon de volum pe ordin real
input int    MaxTradesDay  = 8;       // Max tranzacții F pe zi
input int    MaxLossesDay  = 3;       // Stop pe zi după atâtea pierderi
input bool   PushNotify    = true;    // Notificări pe telefon (Tools > Options > Notifications)
input bool   AllowPropAccount = false; // true = și pe conturi prop (verifică regulile firmei!)

#define VERSION "F-lite v1.2 / EA 1.20"
// Parametrii modelului (identici cu AUCTION_DEFAULTS din server).
#define RTH_START       570   // 09:30 NY
#define RTH_END         960   // 16:00 NY
#define ENTRY_FROM      585   // 09:45 NY
#define ENTRY_TO        750   // 12:30 NY
#define FLAT_BY         955   // 15:55 NY
#define PREV_BINS       40
#define LEG_BINS        24
#define LVN_RATIO       0.5
#define MIN_PULLBACK    0.3
#define AGG_BODY        0.6
#define AGG_CLOSE_ZONE  0.25
#define AGG_VOLUME      1.5
#define DELTA_BARS      5
#define MIN_RR          2.0
#define SCRATCH_BARS    3
#define SCRATCH_MIN_R   0.25
#define MAX_RISK_ATR15  1.5
#define NEWS_MIN        5
// v1.2 trailing (Florin 16.12): BE la +0.5R, de la +0.6R stopul la 0.3R în urma celui mai bun preț, în pași de 0.1R; TP rămâne.
#define BE_AT_R         0.5
#define TRAIL_FROM_R    0.6
#define TRAIL_DIST_R    0.3
#define TRAIL_STEP_R    0.1
// Trailing-ul vechi v1.1 (BE la +1R, apoi 1R în urmă, pași 0.5R), urmărit în paralel pentru comparație.
#define OLD_BE_AT_R      1.0
#define OLD_TRAIL_FROM_R 1.5
#define OLD_TRAIL_DIST_R 1.0
#define OLD_TRAIL_STEP_R 0.5
#define GV              "TIF_"   // prefix variabile globale (stare persistentă)

struct Bar
  {
   long   t;     // UTC, secunde
   double o, h, l, c, v;
  };

struct Signal
  {
   bool   ok;
   string model;  // trend | mean_reversion
   int    side;   // +1 buy, -1 sell
   string grade;  // A | B
   double entry, sl, tp, rr, lvn;
   long   barT;
   string why;
  };

CTrade   g_trade;
long     g_offset = 0;      // ora serverului brokerului - GMT
long     g_lastBarT = 0;    // ultima bară de 1m evaluată
int      g_lastStatusSlot = -1;
string   g_state = "-", g_reason = "-", g_phase = "-";
double   g_vah = 0, g_val = 0, g_poc = 0, g_vwap = 0;
string   g_lastErr = "";

//+------------------------------------------------------------------+
int OnInit()
  {
   if(StringLen(BridgeKey) < 16)
     {
      Alert("TradersInsightF: lipsește BridgeKey (aceeași ca la TradersInsightBridge).");
      return(INIT_PARAMETERS_INCORRECT);
     }
   if(IsPropAccount() && !AllowPropAccount)
     {
      Alert("TradersInsightF: cont prop. Pune AllowPropAccount=true doar dacă firma permite EA-uri.");
      return(INIT_FAILED);
     }
   if(!SymbolSelect(SignalSymbol, true))
     {
      Alert("TradersInsightF: simbolul ", SignalSymbol, " nu există la broker.");
      return(INIT_PARAMETERS_INCORRECT);
     }
   g_trade.SetDeviationInPoints(50);
   g_trade.SetAsyncMode(false);
   UpdateOffset();
   EventSetTimer(1);
   Post("{\"type\":\"start\",\"version\":\"" + VERSION + "\",\"symbol\":\"" + SignalSymbol + "\",\"mode\":\"" + (CanTradeReal() ? "real" : "virtual") + "\",\"login\":" + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) + "}");
   ShowStatus();
   return(INIT_SUCCEEDED);
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   Comment("");
  }

void OnTimer()
  {
   UpdateOffset();
   long now = (long)TimeGMT();
   NewDayReset(now);
   ManageOpen(now);
   long lastClosed = LastClosedBarT(now);
   if(lastClosed > 0 && lastClosed != g_lastBarT)
     {
      g_lastBarT = lastClosed;
      Evaluate(now);
     }
   StatusTick(now);
   ShowStatus();
  }

//+------------------------------------------------------------------+
//| Timp                                                             |
//+------------------------------------------------------------------+
void UpdateOffset()
  {
   long off = (long)TimeTradeServer() - (long)TimeGMT();
   g_offset = (long)(MathRound(off / 900.0) * 900);
  }

// A n-a duminică din lună, ora 00:00 UTC.
long NthSunday(int year, int month, int n)
  {
   MqlDateTime d;
   d.year = year; d.mon = month; d.day = 1; d.hour = 0; d.min = 0; d.sec = 0;
   long first = (long)StructToTime(d);
   TimeToStruct((datetime)first, d);
   int add = (7 - d.day_of_week) % 7;
   return first + (long)(add + 7 * (n - 1)) * 86400;
  }

// New York: UTC-4 între a 2-a duminică din martie 02:00 și prima duminică din noiembrie 02:00, altfel UTC-5.
long NyOffset(long utc)
  {
   MqlDateTime d;
   TimeToStruct((datetime)utc, d);
   long start = NthSunday(d.year, 3, 2) + 7 * 3600;  // 02:00 EST = 07:00 UTC
   long end   = NthSunday(d.year, 11, 1) + 6 * 3600; // 02:00 EDT = 06:00 UTC
   return (utc >= start && utc < end) ? -4 * 3600 : -5 * 3600;
  }

// Ziua (AAAALLZZ) și minutul din zi, ora New York.
void NyClock(long utc, int &day, int &mins)
  {
   MqlDateTime d;
   TimeToStruct((datetime)(utc + NyOffset(utc)), d);
   day = d.year * 10000 + d.mon * 100 + d.day;
   mins = d.hour * 60 + d.min;
  }

string IsoUtc(long utc)
  {
   MqlDateTime d;
   TimeToStruct((datetime)utc, d);
   return StringFormat("%04d-%02d-%02dT%02d:%02d", d.year, d.mon, d.day, d.hour, d.min);
  }

//+------------------------------------------------------------------+
//| Date                                                             |
//+------------------------------------------------------------------+
int LoadBars(ENUM_TIMEFRAMES tf, int count, Bar &out[])
  {
   MqlRates r[];
   ArraySetAsSeries(r, false);
   int n = CopyRates(SignalSymbol, tf, 0, count, r);
   if(n <= 0)
      return 0;
   ArrayResize(out, n);
   for(int i = 0; i < n; i++)
     {
      out[i].t = (long)r[i].time - g_offset;
      out[i].o = r[i].open; out[i].h = r[i].high; out[i].l = r[i].low; out[i].c = r[i].close;
      out[i].v = (double)MathMax((long)1, (long)r[i].tick_volume);
     }
   return n;
  }

long LastClosedBarT(long now)
  {
   Bar b[];
   int n = LoadBars(PERIOD_M1, 3, b);
   for(int i = n - 1; i >= 0; i--)
      if(b[i].t + 60 <= now)
         return b[i].t;
   return 0;
  }

//+------------------------------------------------------------------+
//| Profil de volum                                                  |
//+------------------------------------------------------------------+
bool Profile(Bar &b[], int from, int to, int bins, double &poc, double &vah, double &val, double &lvns[])
  {
   ArrayResize(lvns, 0);
   if(to - from < 1)
      return false;
   double lo = b[from].l, hi = b[from].h;
   for(int i = from; i < to; i++) { lo = MathMin(lo, b[i].l); hi = MathMax(hi, b[i].h); }
   if(!(hi > lo))
      return false;
   double step = (hi - lo) / bins;
   double vol[];
   ArrayResize(vol, bins);
   ArrayInitialize(vol, 0);
   for(int i = from; i < to; i++)
     {
      double range = b[i].h - b[i].l;
      if(range <= 0)
        {
         int k = (int)MathMin(bins - 1, MathMax(0, MathFloor((b[i].c - lo) / step)));
         vol[k] += b[i].v;
         continue;
        }
      int f = (int)MathMax(0, MathFloor((b[i].l - lo) / step));
      int e = (int)MathMin(bins - 1, MathFloor((b[i].h - lo) / step));
      for(int k = f; k <= e; k++)
        {
         double bl = lo + k * step, bh = lo + (k + 1) * step;
         double ov = MathMin(b[i].h, bh) - MathMax(b[i].l, bl);
         if(ov > 0)
            vol[k] += b[i].v * ov / range;
        }
     }
   double total = 0;
   int pi = 0;
   for(int k = 0; k < bins; k++) { total += vol[k]; if(vol[k] > vol[pi]) pi = k; }
   int li = pi, hiI = pi;
   double acc = vol[pi];
   while(acc < total * 0.7 && (li > 0 || hiI < bins - 1))
     {
      double below = li > 0 ? vol[li - 1] : -1;
      double above = hiI < bins - 1 ? vol[hiI + 1] : -1;
      if(above >= below) { hiI++; acc += vol[hiI]; }
      else { li--; acc += vol[li]; }
     }
   poc = lo + (pi + 0.5) * step;
   vah = lo + (hiI + 1) * step;
   val = lo + li * step;
   double mean = total / bins;
   for(int k = 2; k < bins - 2; k++)
      if(vol[k] < mean * LVN_RATIO && vol[k] <= vol[k - 1] && vol[k] <= vol[k + 1])
        {
         int n = ArraySize(lvns);
         ArrayResize(lvns, n + 1);
         lvns[n] = lo + (k + 0.5) * step;
        }
   return true;
  }

double Atr(Bar &b[], int from, int to, int period)
  {
   int n = to - from;
   if(n < 2)
      return n == 1 ? b[from].h - b[from].l : 0;
   double s = 0;
   int cnt = 0;
   for(int i = MathMax(from + 1, to - period); i < to; i++)
     {
      double pc = b[i - 1].c;
      s += MathMax(b[i].h - b[i].l, MathMax(MathAbs(b[i].h - pc), MathAbs(b[i].l - pc)));
      cnt++;
     }
   return cnt > 0 ? s / cnt : 0;
  }

double MedianVol(Bar &b[], int from, int to)
  {
   int n = to - from;
   if(n <= 0)
      return 1;
   double v[];
   ArrayResize(v, n);
   for(int i = 0; i < n; i++) v[i] = b[from + i].v;
   ArraySort(v);
   return MathMax(v[n / 2], 1);
  }

// Proxy de agresivitate pe bara i a sesiunii de azi (td).
bool Aggression(Bar &td[], int i, int side, double &volRatio, long &delta)
  {
   double range = MathMax(td[i].h - td[i].l, 1e-9);
   double body = MathAbs(td[i].c - td[i].o) / range;
   bool dirOk = side > 0 ? td[i].c > td[i].o : td[i].c < td[i].o;
   double zone = side > 0 ? (td[i].h - td[i].c) / range : (td[i].c - td[i].l) / range;
   volRatio = td[i].v / MedianVol(td, MathMax(0, i - 30), i);
   double d = 0;
   for(int j = MathMax(0, i - DELTA_BARS + 1); j <= i; j++)
      d += (td[j].c > td[j].o ? 1 : (td[j].c < td[j].o ? -1 : 0)) * td[j].v;
   if(side < 0) d = -d;
   delta = (long)MathRound(d);
   return dirOk && body >= AGG_BODY && zone <= AGG_CLOSE_ZONE && volRatio >= AGG_VOLUME && d > 0;
  }

//+------------------------------------------------------------------+
//| Modelul                                                          |
//+------------------------------------------------------------------+
void Evaluate(long now)
  {
   Signal s;
   s.ok = false;
   int nowDay, nowMin;
   NyClock(now, nowDay, nowMin);
   g_phase = nowMin < RTH_START ? "pre_open" : nowMin < ENTRY_FROM ? "reading_open" : nowMin < ENTRY_TO ? "entry_window" : nowMin < RTH_END ? "manage_only" : "closed";
   if(nowMin < ENTRY_FROM - 1 || nowMin >= RTH_END)
     {
      g_reason = "în afara sesiunii NY";
      return;
     }

   // Sesiunea NY anterioară din 15m.
   Bar m15[];
   int n15 = LoadBars(PERIOD_M15, 600, m15);
   int prevDay = 0;
   for(int i = 0; i < n15; i++)
     {
      if(m15[i].t + 900 > now) continue;
      int d, m; NyClock(m15[i].t, d, m);
      if(m >= RTH_START && m < RTH_END && d < nowDay && d > prevDay) prevDay = d;
     }
   Bar pb[];
   int np = 0;
   double prevHigh = 0, prevLow = 0;
   for(int i = 0; i < n15; i++)
     {
      int d, m; NyClock(m15[i].t, d, m);
      if(d == prevDay && m >= RTH_START && m < RTH_END)
        {
         ArrayResize(pb, np + 1); pb[np] = m15[i]; np++;
         prevHigh = np == 1 ? m15[i].h : MathMax(prevHigh, m15[i].h);
         prevLow  = np == 1 ? m15[i].l : MathMin(prevLow, m15[i].l);
        }
     }
   double pPoc = 0, pVah = 0, pVal = 0;
   double pL[];
   if(np < 8 || !Profile(pb, 0, np, PREV_BINS, pPoc, pVah, pVal, pL))
     {
      g_reason = "nu am sesiunea NY anterioară";
      return;
     }
   g_poc = pPoc; g_vah = pVah; g_val = pVal;
   int lastClosed15 = n15;
   while(lastClosed15 > 0 && m15[lastClosed15 - 1].t + 900 > now) lastClosed15--;
   double atr15 = Atr(m15, 0, lastClosed15, 14);

   // Sesiunea de azi și overnight din 1m.
   Bar m1[];
   int n1 = LoadBars(PERIOD_M1, 1000, m1);
   Bar td[];
   int nt = 0;
   double onHigh = 0, onLow = 0;
   bool hasOn = false;
   for(int i = 0; i < n1; i++)
     {
      if(m1[i].t + 60 > now) continue;
      int d, m; NyClock(m1[i].t, d, m);
      if(d != nowDay) continue;
      if(m < RTH_START)
        {
         onHigh = hasOn ? MathMax(onHigh, m1[i].h) : m1[i].h;
         onLow  = hasOn ? MathMin(onLow, m1[i].l) : m1[i].l;
         hasOn = true;
        }
      else if(m < RTH_END)
        {
         ArrayResize(td, nt + 1); td[nt] = m1[i]; nt++;
        }
     }
   if(nt < 15)
     {
      g_reason = "prea devreme: sub 15 minute de sesiune";
      return;
     }

   // VWAP cu benzi.
   double pv = 0, pv2 = 0, vol = 0, sd = 0;
   double vw[];
   ArrayResize(vw, nt);
   for(int i = 0; i < nt; i++)
     {
      double tp = (td[i].h + td[i].l + td[i].c) / 3;
      pv += tp * td[i].v; pv2 += tp * tp * td[i].v; vol += td[i].v;
      vw[i] = pv / vol;
      sd = MathSqrt(MathMax(pv2 / vol - vw[i] * vw[i], 0));
     }
   double vwap = vw[nt - 1];
   g_vwap = vwap;
   double slope = vwap - vw[MathMax(0, nt - 16)];
   double last = td[nt - 1].c;

   // Pasul 1: starea (blocuri de 15 bare).
   bool higherLows = false, lowerHighs = false;
   if(nt >= 20)
     {
      double rl = td[nt - 15].l, rh = td[nt - 15].h, ql = 0, qh = 0;
      for(int i = nt - 15; i < nt; i++) { rl = MathMin(rl, td[i].l); rh = MathMax(rh, td[i].h); }
      int qs = MathMax(0, nt - 30);
      ql = td[qs].l; qh = td[qs].h;
      for(int i = qs; i < nt - 15; i++) { ql = MathMin(ql, td[i].l); qh = MathMax(qh, td[i].h); }
      higherLows = rl > ql;
      lowerHighs = rh < qh;
     }
   int lean = 0;
   if(last > pVah && slope > 0 && higherLows) lean = 1;
   else if(last < pVal && slope < 0 && lowerHighs) lean = -1;
   g_state = lean > 0 ? "imbalance_up" : lean < 0 ? "imbalance_down" : "balance";

   double atr1 = Atr(td, 0, nt, 14);
   int iL = nt - 1;
   int legFrom = 0, legTo = 0, side = 0;
   string model = "";
   double targets[];
   ArrayResize(targets, 0);

   if(lean != 0)
     {
      // Trend: impulsul de la extrema sesiunii.
      int st = 0;
      for(int i = 1; i < nt; i++)
         if(lean > 0 ? td[i].l < td[st].l : td[i].h > td[st].h) st = i;
      int en = st;
      for(int i = st; i < nt; i++)
         if(lean > 0 ? td[i].h > td[en].h : td[i].l < td[en].l) en = i;
      if(en - st + 1 < 5) { g_reason = "impulsul e prea scurt"; return; }
      if(en >= iL) { g_reason = "prețul e încă în impuls"; return; }
      double a = lean > 0 ? td[st].l : td[st].h;
      double z = lean > 0 ? td[en].h : td[en].l;
      double pulled = lean > 0 ? (z - last) / (z - a) : (last - z) / (a - z);
      if(pulled < MIN_PULLBACK) { g_reason = StringFormat("retragere prea mică (%d%%)", (int)MathRound(pulled * 100)); return; }
      legFrom = st; legTo = en + 1; side = lean; model = "trend";
      AddTarget(targets, z);
      AddTarget(targets, lean > 0 ? prevHigh : prevLow);
      if(hasOn) AddTarget(targets, lean > 0 ? onHigh : onLow);
     }
   else
     {
      // Mean reversion: licitație eșuată în afara value area.
      int hiI = 0, loI = 0;
      for(int i = 1; i < nt; i++) { if(td[i].h > td[hiI].h) hiI = i; if(td[i].l < td[loI].l) loI = i; }
      bool fUp = td[hiI].h > pVah && last < td[hiI].h;
      bool fDn = td[loI].l < pVal && last > td[loI].l;
      if(!fUp && !fDn) { g_reason = "balanță fără licitație eșuată"; return; }
      bool useUp = fUp && (!fDn || hiI > loI);
      int st = useUp ? hiI : loI;
      int en = st;
      for(int i = st; i < nt; i++)
         if(useUp ? td[i].l < td[en].l : td[i].h > td[en].h) en = i;
      double width = pVah - pVal;
      bool deep = useUp ? td[en].l <= pVah - 0.25 * width : td[en].h >= pVal + 0.25 * width;
      if(!deep) { g_reason = "recâștigarea în value area nu e clară"; return; }
      if(en >= iL || en - st + 1 < 5) { g_reason = "recâștigare în curs, fără retragere"; return; }
      legFrom = st; legTo = en + 1; side = useUp ? -1 : 1; model = "mean_reversion";
      AddTarget(targets, pPoc);
     }

   // Pasul 2: LVN pe picior.
   double lPoc = 0, lVah = 0, lVal = 0;
   double lvns[];
   if(!Profile(td, legFrom, legTo, LEG_BINS, lPoc, lVah, lVal, lvns)) { g_reason = "piciorul e prea mic"; return; }
   double tol = atr1 * 0.25;
   double lvn = 0;
   bool inLvn = false;
   for(int k = 0; k < ArraySize(lvns); k++)
      if(td[iL].l - tol <= lvns[k] && lvns[k] <= td[iL].h + tol) { lvn = lvns[k]; inLvn = true; break; }
   if(!inLvn) { g_reason = "prețul nu e într-un LVN"; return; }

   // Pasul 3: agresivitate.
   double vr = 0;
   long dl = 0;
   if(!Aggression(td, iL, side, vr, dl)) { g_reason = "în LVN, fără agresivitate"; return; }
   if(nowMin >= ENTRY_TO || nowMin < ENTRY_FROM) { g_reason = "setup valid în afara ferestrei 09:45–12:30"; return; }

   double entry = td[iL].c;
   double sl = side > 0 ? td[iL].l - atr1 * 0.1 : td[iL].h + atr1 * 0.1;
   double risk = MathAbs(entry - sl);
   if(risk <= 0) { g_reason = "stop invalid"; return; }
   if(atr15 > 0 && risk > MAX_RISK_ATR15 * atr15) { g_reason = "stop prea larg"; return; }
   double tp = 0;
   bool hasTp = false;
   // Ținta cea mai apropiată, în direcția trade-ului, la minim 2R.
   for(int k = 0; k < ArraySize(targets); k++)
     {
      double t = targets[k];
      bool ahead = side > 0 ? t > entry : t < entry;
      if(!ahead || MathAbs(t - entry) < MIN_RR * risk) continue;
      if(!hasTp || MathAbs(t - entry) < MathAbs(tp - entry)) { tp = t; hasTp = true; }
     }
   if(!hasTp) { g_reason = "nicio țintă la minim 2R"; return; }
   if(NewsNear(now)) { g_reason = "știre USD importantă în ±5 minute"; return; }

   bool vwapZone = MathAbs(entry - vwap) <= sd || MathAbs(entry - (side > 0 ? vwap - sd : vwap + sd)) <= atr1;
   s.ok = true;
   s.model = model;
   s.side = side;
   s.grade = (vwapZone && vr >= AGG_VOLUME * 1.33) ? "A" : "B";
   s.entry = entry; s.sl = sl; s.tp = tp; s.lvn = lvn;
   s.rr = MathAbs(tp - entry) / risk;
   s.barT = td[iL].t;
   s.why = StringFormat("%s; LVN %.2f; volum %.1fx; delta %d", g_state, lvn, vr, (int)dl);
   g_reason = "SEMNAL " + model + (side > 0 ? " BUY " : " SELL ") + s.grade;
   OnSignal(s, now);
  }

void AddTarget(double &arr[], double v)
  {
   int n = ArraySize(arr);
   ArrayResize(arr, n + 1);
   arr[n] = v;
  }

// Calendarul economic din MT5: știri USD cu impact mare în ±5 minute.
bool NewsNear(long nowUtc)
  {
   MqlCalendarValue vals[];
   datetime from = (datetime)(nowUtc + g_offset - NEWS_MIN * 60);
   datetime to   = (datetime)(nowUtc + g_offset + NEWS_MIN * 60);
   if(CalendarValueHistory(vals, from, to, NULL, "USD") <= 0)
      return false;
   for(int i = 0; i < ArraySize(vals); i++)
     {
      MqlCalendarEvent ev;
      if(CalendarEventById(vals[i].event_id, ev) && ev.importance == CALENDAR_IMPORTANCE_HIGH)
         return true;
     }
   return false;
  }

//+------------------------------------------------------------------+
//| Tranzacții (stare persistentă în variabile globale)              |
//+------------------------------------------------------------------+
double G(string k, double def = 0) { return GlobalVariableCheck(GV + k) ? GlobalVariableGet(GV + k) : def; }
void   S(string k, double v) { GlobalVariableSet(GV + k, v); }

bool CanTradeReal()
  {
   return RealOrders && SymbolInfoInteger(SignalSymbol, SYMBOL_TRADE_MODE) == SYMBOL_TRADE_MODE_FULL
          && TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) && MQLInfoInteger(MQL_TRADE_ALLOWED);
  }

void NewDayReset(long now)
  {
   int d, m;
   NyClock(now, d, m);
   if((int)G("day") != d)
     {
      S("day", d);
      S("trades", 0); S("losses", 0); S("consec", 0); S("netR", 0);
     }
  }

void OnSignal(Signal &s, long now)
  {
   if(G("open") > 0) { g_reason += " (ignorat: există deja o poziție F)"; return; }
   string block = "";
   if(G("trades") >= MaxTradesDay) block = "max tranzacții pe zi";
   else if(G("losses") >= MaxLossesDay) block = "stop pe zi după pierderi";
   else if(G("consec") >= 3) block = "3 stopuri la rând";
   else if(G("netR") >= 2 && s.grade != "A") block = "+2R azi: doar setup-uri A";
   if(block != "")
     {
      Post(StringFormat("{\"type\":\"skip\",\"reason\":\"%s\",\"model\":\"%s\",\"side\":\"%s\",\"grade\":\"%s\"}", block, s.model, s.side > 0 ? "buy" : "sell", s.grade));
      g_reason += " (blocat: " + block + ")";
      return;
     }
   double riskPct = s.grade == "A" ? RiskPctA : RiskPctB;
   double riskMoney = AccountInfoDouble(ACCOUNT_BALANCE) * riskPct / 100.0;
   int seq = (int)G("seq") + 1;
   S("seq", seq);
   ulong ticket = 0;
   string mode = "virtual";
   double lots = 0;
   if(CanTradeReal())
     {
      lots = LotsFor(riskMoney, MathAbs(s.entry - s.sl));
      if(lots > 0)
        {
         int dg = (int)SymbolInfoInteger(SignalSymbol, SYMBOL_DIGITS);
         string cm = "F" + IntegerToString(seq);
         bool ok = s.side > 0
                   ? g_trade.Buy(lots, SignalSymbol, 0, NormalizeDouble(s.sl, dg), NormalizeDouble(s.tp, dg), cm)
                   : g_trade.Sell(lots, SignalSymbol, 0, NormalizeDouble(s.sl, dg), NormalizeDouble(s.tp, dg), cm);
         if(ok && g_trade.ResultRetcode() == TRADE_RETCODE_DONE)
           {
            mode = "real";
            ticket = g_trade.ResultOrder();
            if(g_trade.ResultPrice() > 0) s.entry = g_trade.ResultPrice();
           }
         else
            Post(StringFormat("{\"type\":\"error\",\"what\":\"ordin refuzat\",\"retcode\":%d,\"msg\":\"%s\"}", g_trade.ResultRetcode(), g_trade.ResultRetcodeDescription()));
        }
     }
   if(G("origOpen") > 0) // varianta fără trailing a trade-ului anterior era încă deschisă
      Post(StringFormat("{\"type\":\"orig\",\"id\":\"F%d\",\"exit\":\"nerezolvat (trade nou)\",\"originalR\":null}", (int)G("origId")));
   if(G("o1Open") > 0) // la fel pentru varianta cu trailing-ul vechi 1R
      Post(StringFormat("{\"type\":\"orig\",\"variant\":\"old1R\",\"id\":\"F%d\",\"exit\":\"nerezolvat (trade nou)\",\"old1R\":null}", (int)G("origId")));
   S("open", 1); S("id", seq); S("side", s.side); S("entry", s.entry); S("sl", s.sl); S("sl0", s.sl); S("tp", s.tp);
   S("o1Open", 1); S("o1Sl", s.sl); S("o1Mfe", 0);
   S("origOpen", 1); S("origId", seq); S("origEntry", s.entry); S("origSl", s.sl); S("origTp", s.tp); S("origSide", s.side);
   S("openT", (double)s.barT); S("riskMoney", riskMoney); S("gradeA", s.grade == "A" ? 1 : 0);
   S("real", mode == "real" ? 1 : 0); S("ticket", (double)ticket); S("mfe", 0); S("mae", 0);
   S("mr", s.model == "trend" ? 0 : 1);
   S("trades", G("trades") + 1);
   string js = StringFormat("{\"type\":\"open\",\"id\":\"F%d\",\"mode\":\"%s\",\"model\":\"%s\",\"side\":\"%s\",\"grade\":\"%s\",\"entry\":%.2f,\"sl\":%.2f,\"tp\":%.2f,\"rr\":%.2f,\"riskUSD\":%.2f,\"lots\":%.2f,\"bar\":\"%s\",\"why\":\"%s\"}",
                            seq, mode, s.model, s.side > 0 ? "buy" : "sell", s.grade, s.entry, s.sl, s.tp, s.rr, riskMoney, lots, IsoUtc(s.barT), s.why);
   Post(js);
   Notify(StringFormat("F%d %s %s %s (%s) @%.2f SL %.2f TP %.2f, %.1fR", seq, mode, s.side > 0 ? "BUY" : "SELL", SignalSymbol, s.grade, s.entry, s.sl, s.tp, s.rr));
  }

double LotsFor(double riskMoney, double dist)
  {
   double tv = SymbolInfoDouble(SignalSymbol, SYMBOL_TRADE_TICK_VALUE_LOSS);
   if(tv <= 0) tv = SymbolInfoDouble(SignalSymbol, SYMBOL_TRADE_TICK_VALUE);
   double ts = SymbolInfoDouble(SignalSymbol, SYMBOL_TRADE_TICK_SIZE);
   double step = SymbolInfoDouble(SignalSymbol, SYMBOL_VOLUME_STEP);
   double vmin = SymbolInfoDouble(SignalSymbol, SYMBOL_VOLUME_MIN);
   double vmax = MathMin(SymbolInfoDouble(SignalSymbol, SYMBOL_VOLUME_MAX), MaxLots);
   if(tv <= 0 || ts <= 0 || dist <= 0 || step <= 0) return 0;
   double lots = riskMoney / (dist / ts * tv);
   lots = MathFloor(lots / step) * step;
   if(lots < vmin) return 0;
   return MathMin(lots, vmax);
  }

// Pe fiecare secundă: SL, TP, scratch, închidere la 15:55 NY.
// Nivelul stopului în R față de intrare, după cel mai bun R atins; -1 = stopul inițial.
double TrailLockR(double mfe)
  {
   if(mfe < BE_AT_R - 1e-9) return -1;
   if(mfe < TRAIL_FROM_R - 1e-9) return 0;
   return MathMax(0, MathFloor(mfe / TRAIL_STEP_R + 1e-9) * TRAIL_STEP_R - TRAIL_DIST_R);
  }

double OldTrailLockR(double mfe)
  {
   if(mfe < OLD_BE_AT_R - 1e-9) return -1;
   if(mfe < OLD_TRAIL_FROM_R - 1e-9) return 0;
   return MathMax(0, MathFloor(mfe / OLD_TRAIL_STEP_R + 1e-9) * OLD_TRAIL_STEP_R - OLD_TRAIL_DIST_R);
  }

// Pe fiecare secundă: stop (inclusiv trailing), TP, scratch, închidere la 15:55 NY.
void ManageOpen(long now)
  {
   ManageOriginal(now);
   ManageOld1R(now);
   if(G("open") <= 0) return;
   int side = (int)G("side");
   double entry = G("entry"), sl = G("sl"), tp = G("tp");
   double risk = MathAbs(entry - G("sl0", sl));
   if(risk <= 0) { S("open", 0); return; }
   double bid = SymbolInfoDouble(SignalSymbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(SignalSymbol, SYMBOL_ASK);
   if(bid <= 0 || ask <= 0) return;
   double px = side > 0 ? bid : ask; // prețul de ieșire
   bool real = G("real") > 0;
   ulong ticket = (ulong)G("ticket");

   if(real)
     {
      // SL/TP sunt la broker; aici trailing, scratch, închiderea de sesiune și detectarea ieșirii.
      if(!PositionSelectByTicket(ticket))
        {
         double exitPx = px;
         if(HistorySelectByPosition(ticket))
            for(int i = HistoryDealsTotal() - 1; i >= 0; i--)
              {
               ulong d = HistoryDealGetTicket(i);
               if(HistoryDealGetInteger(d, DEAL_ENTRY) == DEAL_ENTRY_OUT) { exitPx = HistoryDealGetDouble(d, DEAL_PRICE); break; }
              }
         double rr = (exitPx - entry) * side / risk;
         CloseF(rr >= 1.9 ? "tp" : (MathAbs(sl - G("sl0")) > 1e-9 ? (MathAbs(sl - entry) < 1e-9 ? "be" : "trail") : (rr <= -0.9 ? "sl" : "closed")), exitPx, now);
         return;
        }
     }
   else
     {
      if(side > 0 ? bid <= sl : ask >= sl)
        {
         string why = MathAbs(sl - G("sl0")) < 1e-9 ? "sl" : (MathAbs(sl - entry) < 1e-9 ? "be" : "trail");
         CloseF(why, sl, now);
         return;
        }
      if(side > 0 ? bid >= tp : ask <= tp) { CloseF("tp", tp, now); return; }
     }
   double r = (px - entry) * side / risk;
   S("mfe", MathMax(G("mfe"), r));
   S("mae", MathMin(G("mae"), r));

   // Trailing: mută stopul doar în favoarea trade-ului.
   double lock = TrailLockR(G("mfe"));
   if(lock >= 0)
     {
      double newSl = entry + side * lock * risk;
      if(side > 0 ? newSl > sl + 1e-9 : newSl < sl - 1e-9)
        {
         bool ok = true;
         if(real)
           {
            int dg = (int)SymbolInfoInteger(SignalSymbol, SYMBOL_DIGITS);
            ok = g_trade.PositionModify(ticket, NormalizeDouble(newSl, dg), NormalizeDouble(tp, dg));
           }
         if(ok)
           {
            S("sl", newSl);
            FileLog(StringFormat("F%d stop mutat la %.2f (%.1fR)", (int)G("id"), newSl, lock));
           }
        }
     }

   long openT = (long)G("openT");
   long barsSince = (now - (openT + 60)) / 60; // bare de 1m complete după bara de trigger
   if(barsSince >= SCRATCH_BARS && G("scratchDone") < G("id") && G("mfe") < SCRATCH_MIN_R)
     {
      S("scratchDone", G("id"));
      S("origOpen", 0); // scratch-ul e la fel în toate variantele
      S("o1Open", 0);
      if(real) g_trade.PositionClose(ticket);
      CloseF("scratch", px, now);
      return;
     }
   if(barsSince >= SCRATCH_BARS) S("scratchDone", G("id"));
   int d, m;
   NyClock(now, d, m);
   if(m >= FLAT_BY)
     {
      if(real) g_trade.PositionClose(ticket);
      CloseF("session_close", px, now);
     }
  }

// Varianta fără trailing (v1: stop inițial + TP), urmărită în paralel pentru comparație.
void ManageOriginal(long now)
  {
   if(G("origOpen") <= 0) return;
   int side = (int)G("origSide");
   double entry = G("origEntry"), sl = G("origSl"), tp = G("origTp");
   double risk = MathAbs(entry - sl);
   double bid = SymbolInfoDouble(SignalSymbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(SignalSymbol, SYMBOL_ASK);
   if(risk <= 0 || bid <= 0 || ask <= 0) return;
   double px = side > 0 ? bid : ask;
   string why = "";
   double exitPx = px;
   if(side > 0 ? bid <= sl : ask >= sl) { why = "sl"; exitPx = sl; }
   else if(side > 0 ? bid >= tp : ask <= tp) { why = "tp"; exitPx = tp; }
   else
     {
      int d, m;
      NyClock(now, d, m);
      if(m >= FLAT_BY) why = "session_close";
     }
   if(why == "") return;
   S("origOpen", 0);
   double rr = (exitPx - entry) * side / risk;
   Post(StringFormat("{\"type\":\"orig\",\"id\":\"F%d\",\"exit\":\"%s\",\"originalR\":%.2f,\"at\":\"%s\"}", (int)G("origId"), why, rr, IsoUtc(now)));
  }

// Varianta cu trailing-ul vechi 1R (v1.1), urmărită în paralel pentru comparație.
void ManageOld1R(long now)
  {
   if(G("o1Open") <= 0) return;
   int side = (int)G("origSide");
   double entry = G("origEntry"), sl0 = G("origSl"), tp = G("origTp"), sl = G("o1Sl", sl0);
   double risk = MathAbs(entry - sl0);
   double bid = SymbolInfoDouble(SignalSymbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(SignalSymbol, SYMBOL_ASK);
   if(risk <= 0 || bid <= 0 || ask <= 0) return;
   double px = side > 0 ? bid : ask;
   string why = "";
   double exitPx = px;
   if(side > 0 ? bid <= sl : ask >= sl)
     {
      why = MathAbs(sl - sl0) < 1e-9 ? "sl" : (MathAbs(sl - entry) < 1e-9 ? "be" : "trail");
      exitPx = sl;
     }
   else if(side > 0 ? bid >= tp : ask <= tp) { why = "tp"; exitPx = tp; }
   else
     {
      int d, m;
      NyClock(now, d, m);
      if(m >= FLAT_BY) why = "session_close";
     }
   if(why == "")
     {
      double r = (px - entry) * side / risk;
      S("o1Mfe", MathMax(G("o1Mfe"), r));
      double lock = OldTrailLockR(G("o1Mfe"));
      if(lock >= 0)
        {
         double newSl = entry + side * lock * risk;
         if(side > 0 ? newSl > sl + 1e-9 : newSl < sl - 1e-9) S("o1Sl", newSl);
        }
      return;
     }
   S("o1Open", 0);
   double rr = (exitPx - entry) * side / risk;
   Post(StringFormat("{\"type\":\"orig\",\"variant\":\"old1R\",\"id\":\"F%d\",\"exit\":\"%s\",\"old1R\":%.2f,\"at\":\"%s\"}", (int)G("origId"), why, rr, IsoUtc(now)));
  }

void CloseF(string why, double exitPx, long now)
  {
   int side = (int)G("side");
   double entry = G("entry");
   double risk = MathAbs(entry - G("sl0", G("sl")));
   double rr = risk > 0 ? (exitPx - entry) * side / risk : 0;
   double usd = rr * G("riskMoney");
   S("open", 0);
   S("netR", G("netR") + rr);
   if(rr < -0.05) { S("losses", G("losses") + 1); }
   if(why == "sl") S("consec", G("consec") + 1); else if(rr > 0) S("consec", 0);
   // Dacă ieșirea e la TP, SL inițial sau sesiune, varianta fără trailing iese la fel.
   if(why == "tp" || why == "sl" || why == "session_close") S("origOpen", 0);
   // Cu trailing-ul vechi 1R ieșirea e aceeași la TP, SL inițial, sesiune sau scratch.
   bool sameOld = why == "tp" || why == "sl" || why == "session_close" || why == "scratch";
   if(sameOld) S("o1Open", 0);
   string js = StringFormat("{\"type\":\"close\",\"id\":\"F%d\",\"mode\":\"%s\",\"exit\":\"%s\",\"exitPrice\":%.2f,\"resultR\":%.2f,\"usd\":%.2f,\"mfeR\":%.2f,\"maeR\":%.2f,\"originalR\":%s,\"old1R\":%s,\"at\":\"%s\"}",
                            (int)G("id"), G("real") > 0 ? "real" : "virtual", why, exitPx, rr, usd, G("mfe"), G("mae"),
                            G("origOpen") > 0 ? "null" : DoubleToString(rr, 2), sameOld ? DoubleToString(rr, 2) : "null", IsoUtc(now));
   Post(js);
   Notify(StringFormat("F%d închis %s: %+.2fR (%+.0f USD)", (int)G("id"), why, rr, usd));
  }

//+------------------------------------------------------------------+
//| Raportare                                                        |
//+------------------------------------------------------------------+
// O stare la fiecare 15 minute în sesiunea NY (pentru jurnal).
void StatusTick(long now)
  {
   int d, m;
   NyClock(now, d, m);
   if(m < RTH_START || m > RTH_END) return;
   int slot = d % 100 * 100 + m / 15;
   if(slot == g_lastStatusSlot) return;
   g_lastStatusSlot = slot;
   Post(StringFormat("{\"type\":\"status\",\"phase\":\"%s\",\"state\":\"%s\",\"reason\":\"%s\",\"vah\":%.2f,\"val\":%.2f,\"poc\":%.2f,\"vwap\":%.2f,\"open\":%s,\"tradesToday\":%d,\"netR\":%.2f,\"mode\":\"%s\"}",
                     g_phase, g_state, g_reason, g_vah, g_val, g_poc, g_vwap, G("open") > 0 ? "true" : "false", (int)G("trades"), G("netR"), CanTradeReal() ? "real" : "virtual"));
  }

void Post(string json)
  {
   string url = ServerUrl;
   if(StringSubstr(url, StringLen(url) - 1) == "/")
      url = StringSubstr(url, 0, StringLen(url) - 1);
   char data[], res[];
   string resHeaders;
   int nb = StringToCharArray(json, data, 0, -1, CP_UTF8);
   if(nb > 0) ArrayResize(data, nb - 1); // fără terminatorul 0
   string headers = "Content-Type: application/json\r\nx-bridge-key: " + BridgeKey + "\r\n";
   ResetLastError();
   int code = WebRequest("POST", url + "/api/f-events", headers, 10000, data, res, resHeaders);
   if(code == -1)
      g_lastErr = GetLastError() == 4014 ? "Adaugă " + ServerUrl + " la WebRequest (Tools > Options > Expert Advisors)" : "fără conexiune la server";
   else if(code != 200)
      g_lastErr = "server " + IntegerToString(code) + ": " + CharArrayToString(res, 0, WHOLE_ARRAY, CP_UTF8);
   else
      g_lastErr = "";
   FileLog(json);
  }

void FileLog(string line)
  {
   int h = FileOpen("TradersInsightF.log", FILE_READ | FILE_WRITE | FILE_TXT | FILE_COMMON | FILE_ANSI);
   if(h == INVALID_HANDLE) return;
   FileSeek(h, 0, SEEK_END);
   FileWriteString(h, TimeToString(TimeGMT(), TIME_DATE | TIME_SECONDS) + " " + line + "\r\n");
   FileClose(h);
  }

void Notify(string msg)
  {
   Print("TradersInsightF: ", msg);
   if(PushNotify)
      SendNotification("TI " + msg);
  }

void ShowStatus()
  {
   string pos = G("open") > 0
                ? StringFormat("F%d %s %s @%.2f SL %.2f TP %.2f (%s)", (int)G("id"), G("side") > 0 ? "BUY" : "SELL", SignalSymbol, G("entry"), G("sl"), G("tp"), G("real") > 0 ? "real" : "virtual")
                : "fără poziție F";
   Comment("Traders Insight F  ", VERSION, "\n",
           "Simbol: ", SignalSymbol, "  mod: ", CanTradeReal() ? "ORDINE REALE" : "virtual", "\n",
           "Fază: ", g_phase, "  stare: ", g_state, "\n",
           "Ziua anterioară: VAH ", DoubleToString(g_vah, 2), "  POC ", DoubleToString(g_poc, 2), "  VAL ", DoubleToString(g_val, 2), "  VWAP ", DoubleToString(g_vwap, 2), "\n",
           "Ultima evaluare: ", g_reason, "\n",
           pos, "\n",
           "Azi: ", (int)G("trades"), " tranzacții, ", DoubleToString(G("netR"), 2), "R", "\n",
           g_lastErr == "" ? "Server: OK" : "Server: " + g_lastErr);
  }

bool IsPropAccount()
  {
   string s = AccountInfoString(ACCOUNT_COMPANY) + " " + AccountInfoString(ACCOUNT_SERVER) + " " + AccountInfoString(ACCOUNT_NAME);
   StringToLower(s);
   string firms[] = {"fundednext", "ftmo", "the5ers", "fundingpips", "e8", "topstep", "myforexfunds", "alpha capital", "blueberry funded"};
   for(int i = 0; i < ArraySize(firms); i++)
      if(StringFind(s, firms[i]) >= 0) return true;
   return false;
  }
//+------------------------------------------------------------------+
