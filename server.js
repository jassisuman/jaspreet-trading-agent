"use strict";
/**
 * Jaspreet Trading Bridge — Cloud Server v2.0
 * Deploy free on Railway.app
 *
 * TWO-WAY TELEGRAM BOT COMMANDS:
 *   /status    → balance, equity, daily limit, phase progress
 *   /positions → all open MT5 trades live
 *   /risk      → max lots you can take right now
 *   /phase     → phase 1 progress + trades remaining
 *   /brief     → generate AI daily brief on demand
 *   /help      → list all commands
 *
 * AUTO ALERTS (no action needed):
 *   • Signal alert when price near key level (EUR/USD, GBP/USD, Gold, XRP, XLM)
 *   • Post-trade guidance every time MT5 trade opens or closes
 *   • Breach alarm at 50% / 70% / 90% of daily $750 limit
 *   • XRP milestone alerts at $1.30, $1.50, $1.75, $2.00, $2.19, $2.50, $3, $3.84, $5
 *   • 9 AM Dubai daily AI brief
 *   • 11 AM Dubai London session alert with safe lot size
 *   • 3:30 PM Dubai NY session reminder
 *   • Sunday 8 PM Dubai weekly summary
 */

const express = require("express");
const cors    = require("cors");
const cron    = require("node-cron");
const fetch   = require("node-fetch");
const app     = express();
const PORT    = process.env.PORT || 3001;

// ── CONFIG (set as environment variables on Railway) ──────────────
const TG_TOKEN      = process.env.TG_TOKEN      || "8877904545:AAE9bZf4v9Ch4rC2AV2tQtdiIKquHq4Sya4";
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || "";
const BRIDGE_SECRET = process.env.BRIDGE_SECRET || "jaspreet_bridge_2026";

// FundedNext account rules
const ACC = { init:15000, dailyLim:750, maxDD:1500, floor:13500, p1:1200, p2:750 };

// ── LIVE STATE ────────────────────────────────────────────────────
let S = {
  positions:     [],
  prevPositions: [],
  account: {
    balance:15000, equity:15000, margin:0, freeMargin:15000,
    marginLevel:0, profit:0, login:14098955, server:"FundedNext-Server2"
  },
  history:      [],
  closedPnl:    0,
  chatId:       process.env.TG_CHAT_ID || "",
  lastSync:     null,
  bridgeAlive:  false,
  alerts:       [],
  tradesToday:  0,
};

// ── HELPERS ───────────────────────────────────────────────────────
const dubaiNow = () => new Date().toLocaleTimeString("en-AE", { timeZone:"Asia/Dubai", hour:"2-digit", minute:"2-digit" });
const dubaiDate= () => new Date().toLocaleString("en-AE",     { timeZone:"Asia/Dubai", day:"numeric", month:"short", hour:"2-digit", minute:"2-digit" });

function risk() {
  const floatLoss = Math.abs(Math.min(S.account.profit, 0));
  const dailyUsed = floatLoss;
  const dailyLeft = Math.max(0, ACC.dailyLim - dailyUsed);
  const ddLeft    = Math.max(0, ACC.maxDD - floatLoss);
  const p1Left    = Math.max(0, ACC.p1 - S.closedPnl);
  const trades    = Math.max(0, Math.ceil(p1Left / 280));
  return { floatLoss, dailyUsed, dailyLeft, ddLeft, p1Left, trades };
}

function maxLots(slPips = 20, pipVal = 10) {
  const { dailyLeft } = risk();
  const safe = Math.min(dailyLeft * 0.5, ACC.init * 0.015);
  return Math.max(0, Math.min(1.0, Math.floor(safe / (slPips * pipVal) * 10) / 10));
}

