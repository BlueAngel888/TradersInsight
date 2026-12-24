//+------------------------------------------------------------------+
//| TradersInsightBridge.mq5                                         |
//| Leagă MT5 direct de serverul Traders Insight, fără MetaApi.      |
//|                                                                  |
//| Robotul întreabă serverul la câteva secunde ce are de făcut      |
//| (citiri de cont, prețuri, lumânări sau un ordin confirmat de     |
//| tine în Claude), îl face aici în MT5 și trimite înapoi răspunsul. |
//| Ține și trailing stop-ul pentru ordinele plasate de Claude.      |
//|                                                                  |
//| Instalare (pe scurt):                                            |
//|  1. Tools > Options > Expert Advisors: bifează                   |
//|     "Allow WebRequest for listed URL" și adaugă ServerUrl.       |
//|  2. Copiază fișierul în MQL5/Experts, compilează (F7).           |
//|  3. Trage robotul pe orice grafic al contului DEMO,              |
//|     lipește BridgeKey (de pe pagina /mt5 a serverului)           |
//|     și pornește Algo Trading.                                    |
//|                                                                  |
//| Conturi prop (FundedNext etc.): doar cu AllowPropAccount=true.  |
//+------------------------------------------------------------------+
#property copyright "Traders Insight"
#property version   "1.06"
#property description "Leagă MT5 direct de serverul Traders Insight (fără MetaApi)."

#include <Trade\Trade.mqh>

input string ServerUrl    = "https://traders-insight-mcp.vercel.app"; // Adresa serverului
input string BridgeKey    = "";    // Cheia de pe pagina /mt5 (secretă)
input int    IdleSeconds  = 5;     // Cât de des întreabă serverul când nu are de lucru
input bool   AllowTrading = true;  // false = doar citire, fără ordine
input bool   AllowPropAccount = false; // true = permite și conturi prop (FundedNext etc.); verifică regulile firmei!
input bool   AdoptOpenTrades = true; // pune trailing și pe pozițiile strategiilor deschise înainte (comentariu B, A, FL)
input double TrailBeR    = 0.5;    // Trailing: la +atâția R, SL la break-even
input double TrailDistR  = 0.3;    // Trailing: apoi SL la atâția R în urma celui mai bun preț
input double TrailStepR  = 0.1;    // Trailing: SL se mută din atâția în atâția R

#define VERSION        "1.06"
#define FAST_MS        500         // ritmul cât timp vin cereri
#define FAST_WINDOW_S  60          // cât ține ritmul rapid după ultima cerere
#define HEARTBEAT_S    30
#define TRAIL_FILE     "TradersInsight_trailing.txt"
#define TRAIL_FORMAT   "#v2"       // planurile din fișier sunt deja după trailing-ul de 0,3R
#define ANCHOR         "@"         // plan refăcut din prețul real de umplere (nu din estimarea serverului)

CTrade   g_trade;
string   g_results     = "";       // răspunsuri JSON încă netrimise, separate prin virgulă
ulong    g_nextPollMs  = 0;
datetime g_fastUntil   = 0;
datetime g_lastHb      = 0;
datetime g_lastOk      = 0;
string   g_lastError   = "";
long     g_offset      = 0;        // ora serverului brokerului - GMT, în secunde
string   g_doneCids[];             // ordine deja executate (protecție la dublură)

// Trailing stop: pentru fiecare ordin plasat, pragurile la care mutăm SL.
ulong    g_tTicket[];
int      g_tSide[];
string   g_tSteps[];
int      g_tMiss[];
bool     g_trailV2 = false;        // fișierul are deja planurile noi

//+------------------------------------------------------------------+
int OnInit()
  {
   if(StringLen(BridgeKey) < 16)
     {
      Alert("Traders Insight: lipsește BridgeKey. O găsești pe pagina /mt5 a serverului.");
      return(INIT_PARAMETERS_INCORRECT);
     }
   if(IsPropAccount() && !AllowPropAccount)
     {
      Alert("Traders Insight: cont de la o firmă prop (FundedNext etc.). Ca să-l legi, pune AllowPropAccount=true. Atenție: unele firme interzic EA-urile fără add-on.");
      return(INIT_FAILED);
     }
   g_trade.SetDeviationInPoints(30);
   g_trade.SetAsyncMode(false);
   LoadTrailing();
   if(!g_trailV2)
      MigrateTrailing();
   EventSetMillisecondTimer(FAST_MS);
   g_nextPollMs = 0;
   ShowStatus();
   return(INIT_SUCCEEDED);
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   Comment("");
  }

ulong g_nextAdoptMs = 0;

void OnTimer()
  {
   if(AdoptOpenTrades && AllowTrading && GetTickCount64() >= g_nextAdoptMs)
     {
      AdoptPositions();
      g_nextAdoptMs = GetTickCount64() + 10000;
     }
   ManageTrailing();
   if(GetTickCount64() >= g_nextPollMs)
      Poll();
  }

