//+------------------------------------------------------------------+
//| SMCBridge: places SMC Signals trades on the chart's symbol.      |
//| Setup guide: https://smc-signals-production.up.railway.app/mt5   |
//+------------------------------------------------------------------+
#property version "1.00"
#include <Trade\Trade.mqh>

input string ServerUrl = "https://smc-signals-production.up.railway.app";
input string EntryTimeframe = "15m";      // 1m, 5m, 15m, 30m, 1h, 4h
input string HigherTimeframe = "1h";      // must be larger than the entry one
input double RiskPercent = 0.5;           // of equity lost if the stop is hit
input double MaxDailyLossPercent = 3.0;   // no new trades after losing this today
input int    MaxOpenTrades = 3;           // across all charts running this add-on
input int    MinutesBetweenTrades = 60;   // wait after a trade before another on this symbol
input bool   UseSecondTarget = false;     // false = first target (2x the risk)
input bool   AllowRealAccount = false;    // false = demo accounts only
input string ServerSymbol = "";           // only if the server does not know the chart symbol
input int    CheckEverySeconds = 10;
input long   MagicNumber = 26122401;

CTrade trade;
string lastMessage = "";
datetime failedUntil = 0;

void Say(string text)
{
   Comment("SMC Signals: ", text);
   if(text != lastMessage) Print(text);
   lastMessage = text;
}

// Remembered across restarts, so one signal opens one trade.
string FiredKey() { return "SMC_" + _Symbol + "_" + (string)MagicNumber; }

int OnInit()
{
   trade.SetExpertMagicNumber(MagicNumber);
   trade.SetTypeFillingBySymbol(_Symbol);
   EventSetTimer(MathMax(5, CheckEverySeconds));
   Say("started, waiting for the first check");
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason) { EventKillTimer(); Comment(""); }

string UrlEncode(string text)
{
   StringReplace(text, " ", "%20");
   StringReplace(text, "(", "%28");
   StringReplace(text, ")", "%29");
   StringReplace(text, "&", "%26");
   StringReplace(text, "#", "%23");
   return text;
}

string Field(const string &body, string name)
{
   string lines[];
   int n = StringSplit(body, '\n', lines);
   for(int i = 0; i < n; i++)
      if(StringFind(lines[i], name + "=") == 0)
         return StringSubstr(lines[i], StringLen(name) + 1);
   return "";
}

bool DailyLossReached()
{
   MqlDateTime t;
   TimeToStruct(TimeTradeServer(), t);
   t.hour = 0; t.min = 0; t.sec = 0;
   if(!HistorySelect(StructToTime(t), TimeTradeServer() + 60)) return true;
   double closed = 0;
   for(int i = 0; i < HistoryDealsTotal(); i++)
   {
      ulong d = HistoryDealGetTicket(i);
      long type = HistoryDealGetInteger(d, DEAL_TYPE);
      if(type != DEAL_TYPE_BUY && type != DEAL_TYPE_SELL) continue; // skip deposits
      closed += HistoryDealGetDouble(d, DEAL_PROFIT) + HistoryDealGetDouble(d, DEAL_SWAP)
              + HistoryDealGetDouble(d, DEAL_COMMISSION);
   }
   double start = AccountInfoDouble(ACCOUNT_BALANCE) - closed;
   return closed + AccountInfoDouble(ACCOUNT_PROFIT) <= -start * MaxDailyLossPercent / 100.0;
}

int OurOpenTrades()
{
   int count = 0;
   for(int i = 0; i < PositionsTotal(); i++)
      if(PositionGetTicket(i) > 0 && PositionGetInteger(POSITION_MAGIC) == MagicNumber) count++;
   return count;
}

bool SymbolHasPosition()
{
   for(int i = 0; i < PositionsTotal(); i++)
      if(PositionGetSymbol(i) == _Symbol) return true;
   return false;
}