// ── TELEGRAM ─────────────────────────────────────────────────────
async function tg(text, chatId) {
  const id = chatId || S.chatId;
  if (!id) return { ok:false, err:"No chat ID" };
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method:"POST", headers:{ "Content-Type":"application/json" },
      body: JSON.stringify({ chat_id:id, text, parse_mode:"HTML" })
    });
    return await r.json();
  } catch(e) { console.error("[TG]", e.message); return { ok:false, err:e.message }; }
}

// ── BOT COMMAND RESPONSES ─────────────────────────────────────────
function buildStatus() {
  const { floatLoss, dailyUsed, dailyLeft, ddLeft, p1Left, trades } = risk();
  const alarm = floatLoss>=675?"🚨 CRITICAL":floatLoss>=525?"🔶 WARNING":floatLoss>=375?"⚠️ CAUTION":"✅ Safe";
  return `📊 <b>Status — ${dubaiNow()} Dubai</b>\n\n` +
    `💰 Balance: $${S.account.balance.toFixed(2)}\n` +
    `📈 Equity:  $${S.account.equity.toFixed(2)}\n` +
    `💹 Float:   ${S.account.profit>=0?"+":""}$${S.account.profit.toFixed(2)}\n\n` +
    `🛡 <b>Risk</b>\n` +
    `Daily used: $${dailyUsed.toFixed(0)} / $${ACC.dailyLim} (${(dailyUsed/ACC.dailyLim*100).toFixed(0)}%)\n` +
    `Headroom: <b>$${dailyLeft.toFixed(0)}</b> | DD buffer: $${ddLeft.toFixed(0)}\n` +
    `Status: ${alarm}\n\n` +
    `📋 <b>Phase 1</b>\n` +
    `$${S.closedPnl.toFixed(0)} / $${ACC.p1} (${(S.closedPnl/ACC.p1*100).toFixed(0)}%)\n` +
    `Need $${p1Left.toFixed(0)} more — ~${trades} EUR/USD trades\n\n` +
    `🔗 Open positions: ${S.positions.length} | Bridge: ${S.bridgeAlive?"🟢 live":"🔴 offline"}`;
}

function buildPositions() {
  if (!S.positions.length) return "📭 No open positions right now.";
  const total = S.positions.reduce((a,p)=>a+p.pnl, 0);
  return `📂 <b>Positions — ${dubaiNow()} Dubai</b>\n\n` +
    S.positions.map(p=>`${p.type==="BUY"?"🟢":"🔴"} <b>${p.symbol}</b> ${p.lots}L @ ${p.entry}\n   Now: ${p.current} | P&L: ${p.pnl>=0?"+":""}$${p.pnl.toFixed(2)}`).join("\n\n") +
    `\n\n💰 Total: ${total>=0?"+":""}$${total.toFixed(2)}`;
}

function buildRisk() {
  const { dailyUsed, dailyLeft } = risk();
  const safe = maxLots();
  const safeRisk = (safe * 20 * 10).toFixed(0);
  const safePot  = (safe * 30 * 10).toFixed(0);
  return `⚖️ <b>Risk Check — ${dubaiNow()} Dubai</b>\n\n` +
    `Daily limit: $${ACC.dailyLim}\n` +
    `Used today: $${dailyUsed.toFixed(0)}\n` +
    `Remaining: $${dailyLeft.toFixed(0)}\n\n` +
    `<b>Safe trade RIGHT NOW:</b>\n` +
    `Max lots: <b>${safe}</b>\n` +
    `Max risk: $${safeRisk} | Potential: +$${safePot}\n` +
    `(Based on 20pip SL, 30pip TP on EUR/USD)\n\n` +
    (safe > 0 ? `✅ You can trade now.` : `🚫 No more trades today — daily limit nearly full.`);
}