//+------------------------------------------------------------------+
//| Conversație cu serverul                                          |
//+------------------------------------------------------------------+
void Poll()
  {
   UpdateOffset();
   datetime now = TimeLocal();
   bool hb = (now - g_lastHb >= HEARTBEAT_S);
   string body = "{\"login\":\"" + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) + "\"";
   if(hb)
      body += ",\"hb\":{\"server\":" + JStr(AccountInfoString(ACCOUNT_SERVER)) +
              ",\"company\":" + JStr(AccountInfoString(ACCOUNT_COMPANY)) +
              ",\"name\":" + JStr(AccountInfoString(ACCOUNT_NAME)) +
              ",\"currency\":" + JStr(AccountInfoString(ACCOUNT_CURRENCY)) +
              ",\"tradeMode\":" + JStr(EnumToString((ENUM_ACCOUNT_TRADE_MODE)AccountInfoInteger(ACCOUNT_TRADE_MODE))) +
              ",\"version\":\"" + VERSION + "\"}";
   body += ",\"results\":[" + g_results + "]}";

   char data[];
   int n = StringToCharArray(body, data, 0, WHOLE_ARRAY, CP_UTF8);
   if(n > 0)
      ArrayResize(data, n - 1); // fără terminatorul 0
   char res[];
   string resHeaders;
   string headers = "Content-Type: application/json\r\nX-Bridge-Key: " + BridgeKey + "\r\n";
   string url = ServerUrl;
   if(StringSubstr(url, StringLen(url) - 1) == "/")
      url = StringSubstr(url, 0, StringLen(url) - 1);
   ResetLastError();
   int code = WebRequest("POST", url + "/api/bridge", headers, 15000, data, res, resHeaders);
   string text = CharArrayToString(res, 0, WHOLE_ARRAY, CP_UTF8);

   ulong waitMs = (TimeLocal() < g_fastUntil) ? FAST_MS : (ulong)MathMax(1, IdleSeconds) * 1000;
   g_nextPollMs = GetTickCount64() + waitMs;

   if(code == -1)
     {
      int err = GetLastError();
      g_lastError = (err == 4014)
                    ? "Adaugă " + ServerUrl + " în Tools > Options > Expert Advisors > Allow WebRequest"
                    : "Fără conexiune la server (eroare " + IntegerToString(err) + ")";
      if(StringLen(g_results) > 4000000)
         g_results = ""; // nu ținem la nesfârșit răspunsuri vechi
      ShowStatus();
      return;
     }
   if(code == 403 && StringFind(text, "STOP") == 0)
     {
      Alert("Traders Insight: ", StringSubstr(text, 5));
      ExpertRemove();
      return;
     }
   if(code != 200)
     {
      g_lastError = "Serverul a răspuns " + IntegerToString(code) + ": " + StringSubstr(text, 0, 200);
      if(code == 401 || StringLen(g_results) > 4000000)
         g_results = "";
      ShowStatus();
      return;
     }

   g_results = "";
   g_lastOk = TimeLocal();
   g_lastError = "";
   if(hb)
      g_lastHb = now;

   string lines[];
   int count = StringSplit(text, '\n', lines);
   int handled = 0;
   for(int i = 0; i < count; i++)
     {
      if(StringLen(lines[i]) < 3)
         continue;
      Handle(lines[i]);
      handled++;
     }
   if(handled > 0)
     {
      g_fastUntil = TimeLocal() + FAST_WINDOW_S;
      g_nextPollMs = 0; // trimite răspunsurile imediat
     }
   ShowStatus();
  }

void ShowStatus()
  {
   string s = "Traders Insight bridge " + VERSION + " | cont " + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN));
   if(g_lastError != "")
      s += "\n⚠ " + g_lastError;
   else
      if(g_lastOk > 0)
         s += "\n✓ conectat, ultimul contact " + TimeToString(g_lastOk, TIME_SECONDS);
      else
         s += "\n… mă conectez";
   if(!AllowTrading)
      s += "\nDoar citire (AllowTrading=false)";
   else
      if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED))
         s += "\n⚠ Algo Trading e oprit: ordinele nu pot fi plasate";
   s += "\nTrailing urmărit: " + IntegerToString(ArraySize(g_tTicket));
   Comment(s);
  }

void AddResult(string id, bool ok, string payload)
  {
   string r = "{\"id\":" + JStr(id) + (ok ? ",\"ok\":true,\"data\":" + payload : ",\"ok\":false,\"error\":" + JStr(payload)) + "}";
   if(g_results != "")
      g_results += ",";
   g_results += r;
  }

//+------------------------------------------------------------------+
//| O cerere: "id \t metodă \t k=v&k=v"                              |
//+------------------------------------------------------------------+
string g_keys[];
string g_vals[];

void Handle(string line)
  {
   string parts[];
   int n = StringSplit(line, '\t', parts);
   if(n < 2)
      return;
   string id = parts[0], method = parts[1];
   ParseQuery(n > 2 ? parts[2] : "");
   long exp = (long)StringToInteger(Arg("exp", "0"));
   if(exp > 0 && (long)TimeGMT() > exp)
     {
      AddResult(id, false, "cerere expirată, nu am executat-o");
      return;
     }
   string out = "", err = "";
   if(method == "info")
      out = InfoJson();
   else if(method == "positions")
      out = PositionsJson();
   else if(method == "orders")
      out = OrdersJson();
   else if(method == "deals")
      out = DealsJson((datetime)StringToInteger(Arg("from", "0")), (datetime)StringToInteger(Arg("to", "0")));
   else if(method == "horders")
      out = HistoryOrdersJson((datetime)StringToInteger(Arg("from", "0")), (datetime)StringToInteger(Arg("to", "0")));
   else if(method == "symbols")
      out = SymbolsJson();
   else if(method == "spec")
      out = SpecJson(Arg("symbol", ""), err);
   else if(method == "price")
      out = PriceJson(Arg("symbol", ""), err);
   else if(method == "candles")
      out = CandlesJson(Arg("symbol", ""), Arg("tf", "1h"), (int)StringToInteger(Arg("limit", "300")), err);
   else if(method == "trade")
      out = TradeJson(err);
   else
      err = "metodă necunoscută: " + method;
   if(err != "")
      AddResult(id, false, err);
   else
      AddResult(id, true, out);
  }

void ParseQuery(string q)
  {
   ArrayResize(g_keys, 0);
   ArrayResize(g_vals, 0);
   if(q == "")
      return;
   string pairs[];
   int n = StringSplit(q, '&', pairs);
   for(int i = 0; i < n; i++)
     {
      int eq = StringFind(pairs[i], "=");
      if(eq <= 0)
         continue;
      int k = ArraySize(g_keys);
      ArrayResize(g_keys, k + 1);
      ArrayResize(g_vals, k + 1);
      g_keys[k] = StringSubstr(pairs[i], 0, eq);
      g_vals[k] = UrlDecode(StringSubstr(pairs[i], eq + 1));
     }
  }

string Arg(string key, string def)
  {
   for(int i = 0; i < ArraySize(g_keys); i++)
      if(g_keys[i] == key)
         return g_vals[i];
   return def;
  }

bool HasArg(string key)
  {
   for(int i = 0; i < ArraySize(g_keys); i++)
      if(g_keys[i] == key)
         return true;
   return false;
  }

int HexVal(ushort c)
  {
   if(c >= '0' && c <= '9')
      return c - '0';
   if(c >= 'a' && c <= 'f')
      return c - 'a' + 10;
   if(c >= 'A' && c <= 'F')
      return c - 'A' + 10;
   return -1;
  }

string UrlDecode(string s)
  {
   uchar bytes[];
   int len = StringLen(s), k = 0;
   ArrayResize(bytes, len);
   for(int i = 0; i < len; i++)
     {
      ushort c = StringGetCharacter(s, i);
      if(c == '%' && i + 2 < len && HexVal(StringGetCharacter(s, i + 1)) >= 0 && HexVal(StringGetCharacter(s, i + 2)) >= 0)
        {
         bytes[k++] = (uchar)(HexVal(StringGetCharacter(s, i + 1)) * 16 + HexVal(StringGetCharacter(s, i + 2)));
         i += 2;
        }
      else
         if(c == '+')
            bytes[k++] = ' ';
         else
            bytes[k++] = (uchar)c;
     }
   return CharArrayToString(bytes, 0, k, CP_UTF8);
  }