void OnTimer()
{
   if(TimeLocal() < failedUntil) return;

   string name = ServerSymbol == "" ? _Symbol : ServerSymbol;
   string url = ServerUrl + "/api/mt5?symbol=" + UrlEncode(name) + "&ltf=" + EntryTimeframe + "&htf=" + HigherTimeframe;
   char data[], result[];
   string headers;
   ResetLastError();
   int code = WebRequest("GET", url, "", 15000, data, result, headers);
   if(code == -1)
   {
      Say("cannot connect (error " + (string)GetLastError() + "). Add " + ServerUrl + " under Tools > Options > Expert Advisors");
      return;
   }
   string body = CharArrayToString(result, 0, WHOLE_ARRAY, CP_UTF8);
   if(code != 200) { Say("server answered " + (string)code + ": " + body); return; }

   string status = Field(body, "status");
   if(status != "BUY" && status != "SELL")
   {
      GlobalVariableDel(FiredKey()); // the setup ended, the next signal may trade
      Say("watching, signal is " + status);
      return;
   }
   int dir = status == "BUY" ? 1 : -1;
   if(GlobalVariableCheck(FiredKey()) && (int)GlobalVariableGet(FiredKey()) == dir)
   { Say(status + " signal already traded"); return; }

   if(!AllowRealAccount && AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_REAL)
   { Say("this is a real account and AllowRealAccount is off"); return; }
   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) || !MQLInfoInteger(MQL_TRADE_ALLOWED))
   { Say("turn on Algo Trading to let the add-on trade"); return; }
   if(TimeTradeServer() < (datetime)GlobalVariableGet(FiredKey() + "_at") + MinutesBetweenTrades * 60)
   { Say("waiting after the last trade on " + _Symbol); return; }
   if(SymbolHasPosition()) { Say("a trade is already open on " + _Symbol); return; }
   if(OurOpenTrades() >= MaxOpenTrades) { Say("maximum open trades reached"); return; }
   if(DailyLossReached()) { Say("daily loss limit reached, no new trades today"); return; }

   double entry = StringToDouble(Field(body, "entry"));
   double sl = StringToDouble(Field(body, "sl"));
   double tp = StringToDouble(Field(body, UseSecondTarget ? "tp2" : "tp1"));
   double price = SymbolInfoDouble(_Symbol, dir == 1 ? SYMBOL_ASK : SYMBOL_BID);
   double risk = MathAbs(entry - sl);
   if(price <= 0 || risk <= 0) { Say("no usable price yet"); return; }
   // Also catches a chart symbol that does not match the signal's market.
   if(MathAbs(price - entry) > risk * 0.25) { Say("price is too far from the signal entry, skipped"); return; }

   sl = NormalizeDouble(sl, _Digits);
   tp = NormalizeDouble(tp, _Digits);
   double minGap = SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) * _Point;
   if((price - sl) * dir <= minGap || (tp - price) * dir <= minGap)
   { Say("stop or target is too close for the broker, skipped"); return; }

   ENUM_ORDER_TYPE type = dir == 1 ? ORDER_TYPE_BUY : ORDER_TYPE_SELL;
   double lossPerLot = 0;
   if(!OrderCalcProfit(type, _Symbol, 1.0, price, sl, lossPerLot) || lossPerLot >= 0)
   { Say("cannot work out the trade size"); return; }
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   double lots = AccountInfoDouble(ACCOUNT_EQUITY) * RiskPercent / 100.0 / -lossPerLot;
   lots = NormalizeDouble(MathFloor(lots / step) * step, 8);
   lots = MathMin(lots, SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX));
   // Never round up: the smallest size would risk more than asked.
   if(lots < SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN))
   { Say("account too small for RiskPercent on this symbol, skipped"); return; }

   bool sent = trade.PositionOpen(_Symbol, type, lots, price, sl, tp, "SMC " + EntryTimeframe);
   uint ret = trade.ResultRetcode();
   if(sent && (ret == TRADE_RETCODE_DONE || ret == TRADE_RETCODE_PLACED || ret == TRADE_RETCODE_DONE_PARTIAL))
   {
      GlobalVariableSet(FiredKey(), dir);
      GlobalVariableSet(FiredKey() + "_at", (double)TimeTradeServer());
      Say(status + " " + DoubleToString(lots, 2) + " lots opened");
   }
   else
   {
      failedUntil = TimeLocal() + 300;
      Say("order rejected: " + trade.ResultRetcodeDescription() + ". Trying again in 5 minutes");
   }
}