function buildPhase() {
  const { p1Left, trades } = risk();
  const done = S.closedPnl >= ACC.p1;
  return `🎯 <b>Phase Progress</b>\n\n` +
    `<b>PHASE 1</b> — 8% = $${ACC.p1}\n` +
    `$${S.closedPnl.toFixed(0)} done / $${ACC.p1} (${(S.closedPnl/ACC.p1*100).toFixed(0)}%)\n` +
    (done
      ? `✅ <b>DONE! Submit for Phase 2 now.</b>\n\n`
      : `Need: $${p1Left.toFixed(0)} more\nTrades left: ~${trades} @ $280 avg\n\n`) +
    `<b>PHASE 2</b> — 5% = $${ACC.p2} (new $15K account)\n\n` +
    `<b>Then:</b> KYC 24–48h → Real funded account → 80% split\n\n` +
    `⚡ <b>Fastest path:</b>\nEUR/USD London Breakout · 11AM Dubai\n1 lot · 30 pips target · $300/trade\nP1 in ~4 more trading days`;
}

function buildHelp() {
  return `🤖 <b>Trading Agent v2.0</b>\n\n` +
    `<b>Commands:</b>\n` +
    `/status    — balance, P&L, daily limit, phase\n` +
    `/positions — all open MT5 trades\n` +
    `/risk      — max lots you can take now\n` +
    `/phase     — phase 1 progress\n` +
    `/brief     — AI daily trading brief\n` +
    `/help      — this message\n\n` +
    `<b>Auto-alerts (no action needed):</b>\n` +
    `🔔 Signal when price near key level\n` +
    `📝 Guidance after every MT5 trade\n` +
    `🚨 Breach alarm at 50/70/90% daily limit\n` +
    `🎯 XRP milestone alerts ($1.30→$5)\n` +
    `📋 9AM Dubai daily AI brief\n` +
    `⏰ 11AM Dubai London session alert\n` +
    `📅 Sunday 8PM weekly summary\n\n` +
    `MT5 connected: ${S.bridgeAlive ? "🟢 Yes" : "🔴 No — run Python bridge on PC"}`;
}

// ── POST-TRADE GUIDANCE ───────────────────────────────────────────
function tradeOpenedMsg(p) {
  const { dailyLeft, ddLeft, p1Left, trades } = risk();
  const safe = maxLots();
  const dPct = (Math.abs(S.account.profit)/ACC.dailyLim*100).toFixed(0);
  const slOk = p.sl && p.sl > 0;
  const tpOk = p.tp && p.tp > 0;
  return `🔔 <b>Trade Opened on MT5</b>\n\n` +
    `${p.type==="BUY"?"🟢 BUY":"🔴 SELL"} <b>${p.symbol}</b>\n` +
    `Lots: ${p.lots} | Entry: ${p.entry}\n` +
    `SL: ${slOk ? p.sl : "⚠️ NOT SET — set one now!"}\n` +
    `TP: ${tpOk ? p.tp : "not set"}\n\n` +
    `📊 <b>Account After Trade</b>\n` +
    `Daily limit used: ${dPct}% ($${Math.abs(S.account.profit).toFixed(0)}/$${ACC.dailyLim})\n` +
    `Headroom left: <b>$${dailyLeft.toFixed(0)}</b>\n` +
    `DD buffer: $${ddLeft.toFixed(0)}\n\n` +
    `${safe > 0 ? `✅ You can still take: <b>${safe} more lot safely today</b>` : `🚫 No more trades today — limit nearly full`}\n\n` +
    `📈 Phase 1: $${S.closedPnl.toFixed(0)}/$${ACC.p1} — $${p1Left.toFixed(0)} more (~${trades} trades)\n` +
    `⏰ ${dubaiNow()} Dubai`;
}