//+------------------------------------------------------------------+
//| JSON                                                             |
//+------------------------------------------------------------------+
string JStr(string s)
  {
   string r = s;
   StringReplace(r, "\\", "\\\\");
   StringReplace(r, "\"", "\\\"");
   StringReplace(r, "\n", "\\n");
   StringReplace(r, "\r", "\\r");
   StringReplace(r, "\t", "\\t");
   return "\"" + r + "\"";
  }

string JNum(double v)
  {
   if(!MathIsValidNumber(v))
      return "0";
   string s = DoubleToString(v, 8);
   if(StringFind(s, ".") >= 0)
     {
      while(StringLen(s) > 1 && StringSubstr(s, StringLen(s) - 1) == "0")
         s = StringSubstr(s, 0, StringLen(s) - 1);
      if(StringSubstr(s, StringLen(s) - 1) == ".")
         s = StringSubstr(s, 0, StringLen(s) - 1);
     }
   return s;
  }

void UpdateOffset()
  {
   long off = (long)TimeTradeServer() - (long)TimeGMT();
   g_offset = (long)(MathRound(off / 900.0) * 900);
  }

// Ora brokerului -> ISO în UTC.
string Iso(datetime serverTime)
  {
   if(serverTime <= 0)
      return "null";
   MqlDateTime t;
   TimeToStruct((datetime)((long)serverTime - g_offset), t);
   return StringFormat("\"%04d-%02d-%02dT%02d:%02d:%02d.000Z\"", t.year, t.mon, t.day, t.hour, t.min, t.sec);
  }

//+------------------------------------------------------------------+
//| Citiri                                                           |
//+------------------------------------------------------------------+
string InfoJson()
  {
   return "{\"platform\":\"mt5\",\"broker\":" + JStr(AccountInfoString(ACCOUNT_COMPANY)) +
          ",\"currency\":" + JStr(AccountInfoString(ACCOUNT_CURRENCY)) +
          ",\"server\":" + JStr(AccountInfoString(ACCOUNT_SERVER)) +
          ",\"balance\":" + JNum(AccountInfoDouble(ACCOUNT_BALANCE)) +
          ",\"equity\":" + JNum(AccountInfoDouble(ACCOUNT_EQUITY)) +
          ",\"margin\":" + JNum(AccountInfoDouble(ACCOUNT_MARGIN)) +
          ",\"freeMargin\":" + JNum(AccountInfoDouble(ACCOUNT_MARGIN_FREE)) +
          ",\"leverage\":" + IntegerToString(AccountInfoInteger(ACCOUNT_LEVERAGE)) +
          ",\"marginLevel\":" + JNum(AccountInfoDouble(ACCOUNT_MARGIN_LEVEL)) +
          ",\"name\":" + JStr(AccountInfoString(ACCOUNT_NAME)) +
          ",\"login\":" + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) +
          ",\"type\":" + JStr(EnumToString((ENUM_ACCOUNT_TRADE_MODE)AccountInfoInteger(ACCOUNT_TRADE_MODE))) + "}";
  }

string PositionsJson()
  {
   string s = "[";
   int total = PositionsTotal();
   for(int i = 0; i < total; i++)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0)
         continue;
      if(StringLen(s) > 1)
         s += ",";
      s += "{\"id\":\"" + IntegerToString((long)ticket) + "\"" +
           ",\"symbol\":" + JStr(PositionGetString(POSITION_SYMBOL)) +
           ",\"type\":" + JStr(EnumToString((ENUM_POSITION_TYPE)PositionGetInteger(POSITION_TYPE))) +
           ",\"volume\":" + JNum(PositionGetDouble(POSITION_VOLUME)) +
           ",\"openPrice\":" + JNum(PositionGetDouble(POSITION_PRICE_OPEN)) +
           ",\"currentPrice\":" + JNum(PositionGetDouble(POSITION_PRICE_CURRENT)) +
           ",\"stopLoss\":" + JNum(PositionGetDouble(POSITION_SL)) +
           ",\"takeProfit\":" + JNum(PositionGetDouble(POSITION_TP)) +
           ",\"profit\":" + JNum(PositionGetDouble(POSITION_PROFIT)) +
           ",\"swap\":" + JNum(PositionGetDouble(POSITION_SWAP)) +
           ",\"commission\":0" +
           ",\"time\":" + Iso((datetime)PositionGetInteger(POSITION_TIME)) +
           ",\"comment\":" + JStr(PositionGetString(POSITION_COMMENT)) + "}";
     }
   return s + "]";
  }

string OrdersJson()
  {
   string s = "[";
   int total = OrdersTotal();
   for(int i = 0; i < total; i++)
     {
      ulong ticket = OrderGetTicket(i);
      if(ticket == 0)
         continue;
      if(StringLen(s) > 1)
         s += ",";
      s += "{\"id\":\"" + IntegerToString((long)ticket) + "\"" +
           ",\"symbol\":" + JStr(OrderGetString(ORDER_SYMBOL)) +
           ",\"type\":" + JStr(EnumToString((ENUM_ORDER_TYPE)OrderGetInteger(ORDER_TYPE))) +
           ",\"state\":" + JStr(EnumToString((ENUM_ORDER_STATE)OrderGetInteger(ORDER_STATE))) +
           ",\"volume\":" + JNum(OrderGetDouble(ORDER_VOLUME_INITIAL)) +
           ",\"currentVolume\":" + JNum(OrderGetDouble(ORDER_VOLUME_CURRENT)) +
           ",\"openPrice\":" + JNum(OrderGetDouble(ORDER_PRICE_OPEN)) +
           ",\"stopLoss\":" + JNum(OrderGetDouble(ORDER_SL)) +
           ",\"takeProfit\":" + JNum(OrderGetDouble(ORDER_TP)) +
           ",\"time\":" + Iso((datetime)OrderGetInteger(ORDER_TIME_SETUP)) +
           ",\"comment\":" + JStr(OrderGetString(ORDER_COMMENT)) + "}";
     }
   return s + "]";
  }