function tradeClosedMsg(p, pnl) {
  const { dailyLeft, p1Left, trades } = risk();
  const won = pnl > 0;
  return `${won?"✅":"❌"} <b>Trade Closed</b>\n\n` +
    `<b>${p.symbol}</b> ${p.type} ${p.lots}L\n` +
    `Result: <b>${won?"+":""}$${pnl.toFixed(2)}</b>\n\n` +
    `📈 <b>Phase 1 Update</b>\n` +
    `${won ? `+$${pnl.toFixed(2)} added to closed P&L\n` : `Loss — not counted toward Phase 1\n`}` +
    `Total: $${S.closedPnl.toFixed(0)} / $${ACC.p1}\n` +
    `Remaining: $${p1Left.toFixed(0)} (~${trades} trades)\n\n` +
    `💰 Daily headroom: $${dailyLeft.toFixed(0)}\n` +
    `⏰ ${dubaiNow()} Dubai`;
}

// ── BREACH ALARM ──────────────────────────────────────────────────
let lastAlarm = "safe";
function checkAlarm() {
  const { floatLoss } = risk();
  const lvl = floatLoss>=675?"critical":floatLoss>=525?"warning":floatLoss>=375?"caution":"safe";
  if (lvl !== lastAlarm && lvl !== "safe") {
    const M = {
      caution:  `⚠️ <b>CAUTION — 50% Daily Limit</b>\n$${floatLoss.toFixed(2)} floating\n$${(ACC.dailyLim-floatLoss).toFixed(0)} headroom left. Monitor closely.`,
      warning:  `🔶 <b>WARNING — 70% Daily Limit</b>\n$${floatLoss.toFixed(2)} floating\nOnly $${(ACC.dailyLim-floatLoss).toFixed(0)} left! Consider reducing.`,
      critical: `🚨 <b>CRITICAL — 90% Daily Limit</b>\n$${floatLoss.toFixed(2)} floating (limit: $${ACC.dailyLim})\n\n<b>CLOSE 200 XRP IMMEDIATELY.\nAccount auto-closes if limit hit.</b>`,
    };
    tg(M[lvl]);
    S.alerts.unshift({ type:"breach", level:lvl, ts:new Date().toISOString() });
    console.log(`[ALARM] ${lvl.toUpperCase()} — $${floatLoss.toFixed(2)}`);
  }
  lastAlarm = lvl;
}

// ── SIGNAL LEVELS ────────────────────────────────────────────────
const SIGNALS = {
  EURUSD:[
    { t:"BUY", px:1.1520, lbl:"Strong Buy",    why:"Macro structural floor — 4H demand zone", sl:20, tp:40, conf:90 },
    { t:"BUY", px:1.1480, lbl:"Aggressive Buy", why:"Below April lows — extreme discount",     sl:20, tp:50, conf:85 },
    { t:"SELL",px:1.1650, lbl:"Take Profit",    why:"Broken support turned resistance",         sl:15, tp:30, conf:80 },
  ],
  GBPUSD:[
    { t:"BUY", px:1.3350, lbl:"Buy Zone",  why:"Daily support — correcting from 1.3568", sl:22, tp:44, conf:83 },
    { t:"BUY", px:1.3280, lbl:"Strong Buy",why:"Weekly demand zone",                     sl:22, tp:55, conf:88 },
    { t:"SELL",px:1.3480, lbl:"TP",        why:"Previous swing high",                    sl:15, tp:30, conf:78 },
  ],
  XAUUSD:[
    { t:"BUY", px:4150, lbl:"Dip Buy",  why:"Post-Iran spike consolidation",   sl:30, tp:80, conf:80 },
    { t:"BUY", px:4080, lbl:"Strong Buy",why:"Pre-spike base — heavy zone",    sl:30, tp:90, conf:88 },
    { t:"SELL",px:4280, lbl:"TP",        why:"Jan 2026 highs resistance",      sl:20, tp:50, conf:76 },
  ],
  XRPUSD:[
    { t:"BUY", px:1.10,  lbl:"Add XRP",   why:"0.618 Fib + RSI 41.6 (13yr low) — hold for alt season" },
    { t:"BUY", px:0.93,  lbl:"Add More",  why:"Gaussian channel floor — strong structural level" },
    { t:"SELL",px:2.19,  lbl:"P1 Exit",   why:"Close enough XRP to pass Phase 1 ($1,200). Spread over 3+ days." },
    { t:"SELL",px:3.84,  lbl:"ATH Exit",  why:"All-time high resistance — reduce 50% of XRP position." },
  ],
  XLMUSD:[
    { t:"BUY", px:0.155, lbl:"Add XLM",  why:"52-week floor — 4x historical bounce zone" },
    { t:"BUY", px:0.10,  lbl:"Add More", why:"Pre-Nov 2024 base — launched +350% rally" },
  ],
};

function buildSignalMsg(sym, lv, cur) {
  const isForex = ["EURUSD","GBPUSD","XAUUSD"].includes(sym);
  const symFmt  = sym.slice(0,3)+"/"+sym.slice(3);
  const safe    = lv.sl ? maxLots(lv.sl) : null;
  const isGold  = sym==="XAUUSD";
  const mult    = isGold ? 1 : 0.0001;
  const dec     = isGold ? 0 : 4;
  const riskUSD = safe&&lv.sl ? (safe*lv.sl*(isGold?1:10)).toFixed(0) : null;
  const potUSD  = safe&&lv.tp ? (safe*lv.tp*(isGold?1:10)).toFixed(0) : null;
  const slPrice = lv.sl ? (lv.px+(lv.t==="BUY"?-1:1)*lv.sl*mult).toFixed(dec) : null;
  const tpPrice = lv.tp ? (lv.px+(lv.t==="BUY"?1:-1)*lv.tp*mult).toFixed(dec) : null;
  return `${lv.t==="BUY"?"🟢":"🔴"} <b>SIGNAL — ${symFmt} ${lv.t}</b>\n\n` +
    `📍 Level: <b>${lv.px}</b> | Now: ${cur}\n` +
    `📊 ${lv.lbl}\n` +
    `💬 ${lv.why}\n` +
    `🎯 Confidence: ${lv.conf||85}%\n` +
    (lv.sl ? `\n⚙️ <b>Trade Plan</b>\n` +
      `Lots: ${safe} | SL: ${slPrice} | TP: ${tpPrice}\n` +
      `Risk: $${riskUSD} → Profit: +$${potUSD}\n` : ``) +
    (isForex
      ? `\n✅ <b>Take this on MT5</b> — agent will track it\nSend /risk first to confirm safe lot size.`
      : `\n📌 <b>XRP/XLM: HOLD</b> — do not close during challenge`) +
    `\n⏰ ${dubaiNow()} Dubai`;
}

const lastSigAlert = {};
function checkSignals() {
  S.positions.forEach(p => {
    const sym = p.symbol.replace(".","").toUpperCase().slice(0,6);
    (SIGNALS[sym]||[]).forEach(lv => {
      const dist = Math.abs(p.current - lv.px) / lv.px;
      if (dist < 0.003) {
        const key = `${sym}_${lv.px}`;
        if (!lastSigAlert[key] || Date.now()-lastSigAlert[key] > 3600000) {
          lastSigAlert[key] = Date.now();
          const dec = sym==="XAUUSD"?2:5;
          tg(buildSignalMsg(sym, lv, p.current.toFixed(dec)));
          console.log(`[SIGNAL] ${sym} ${lv.t} @ ${lv.px}`);
        }
      }
    });
  });
}