string DealsJson(datetime fromUtc, datetime toUtc)
  {
   string s = "[";
   if(!HistorySelect((datetime)((long)fromUtc + g_offset), (datetime)((long)toUtc + g_offset)))
      return s + "]";
   int total = HistoryDealsTotal();
   for(int i = 0; i < total; i++)
     {
      ulong t = HistoryDealGetTicket(i);
      if(t == 0)
         continue;
      if(StringLen(s) > 1)
         s += ",";
      s += "{\"id\":\"" + IntegerToString((long)t) + "\"" +
           ",\"type\":" + JStr(EnumToString((ENUM_DEAL_TYPE)HistoryDealGetInteger(t, DEAL_TYPE))) +
           ",\"entryType\":" + JStr(EnumToString((ENUM_DEAL_ENTRY)HistoryDealGetInteger(t, DEAL_ENTRY))) +
           ",\"symbol\":" + JStr(HistoryDealGetString(t, DEAL_SYMBOL)) +
           ",\"volume\":" + JNum(HistoryDealGetDouble(t, DEAL_VOLUME)) +
           ",\"price\":" + JNum(HistoryDealGetDouble(t, DEAL_PRICE)) +
           ",\"profit\":" + JNum(HistoryDealGetDouble(t, DEAL_PROFIT)) +
           ",\"swap\":" + JNum(HistoryDealGetDouble(t, DEAL_SWAP)) +
           ",\"commission\":" + JNum(HistoryDealGetDouble(t, DEAL_COMMISSION)) +
           ",\"time\":" + Iso((datetime)HistoryDealGetInteger(t, DEAL_TIME)) +
           ",\"positionId\":\"" + IntegerToString(HistoryDealGetInteger(t, DEAL_POSITION_ID)) + "\"" +
           ",\"orderId\":\"" + IntegerToString(HistoryDealGetInteger(t, DEAL_ORDER)) + "\"" +
           ",\"comment\":" + JStr(HistoryDealGetString(t, DEAL_COMMENT)) + "}";
     }
   return s + "]";
  }

string HistoryOrdersJson(datetime fromUtc, datetime toUtc)
  {
   string s = "[";
   if(!HistorySelect((datetime)((long)fromUtc + g_offset), (datetime)((long)toUtc + g_offset)))
      return s + "]";
   int total = HistoryOrdersTotal();
   for(int i = 0; i < total; i++)
     {
      ulong t = HistoryOrderGetTicket(i);
      if(t == 0)
         continue;
      if(StringLen(s) > 1)
         s += ",";
      s += "{\"id\":\"" + IntegerToString((long)t) + "\"" +
           ",\"symbol\":" + JStr(HistoryOrderGetString(t, ORDER_SYMBOL)) +
           ",\"type\":" + JStr(EnumToString((ENUM_ORDER_TYPE)HistoryOrderGetInteger(t, ORDER_TYPE))) +
           ",\"state\":" + JStr(EnumToString((ENUM_ORDER_STATE)HistoryOrderGetInteger(t, ORDER_STATE))) +
           ",\"volume\":" + JNum(HistoryOrderGetDouble(t, ORDER_VOLUME_INITIAL)) +
           ",\"currentVolume\":" + JNum(HistoryOrderGetDouble(t, ORDER_VOLUME_CURRENT)) +
           ",\"openPrice\":" + JNum(HistoryOrderGetDouble(t, ORDER_PRICE_OPEN)) +
           ",\"stopLoss\":" + JNum(HistoryOrderGetDouble(t, ORDER_SL)) +
           ",\"takeProfit\":" + JNum(HistoryOrderGetDouble(t, ORDER_TP)) +
           ",\"time\":" + Iso((datetime)HistoryOrderGetInteger(t, ORDER_TIME_SETUP)) +
           ",\"doneTime\":" + Iso((datetime)HistoryOrderGetInteger(t, ORDER_TIME_DONE)) +
           ",\"positionId\":\"" + IntegerToString(HistoryOrderGetInteger(t, ORDER_POSITION_ID)) + "\"" +
           ",\"comment\":" + JStr(HistoryOrderGetString(t, ORDER_COMMENT)) + "}";
     }
   return s + "]";
  }

string SymbolsJson()
  {
   string s = "[";
   int total = SymbolsTotal(false);
   for(int i = 0; i < total; i++)
     {
      if(i > 0)
         s += ",";
      s += JStr(SymbolName(i, false));
     }
   return s + "]";
  }

bool EnsureSymbol(string sym, string &err)
  {
   if(sym == "")
     {
      err = "lipsește simbolul";
      return false;
     }
   bool custom = false;
   if(!SymbolExist(sym, custom))
     {
      err = "simbolul " + sym + " nu există la acest broker";
      return false;
     }
   SymbolSelect(sym, true);
   return true;
  }

string SpecJson(string sym, string &err)
  {
   if(!EnsureSymbol(sym, err))
      return "";
   return "{\"symbol\":" + JStr(sym) +
          ",\"tickSize\":" + JNum(SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE)) +
          ",\"minVolume\":" + JNum(SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN)) +
          ",\"maxVolume\":" + JNum(SymbolInfoDouble(sym, SYMBOL_VOLUME_MAX)) +
          ",\"volumeStep\":" + JNum(SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP)) +
          ",\"contractSize\":" + JNum(SymbolInfoDouble(sym, SYMBOL_TRADE_CONTRACT_SIZE)) +
          ",\"profitCurrency\":" + JStr(SymbolInfoString(sym, SYMBOL_CURRENCY_PROFIT)) +
          ",\"digits\":" + IntegerToString(SymbolInfoInteger(sym, SYMBOL_DIGITS)) +
          ",\"stopsLevel\":" + IntegerToString(SymbolInfoInteger(sym, SYMBOL_TRADE_STOPS_LEVEL)) +
          ",\"description\":" + JStr(SymbolInfoString(sym, SYMBOL_DESCRIPTION)) + "}";
  }

string PriceJson(string sym, string &err)
  {
   if(!EnsureSymbol(sym, err))
      return "";
   MqlTick tick;
   bool got = false;
   for(int i = 0; i < 10 && !got; i++)
     {
      got = SymbolInfoTick(sym, tick) && tick.bid > 0;
      if(!got)
         Sleep(200);
     }
   if(!got)
     {
      err = "nu am preț pentru " + sym + " (piața e închisă sau simbolul nu e încărcat)";
      return "";
     }
   return "{\"symbol\":" + JStr(sym) +
          ",\"bid\":" + JNum(tick.bid) + ",\"ask\":" + JNum(tick.ask) +
          ",\"profitTickValue\":" + JNum(SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE_PROFIT)) +
          ",\"lossTickValue\":" + JNum(SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE_LOSS)) +
          ",\"time\":" + Iso(tick.time) + "}";
  }