// ── XRP MILESTONES ────────────────────────────────────────────────
const XRP_MS = [1.30,1.50,1.75,2.00,2.19,2.50,3.00,3.84,5.00,7.00,10.00];
const msFired = new Set();
function checkMilestones() {
  S.positions.forEach(p => {
    if (!p.symbol.toUpperCase().includes("XRP")) return;
    XRP_MS.forEach(m => {
      if (p.current >= m && !msFired.has(`XRP_${m}`)) {
        msFired.add(`XRP_${m}`);
        const xrpGain = (700*(m-1.1062)).toFixed(0);
        const xlmEst  = Math.min(m*0.17, 0.90);
        const xlmGain = (500*(xlmEst-0.18468)).toFixed(0);
        const totalG  = (+xrpGain + +xlmGain).toFixed(0);
        const p1hit   = m >= 2.19;
        tg(`🎯 <b>XRP MILESTONE — $${m}!</b>\n\n` +
          `700 XRP P&L: +$${xrpGain}\n` +
          `500 XLM est: +$${xlmGain}\n` +
          `Total est: <b>+$${totalG}</b>\n\n` +
          (p1hit
            ? `✅ <b>YOU CAN PASS PHASE 1 NOW!</b>\nClose XRP in tranches — max 30% per day (consistency rule).\nClose across 3+ separate days.\nSend /phase for details.\n\n`
            : `📌 HOLD — Phase 1 needs $${Math.max(0,ACC.p1-S.closedPnl).toFixed(0)} more. Target $2.19+.\n\n`) +
          `⏰ ${dubaiDate()}`);
        console.log(`[MILESTONE] XRP @ $${m}`);
      }
    });
  });
}

// ── POSITION CHANGE DETECTOR ──────────────────────────────────────
function detectChanges(newPos) {
  const prevMap = new Map(S.prevPositions.map(p=>[p.ticket, p]));
  const newMap  = new Map(newPos.map(p=>[p.ticket, p]));
  newPos.forEach(p => {
    if (!prevMap.has(p.ticket)) {
      console.log(`[OPENED] ${p.symbol} ${p.type} @ ${p.entry}`);
      tg(tradeOpenedMsg(p));
      S.tradesToday++;
    }
  });
  S.prevPositions.forEach(p => {
    if (!newMap.has(p.ticket)) {
      const hist = S.history.find(h=>h.ticket===p.ticket);
      const pnl  = hist?.pnl ?? p.pnl ?? 0;
      if (pnl > 0) S.closedPnl = parseFloat((S.closedPnl + pnl).toFixed(2));
      console.log(`[CLOSED] ${p.symbol} P&L: $${pnl}`);
      tg(tradeClosedMsg(p, pnl));
    }
  });
  S.prevPositions = [...newPos];
}