ENUM_TIMEFRAMES ParseTf(string tf)
  {
   if(tf == "1m")  return PERIOD_M1;
   if(tf == "3m")  return PERIOD_M3;
   if(tf == "5m")  return PERIOD_M5;
   if(tf == "10m") return PERIOD_M10;
   if(tf == "15m") return PERIOD_M15;
   if(tf == "30m") return PERIOD_M30;
   if(tf == "1h")  return PERIOD_H1;
   if(tf == "4h")  return PERIOD_H4;
   if(tf == "1d")  return PERIOD_D1;
   if(tf == "1w")  return PERIOD_W1;
   if(tf == "1mn") return PERIOD_MN1;
   return PERIOD_CURRENT;
  }

string CandlesJson(string sym, string tfName, int limit, string &err)
  {
   if(!EnsureSymbol(sym, err))
      return "";
   ENUM_TIMEFRAMES tf = ParseTf(tfName);
   if(tf == PERIOD_CURRENT)
     {
      err = "interval necunoscut: " + tfName;
      return "";
     }
   limit = (int)MathMax(1, MathMin(1000, limit));
   MqlRates rates[];
   ArraySetAsSeries(rates, false);
   int n = -1;
   // Prima cerere pe un simbol/interval poate porni descărcarea istoricului.
   for(int i = 0; i < 15 && n <= 0; i++)
     {
      n = CopyRates(sym, tf, 0, limit, rates);
      if(n <= 0)
         Sleep(300);
     }
   if(n <= 0)
     {
      err = "istoricul pentru " + sym + " " + tfName + " încă se încarcă; încearcă din nou";
      return "";
     }
   int digits = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   string s = "[";
   for(int i = 0; i < n; i++)
     {
      if(i > 0)
         s += ",";
      s += "{\"time\":" + Iso(rates[i].time) +
           ",\"open\":" + DoubleToString(rates[i].open, digits) +
           ",\"high\":" + DoubleToString(rates[i].high, digits) +
           ",\"low\":" + DoubleToString(rates[i].low, digits) +
           ",\"close\":" + DoubleToString(rates[i].close, digits) +
           ",\"tickVolume\":" + IntegerToString(rates[i].tick_volume) +
           ",\"volume\":" + IntegerToString(rates[i].real_volume) + "}";
     }
   return s + "]";
  }

//+------------------------------------------------------------------+
//| Tranzacții (doar cele confirmate în Claude, verificate pe server) |
//+------------------------------------------------------------------+
string RetcodeName(uint c)
  {
   switch(c)
     {
      case 10004: return "TRADE_RETCODE_REQUOTE";
      case 10006: return "TRADE_RETCODE_REJECT";
      case 10007: return "TRADE_RETCODE_CANCEL";
      case 10008: return "TRADE_RETCODE_PLACED";
      case 10009: return "TRADE_RETCODE_DONE";
      case 10010: return "TRADE_RETCODE_DONE_PARTIAL";
      case 10011: return "TRADE_RETCODE_ERROR";
      case 10013: return "TRADE_RETCODE_INVALID";
      case 10014: return "TRADE_RETCODE_INVALID_VOLUME";
      case 10015: return "TRADE_RETCODE_INVALID_PRICE";
      case 10016: return "TRADE_RETCODE_INVALID_STOPS";
      case 10017: return "TRADE_RETCODE_TRADE_DISABLED";
      case 10018: return "TRADE_RETCODE_MARKET_CLOSED";
      case 10019: return "TRADE_RETCODE_NO_MONEY";
      case 10021: return "TRADE_RETCODE_PRICE_OFF";
      case 10025: return "TRADE_RETCODE_NO_CHANGES";
      case 10027: return "TRADE_RETCODE_CLIENT_DISABLES_AT";
      case 10030: return "TRADE_RETCODE_INVALID_FILL";
     }
   return "TRADE_RETCODE_" + IntegerToString(c);
  }

bool CidDone(string cid)
  {
   for(int i = 0; i < ArraySize(g_doneCids); i++)
      if(g_doneCids[i] == cid)
         return true;
   return false;
  }

void MarkCid(string cid)
  {
   int n = ArraySize(g_doneCids);
   if(n >= 200)
     {
      ArrayRemove(g_doneCids, 0, 100);
      n = ArraySize(g_doneCids);
     }
   ArrayResize(g_doneCids, n + 1);
   g_doneCids[n] = cid;
  }

double ArgD(string key)
  {
   return HasArg(key) ? StringToDouble(Arg(key, "0")) : 0.0;
  }