// ── TELEGRAM COMMAND POLLING ──────────────────────────────────────
let lastUpdateId = 0;
async function pollCommands() {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getUpdates?offset=${lastUpdateId+1}&timeout=25`);
    const d = await r.json();
    if (!d.ok || !d.result?.length) return;
    for (const u of d.result) {
      lastUpdateId = u.update_id;
      const msg  = u.message;
      if (!msg?.text) continue;
      const from = String(msg.chat.id);
      const cmd  = msg.text.trim().toLowerCase().split("@")[0];
      if (!S.chatId) { S.chatId = from; console.log(`[TG] Chat ID set: ${from}`); }
      console.log(`[CMD] "${cmd}" from ${from}`);
      if      (["/status",   "status"]  .includes(cmd)) await tg(buildStatus(),    from);
      else if (["/positions","positions"].includes(cmd)) await tg(buildPositions(), from);
      else if (["/risk",     "risk"]    .includes(cmd)) await tg(buildRisk(),      from);
      else if (["/phase",    "phase"]   .includes(cmd)) await tg(buildPhase(),     from);
      else if (["/brief",    "brief"]   .includes(cmd)) { await tg("⏳ Generating brief...", from); await generateBrief(); }
      else if (["/start","/help","help"].includes(cmd)) await tg(buildHelp(),      from);
      else await tg(`Unknown command. Send /help to see all commands.`, from);
    }
  } catch { /* silent retry */ }
}

// ── AI BRIEF ─────────────────────────────────────────────────────
async function generateBrief() {
  if (!ANTHROPIC_KEY) return tg("⚠️ Set ANTHROPIC_API_KEY on Railway to enable AI briefs.");
  const { p1Left, trades, dailyLeft } = risk();
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method:"POST",
      headers:{ "Content-Type":"application/json", "x-api-key":ANTHROPIC_KEY, "anthropic-version":"2023-06-01" },
      body: JSON.stringify({ model:"claude-sonnet-4-20250514", max_tokens:800, messages:[{ role:"user", content:
        `You are Jaspreet's trading assistant. FundedNext $15K Phase 1. Dubai-based trader.\n` +
        `GOAL: Pass Phase 1 ($1,200 closed) fast via EUR/USD London Breakout. Hold XRP+XLM for funded account alt season.\n` +
        `ACCOUNT: Balance $${S.account.balance} | Equity $${S.account.equity} | Float $${S.account.profit} | Daily headroom $${dailyLeft.toFixed(0)}\n` +
        `PHASE 1: $${S.closedPnl}/$1,200 — $${p1Left.toFixed(0)} left (~${trades} trades @ $280 avg)\n` +
        `POSITIONS (${S.positions.length}): ${S.positions.length ? S.positions.map(p=>`${p.symbol} ${p.type} ${p.lots}L P&L $${p.pnl}`).join(", ") : "none"}\n\n` +
        `Write DAILY BRIEF under 280 words:\n1. 📊 POSITIONS — risk?\n2. 🎯 TODAY'S TRADE — entry/SL/TP/lots/Dubai time\n3. ⚡ GOLD\n4. 📈 PHASE 1 progress\n5. ⚠️ KEY RISK\n6. 🌙 OVERNIGHT\nBe direct and specific.`
      }] })
    });
    const d    = await r.json();
    const text = d.content?.map(b=>b.text||"").join("") || "Error generating.";
    tg(`📋 <b>Daily Brief — ${dubaiNow()} Dubai</b>\n\n${text.slice(0,3500)}`);
    return text;
  } catch(e) { tg("❌ Brief error: "+e.message); return e.message; }
}

// ── MIDDLEWARE ────────────────────────────────────────────────────
app.use(cors());
app.use(express.json());

// ── ROUTES ───────────────────────────────────────────────────────
app.get("/health", (req, res) => {
  const { dailyLeft, p1Left, trades } = risk();
  const since = S.lastSync ? Math.round((Date.now()-new Date(S.lastSync).getTime())/1000)+"s ago" : "never";
  res.json({
    ok:true, version:"2.0", uptime:Math.round(process.uptime())+"s",
    mt5: S.bridgeAlive ? `Live — synced ${since}` : "Waiting for Python bridge on desktop",
    positions: S.positions.length, balance: S.account.balance, float: S.account.profit,
    telegram: S.chatId ? `Connected (${S.chatId}) — send /help to bot` : "Not connected — send /start to bot",
    phase1: `$${S.closedPnl}/$${ACC.p1} — $${p1Left.toFixed(0)} left (~${trades} trades)`,
    dailyHeadroom: `$${dailyLeft.toFixed(0)} remaining`,
    time: dubaiDate(),
  });
});

app.post("/mt5/sync", (req, res) => {
  if (req.body.secret !== BRIDGE_SECRET) return res.status(401).json({ ok:false, err:"Bad secret" });
  const { positions=[], account={}, history=[] } = req.body;
  detectChanges(positions);
  S.positions   = positions;
  S.account     = { ...S.account, ...account };
  S.history     = history;
  S.lastSync    = new Date().toISOString();
  S.bridgeAlive = true;
  checkAlarm();
  checkSignals();
  checkMilestones();
  res.json({ ok:true, received:positions.length, closedPnl:S.closedPnl });
});

app.get("/mt5/state", (req, res) => {
  const r = risk();
  res.json({ ok:true, lastSync:S.lastSync, bridge:S.bridgeAlive,
    account:S.account, positions:S.positions, history:S.history,
    closedPnl:S.closedPnl, alerts:S.alerts.slice(0,30),
    risk:{ ...r, maxSafeLots:maxLots() } });
});