string TradeJson(string &err)
  {
   if(!AllowTrading)
     {
      err = "robotul e pornit doar-citire (AllowTrading=false)";
      return "";
     }
   string a = Arg("a", "");
   string cid = Arg("cid", "");
   if(cid != "" && CidDone(cid))
     {
      err = "ordinul acesta a fost deja executat";
      return "";
     }
   bool sent = false;
   string orderId = "", positionId = "";

   if(a == "open")
     {
      string sym = Arg("symbol", "");
      if(!EnsureSymbol(sym, err))
         return "";
      string type = Arg("type", "");
      double vol = ArgD("volume"), price = ArgD("price"), sl = ArgD("sl"), tp = ArgD("tp");
      string comment = Arg("comment", "");
      int digits = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
      price = NormalizeDouble(price, digits);
      sl = NormalizeDouble(sl, digits);
      tp = NormalizeDouble(tp, digits);
      g_trade.SetTypeFillingBySymbol(sym);
      if(type == "buy")             sent = g_trade.Buy(vol, sym, 0, sl, tp, comment);
      else if(type == "sell")       sent = g_trade.Sell(vol, sym, 0, sl, tp, comment);
      else if(type == "buy_limit")  sent = g_trade.BuyLimit(vol, price, sym, sl, tp, ORDER_TIME_GTC, 0, comment);
      else if(type == "sell_limit") sent = g_trade.SellLimit(vol, price, sym, sl, tp, ORDER_TIME_GTC, 0, comment);
      else if(type == "buy_stop")   sent = g_trade.BuyStop(vol, price, sym, sl, tp, ORDER_TIME_GTC, 0, comment);
      else if(type == "sell_stop")  sent = g_trade.SellStop(vol, price, sym, sl, tp, ORDER_TIME_GTC, 0, comment);
      else
        {
         err = "tip de ordin necunoscut: " + type;
         return "";
        }
      ulong order = g_trade.ResultOrder();
      if(order > 0)
        {
         orderId = IntegerToString((long)order);
         if(type == "buy" || type == "sell")
            positionId = orderId; // în MT5 poziția poartă tichetul ordinului care a deschis-o
         if(HasArg("trail"))
            AddTrailing(order, StringFind(type, "buy") == 0 ? 1 : -1, Arg("trail", ""));
        }
     }
   else if(a == "pmod")
     {
      ulong ticket = (ulong)StringToInteger(Arg("position", "0"));
      if(!PositionSelectByTicket(ticket))
        {
         err = "nu găsesc poziția " + Arg("position", "");
         return "";
        }
      double sl = HasArg("sl") ? ArgD("sl") : PositionGetDouble(POSITION_SL);
      double tp = HasArg("tp") ? ArgD("tp") : PositionGetDouble(POSITION_TP);
      sent = g_trade.PositionModify(ticket, sl, tp);
      positionId = IntegerToString((long)ticket);
      if(sent && HasArg("sl"))
         ReplanAfterSlMove(ticket, sl, tp);
     }
   else if(a == "omod")
     {
      ulong ticket = (ulong)StringToInteger(Arg("order", "0"));
      if(!OrderSelect(ticket))
        {
         err = "nu găsesc ordinul " + Arg("order", "");
         return "";
        }
      double price = HasArg("price") ? ArgD("price") : OrderGetDouble(ORDER_PRICE_OPEN);
      double sl = HasArg("sl") ? ArgD("sl") : OrderGetDouble(ORDER_SL);
      double tp = HasArg("tp") ? ArgD("tp") : OrderGetDouble(ORDER_TP);
      sent = g_trade.OrderModify(ticket, price, sl, tp,
                                 (ENUM_ORDER_TYPE_TIME)OrderGetInteger(ORDER_TYPE_TIME),
                                 (datetime)OrderGetInteger(ORDER_TIME_EXPIRATION));
      orderId = IntegerToString((long)ticket);
     }
   else if(a == "close")
     {
      ulong ticket = (ulong)StringToInteger(Arg("position", "0"));
      if(!PositionSelectByTicket(ticket))
        {
         err = "nu găsesc poziția " + Arg("position", "");
         return "";
        }
      g_trade.SetTypeFillingBySymbol(PositionGetString(POSITION_SYMBOL));
      sent = HasArg("volume") ? g_trade.PositionClosePartial(ticket, ArgD("volume")) : g_trade.PositionClose(ticket);
      positionId = IntegerToString((long)ticket);
     }
   else if(a == "cancel")
     {
      ulong ticket = (ulong)StringToInteger(Arg("order", "0"));
      sent = g_trade.OrderDelete(ticket);
      orderId = IntegerToString((long)ticket);
     }
   else
     {
      err = "acțiune necunoscută: " + a;
      return "";
     }

   uint rc = g_trade.ResultRetcode();
   if(cid != "" && (rc == 10008 || rc == 10009 || rc == 10010))
      MarkCid(cid);
   string msg = g_trade.ResultRetcodeDescription();
   if(g_trade.ResultComment() != "")
      msg += " (" + g_trade.ResultComment() + ")";
   if(!sent && rc == 0)
      msg = "MT5 a refuzat cererea (eroare " + IntegerToString(GetLastError()) + ")";
   string s = "{\"numericCode\":" + IntegerToString(rc) +
              ",\"stringCode\":" + JStr(RetcodeName(rc)) +
              ",\"message\":" + JStr(msg);
   if(orderId != "")
      s += ",\"orderId\":" + JStr(orderId);
   if(positionId != "")
      s += ",\"positionId\":" + JStr(positionId);
   return s + "}";
  }

//+------------------------------------------------------------------+
//| Trailing stop: la fiecare prag atins, SL se mută la nivelul dat  |
//| (implicit la +0,5R break-even, apoi 0,3R în urma prețului,       |
//| din 0,1R în 0,1R; planul vine de la server la fiecare ordin).    |
//+------------------------------------------------------------------+
// Planul de trailing ca listă prag:SL, din intrare, SL inițial și TP (ca rTrailing de pe server).
string BuildSteps(int side, double entry, double sl0, double tp, int digits, string sym = "")
  {
   double r = side > 0 ? entry - sl0 : sl0 - entry;
   if(sl0 <= 0 || r <= 0 || TrailStepR <= 0)
      return "";
   // Brokerul refuză un SL mai aproape de preț decât stops level + spread. Când 0,3R e
   // mai mic (acțiuni cu R mic), SL-ul stă la această distanță minimă în urma pragului.
   double gapR = 0;
   if(sym != "")
     {
      double point = SymbolInfoDouble(sym, SYMBOL_POINT);
      double gap = SymbolInfoInteger(sym, SYMBOL_TRADE_STOPS_LEVEL) * point
                   + MathMax(0, SymbolInfoDouble(sym, SYMBOL_ASK) - SymbolInfoDouble(sym, SYMBOL_BID));
      gapR = gap / r;
     }
   double target = tp > 0 ? MathAbs(tp - entry) / r : 3;
   string steps = "";
   double last = -1e9;
   for(int i = (int)MathCeil(TrailBeR / TrailStepR - 1e-9); i * TrailStepR < target - 1e-9; i++)
     {
      double k = i * TrailStepR;
      double lock = k < TrailBeR + TrailStepR - 1e-9 ? 0 : MathMax(0, k - TrailDistR);
      if(k - lock < gapR)
         lock = k - gapR;
      if(lock < 0)
         continue; // încă prea aproape pentru break-even
      double sl = NormalizeDouble(entry + side * lock * r, digits);
      if(side * (sl - last) <= 0 && last > -1e8)
         continue;
      last = sl;
      if(steps != "")
         steps += ",";
      steps += DoubleToString(entry + side * k * r, digits) + ":" + DoubleToString(sl, digits);
     }
   return steps;
  }

// SL-ul inițial al poziției: din ordinul care a deschis-o (trailing-ul mută SL-ul curent).
double InitialSl(ulong posId, double fallback)
  {
   double sl0 = fallback;
   if(HistorySelectByPosition(posId))
      for(int k = 0; k < HistoryOrdersTotal(); k++)
        {
         ulong o = HistoryOrderGetTicket(k);
         if(o == posId && HistoryOrderGetDouble(o, ORDER_SL) > 0)
            sl0 = HistoryOrderGetDouble(o, ORDER_SL);
        }
   return sl0;
  }

// O singură dată, la prima pornire a v1.04: planurile vechi (1R) ale ordinelor și
// pozițiilor deja urmărite sunt refăcute cu trailing-ul nou. SL-ul nu coboară niciodată.
void MigrateTrailing()
  {
   for(int i = 0; i < ArraySize(g_tTicket); i++)
     {
      ulong id = g_tTicket[i];
      int side = g_tSide[i];
      string steps = "";
      bool found = false;
      for(int p = PositionsTotal() - 1; p >= 0 && !found; p--)
        {
         ulong t = PositionGetTicket(p);
         if(t == 0 || (ulong)PositionGetInteger(POSITION_IDENTIFIER) != id)
            continue;
         found = true;
         string sym = PositionGetString(POSITION_SYMBOL);
         double entry = PositionGetDouble(POSITION_PRICE_OPEN);
         double tp = PositionGetDouble(POSITION_TP);
         double sl0 = InitialSl(id, PositionGetDouble(POSITION_SL));
         steps = BuildSteps(side, entry, sl0, tp, (int)SymbolInfoInteger(sym, SYMBOL_DIGITS), sym);
         if(steps != "")
            steps = ANCHOR + steps;
        }
      if(!found && OrderSelect(id))
        {
         found = true;
         string sym = OrderGetString(ORDER_SYMBOL);
         steps = BuildSteps(side, OrderGetDouble(ORDER_PRICE_OPEN), OrderGetDouble(ORDER_SL), OrderGetDouble(ORDER_TP), (int)SymbolInfoInteger(sym, SYMBOL_DIGITS), sym);
        }
      if(steps != "")
        {
         g_tSteps[i] = steps;
         PrintFormat("Traders Insight: trailing nou (BE +%.1fR, apoi %.1fR în urmă) pe #%I64u", TrailBeR, TrailDistR, id);
        }
     }
   g_trailV2 = true;
   SaveTrailing();
  }

void AddTrailing(ulong ticket, int side, string steps)
  {
   if(steps == "")
      return;
   int n = ArraySize(g_tTicket);
   ArrayResize(g_tTicket, n + 1);
   ArrayResize(g_tSide, n + 1);
   ArrayResize(g_tSteps, n + 1);
   ArrayResize(g_tMiss, n + 1);
   g_tTicket[n] = ticket;
   g_tSide[n] = side;
   g_tSteps[n] = steps;
   g_tMiss[n] = 0;
   SaveTrailing();
  }

bool HasTrailing(ulong ticket)
  {
   for(int i = 0; i < ArraySize(g_tTicket); i++)
      if(g_tTicket[i] == ticket)
         return true;
   return false;
  }

// Comentariile strategiilor încep cu literele lor (V, O, W, U, R, P, S, LB, N, T, FL, B, A).
// Ordinele trimise prin MetaApi pot avea în față „TE_<id>:”. Pozițiile robotului F
// („F” + număr) le gestionează robotul F, iar cele de test și cele manuale (fără comentariu) nu.
bool IsStrategyComment(string c)
  {
   StringToUpper(c);
   int colon = StringFind(c, ":");
   if(StringFind(c, "TE_") == 0 && colon > 0)
      c = StringSubstr(c, colon + 1);
   if(c == "" || StringFind(c, "TEST") == 0)
      return false;
   if(StringGetCharacter(c, 0) == 'F' && StringLen(c) > 1)
     {
      ushort c1 = StringGetCharacter(c, 1);
      if(c1 >= '0' && c1 <= '9')
         return false;
     }
   string codes[] = {"FL", "LB", "A", "B", "N", "O", "P", "R", "S", "T", "U", "V", "W"};
   for(int i = 0; i < ArraySize(codes); i++)
      if(StringFind(c, codes[i]) == 0)
         return true;
   return false;
  }

// Pozițiile deschise înainte de robot (de ex. prin MetaApi) nu au plan de trailing.
// Le facem unul din SL-ul inițial al ordinului care le-a deschis (BuildSteps).
void AdoptPositions()
  {
   for(int p = PositionsTotal() - 1; p >= 0; p--)
     {
      ulong t = PositionGetTicket(p);
      if(t == 0)
         continue;
      ulong id = (ulong)PositionGetInteger(POSITION_IDENTIFIER);
      if(HasTrailing(id) || !IsStrategyComment(PositionGetString(POSITION_COMMENT)))
         continue;
      string sym = PositionGetString(POSITION_SYMBOL);
      int side = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY ? 1 : -1;
      double entry = PositionGetDouble(POSITION_PRICE_OPEN);
      double tp = PositionGetDouble(POSITION_TP);
      double sl0 = InitialSl(id, PositionGetDouble(POSITION_SL));
      if(!PositionSelectByTicket(t))
         continue;
      int digits = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
      string steps = BuildSteps(side, entry, sl0, tp, digits, sym);
      if(steps == "")
         continue; // fără SL inițial pe pierdere nu știm cât e 1R
      AddTrailing(id, side, ANCHOR + steps);
      PrintFormat("Traders Insight: trailing activat pe %s #%I64u (SL inițial %s)", sym, t, DoubleToString(sl0, digits));
     }
  }

// O strategie a mutat SL-ul unei poziții cu trailing. Dacă noul SL e tot pe partea de
// pierdere (un risc nou, nu un profit blocat), planul se reface cu 1R = intrare→SL nou.
// Un SL mutat în profit (break-even sau mai sus) nu schimbă planul.
void ReplanAfterSlMove(ulong ticket, double sl, double tp)
  {
   if(!PositionSelectByTicket(ticket))
      return;
   ulong id = (ulong)PositionGetInteger(POSITION_IDENTIFIER);
   int side = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY ? 1 : -1;
   double entry = PositionGetDouble(POSITION_PRICE_OPEN);
   if(sl <= 0 || (side > 0 ? sl >= entry : sl <= entry))
      return;
   string sym = PositionGetString(POSITION_SYMBOL);
   string steps = BuildSteps(side, entry, sl, tp, (int)SymbolInfoInteger(sym, SYMBOL_DIGITS), sym);
   for(int i = 0; i < ArraySize(g_tTicket); i++)
      if(g_tTicket[i] == id)
        {
         if(steps == "")
            RemoveTrailing(i);
         else
           {
            g_tSteps[i] = ANCHOR + steps;
            SaveTrailing();
           }
         PrintFormat("Traders Insight: SL mutat pe #%I64u, trailing refăcut cu 1R = %s", id, DoubleToString(MathAbs(entry - sl), (int)SymbolInfoInteger(sym, SYMBOL_DIGITS)));
         return;
        }
  }