app.post("/tg/send", async (req, res) => res.json(await tg(req.body.text, req.body.chatId)));

app.get("/tg/updates", async (req, res) => {
  try { const r=await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getUpdates`); res.json(await r.json()); }
  catch(e) { res.status(500).json({ok:false,err:e.message}); }
});

app.post("/tg/chatid", (req, res) => {
  if (!req.body.chatId) return res.status(400).json({ok:false});
  S.chatId = String(req.body.chatId);
  console.log(`[TG] Chat ID set: ${S.chatId}`);
  tg(buildHelp());
  res.json({ok:true, chatId:S.chatId});
});

app.post("/ai/brief",  async (req, res) => { const t=await generateBrief(); res.json({ok:true, brief:t}); });
app.post("/pnl/update",(req, res) => {
  S.closedPnl = Math.max(0, parseFloat(req.body.closedPnl)||0);
  res.json({ok:true, closedPnl:S.closedPnl});
});

// ── CRON JOBS (all times UTC = Dubai - 4h) ───────────────────────
// 9 AM Dubai = 05:00 UTC — daily AI brief
cron.schedule("0 5 * * 1-5", () => { console.log("[CRON] 9AM brief"); generateBrief(); });
// 11 AM Dubai = 07:00 UTC — London session alert
cron.schedule("0 7 * * 1-5", () => {
  const { p1Left, trades } = risk();
  const safe = maxLots();
  tg(`⏰ <b>London Session — 11:00 AM Dubai</b>\n\n` +
    `🎯 EUR/USD breakout window OPEN NOW.\n` +
    `Safe lots today: <b>${safe}</b>\n` +
    `Target: 30 pips | SL: 20 pips → +$${(safe*30*10).toFixed(0)} potential\n\n` +
    `📈 Phase 1: $${S.closedPnl}/$${ACC.p1} — ~${trades} trades left\n\n` +
    `Send /risk to confirm before trading.`);
});
// 3:30 PM Dubai = 11:30 UTC — NY session
cron.schedule("30 11 * * 1-5", () => {
  tg(`🗽 <b>NY Session — 3:30 PM Dubai</b>\n\nUS data window. Check economic calendar before trading.`);
});
// Sunday 8 PM Dubai = 16:00 UTC — weekly summary
cron.schedule("0 16 * * 0", () => {
  const { p1Left, trades } = risk();
  tg(`📅 <b>Weekly Summary — ${dubaiDate()}</b>\n\n` +
    `Phase 1: $${S.closedPnl}/$${ACC.p1}\n` +
    `Need $${p1Left.toFixed(0)} (~${trades} trades)\n` +
    `Trades this week: ${S.tradesToday}\n\n` +
    `Plan for next week:\n• EUR/USD London Breakout 11AM daily\n• 1 lot, 30pip target, 20pip SL\n• XRP+XLM: HOLD 💪\n\n` +
    `New week starts Monday.`);
  S.tradesToday = 0;
});

// Poll Telegram commands every 2 seconds
setInterval(pollCommands, 2000);

// ── START ─────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n╔══════════════════════════════════════════════╗`);
  console.log(`║  Jaspreet Trading Bridge v2.0                ║`);
  console.log(`║  Port: ${String(PORT).padEnd(38)}║`);
  console.log(`╚══════════════════════════════════════════════╝`);
  console.log(`\n  TG Bot:  ${TG_TOKEN.slice(0,12)}… ${TG_TOKEN ? "✓" : "✗ missing"}`);
  console.log(`  TG Chat: ${S.chatId || "send /start to bot to auto-detect"}`);
  console.log(`  AI Key:  ${ANTHROPIC_KEY ? "✓ configured" : "✗ missing — briefs disabled"}`);
  console.log(`\n  ✅ Send /start or /help to your Telegram bot to begin.\n`);
});