void RemoveTrailing(int i)
  {
   ArrayRemove(g_tTicket, i, 1);
   ArrayRemove(g_tSide, i, 1);
   ArrayRemove(g_tSteps, i, 1);
   ArrayRemove(g_tMiss, i, 1);
   SaveTrailing();
  }

void ManageTrailing()
  {
   for(int i = ArraySize(g_tTicket) - 1; i >= 0; i--)
     {
      ulong pos = 0;
      for(int p = PositionsTotal() - 1; p >= 0; p--)
        {
         ulong t = PositionGetTicket(p);
         if(t > 0 && (ulong)PositionGetInteger(POSITION_IDENTIFIER) == g_tTicket[i])
           {
            pos = t;
            break;
           }
        }
      if(pos == 0)
        {
         if(OrderSelect(g_tTicket[i]))
            g_tMiss[i] = 0; // ordinul limit încă așteaptă
         else
            if(++g_tMiss[i] >= 20)
               RemoveTrailing(i); // poziția s-a închis (sau ordinul a fost anulat)
         continue;
        }
      g_tMiss[i] = 0;
      if(!PositionSelectByTicket(pos))
         continue;
      string sym = PositionGetString(POSITION_SYMBOL);
      int side = g_tSide[i];
      // Prima dată când vedem poziția: planul de la server e făcut din prețul estimat la
      // preview; îl refacem din prețul real de umplere și SL-ul inițial al ordinului.
      if(StringFind(g_tSteps[i], ANCHOR) != 0)
        {
         double entry = PositionGetDouble(POSITION_PRICE_OPEN);
         double tp0 = PositionGetDouble(POSITION_TP);
         double sl0 = InitialSl(g_tTicket[i], PositionGetDouble(POSITION_SL));
         int dg = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
         string fresh = BuildSteps(side, entry, sl0, tp0, dg, sym);
         g_tSteps[i] = ANCHOR + (fresh != "" ? fresh : g_tSteps[i]);
         SaveTrailing();
         PrintFormat("Traders Insight: trailing #%I64u refăcut din umplere %s (SL inițial %s)", g_tTicket[i], DoubleToString(entry, dg), DoubleToString(sl0, dg));
         if(!PositionSelectByTicket(pos))
            continue;
        }
      double price = side > 0 ? SymbolInfoDouble(sym, SYMBOL_BID) : SymbolInfoDouble(sym, SYMBOL_ASK);
      if(price <= 0)
         continue;
      double curSl = PositionGetDouble(POSITION_SL);
      double curTp = PositionGetDouble(POSITION_TP);
      double best = 0;
      string plan = g_tSteps[i];
      if(StringFind(plan, ANCHOR) == 0)
         plan = StringSubstr(plan, StringLen(ANCHOR));
      string steps[];
      int n = StringSplit(plan, ',', steps);
      for(int k = 0; k < n; k++)
        {
         string pair[];
         if(StringSplit(steps[k], ':', pair) != 2)
            continue;
         double thr = StringToDouble(pair[0]), sl = StringToDouble(pair[1]);
         bool reached = side > 0 ? price >= thr : price <= thr;
         if(reached && (best == 0 || (side > 0 ? sl > best : sl < best)))
            best = sl;
        }
      if(best == 0)
         continue;
      double point = SymbolInfoDouble(sym, SYMBOL_POINT);
      best = NormalizeDouble(best, (int)SymbolInfoInteger(sym, SYMBOL_DIGITS));
      bool better = side > 0 ? best > curSl + point / 2 : (curSl == 0 || best < curSl - point / 2);
      if(better)
        {
         if(g_trade.PositionModify(pos, best, curTp))
            PrintFormat("Traders Insight: trailing %s #%I64u SL %s -> %s", sym, pos, DoubleToString(curSl, 5), DoubleToString(best, 5));
        }
     }
  }

void SaveTrailing()
  {
   int h = FileOpen(TRAIL_FILE, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(h == INVALID_HANDLE)
      return;
   if(g_trailV2)
      FileWriteString(h, TRAIL_FORMAT + "\n");
   for(int i = 0; i < ArraySize(g_tTicket); i++)
      FileWriteString(h, IntegerToString((long)g_tTicket[i]) + ";" + IntegerToString(g_tSide[i]) + ";" + g_tSteps[i] + "\n");
   FileClose(h);
  }

void LoadTrailing()
  {
   ArrayResize(g_tTicket, 0);
   ArrayResize(g_tSide, 0);
   ArrayResize(g_tSteps, 0);
   ArrayResize(g_tMiss, 0);
   g_trailV2 = false;
   if(!FileIsExist(TRAIL_FILE))
      return;
   int h = FileOpen(TRAIL_FILE, FILE_READ | FILE_TXT | FILE_ANSI);
   if(h == INVALID_HANDLE)
      return;
   while(!FileIsEnding(h))
     {
      string line = FileReadString(h);
      if(line == TRAIL_FORMAT)
        {
         g_trailV2 = true;
         continue;
        }
      string f[];
      if(StringSplit(line, ';', f) != 3)
         continue;
      int n = ArraySize(g_tTicket);
      ArrayResize(g_tTicket, n + 1);
      ArrayResize(g_tSide, n + 1);
      ArrayResize(g_tSteps, n + 1);
      ArrayResize(g_tMiss, n + 1);
      g_tTicket[n] = (ulong)StringToInteger(f[0]);
      g_tSide[n] = (int)StringToInteger(f[1]);
      g_tSteps[n] = f[2];
      g_tMiss[n] = 0;
     }
   FileClose(h);
  }

//+------------------------------------------------------------------+
//| Conturi prop: FundedNext & co. interzic EA-urile fără add-on.    |
//+------------------------------------------------------------------+
bool IsPropAccount()
  {
   string text = AccountInfoString(ACCOUNT_COMPANY) + " " + AccountInfoString(ACCOUNT_SERVER) + " " + AccountInfoString(ACCOUNT_NAME);
   StringToLower(text);
   string hints[] = {"fundednext", "funded", "ftmo", "prop", "the5ers", "5ers", "fundingpips", "topstep", "alpha capital", "fxify", "challenge", "evaluation"};
   for(int i = 0; i < ArraySize(hints); i++)
      if(StringFind(text, hints[i]) >= 0)
         return true;
   return false;
  }
//+------------------------------------------------------------------+
