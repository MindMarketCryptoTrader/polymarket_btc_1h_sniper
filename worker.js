/**
 * Polymarket BTC 1H Quantitative Shadow Trader & Real CLOB Auditor
 * 24/7 Engine conectado al Orderbook L2 Real de Polymarket y Supabase
 *
 * SERIE OFICIAL: btc-up-or-down-hourly
 * OUTCOMES: Up (SÍ sube) / Down (SÍ baja / NO)
 */

const { createClient } = require('@supabase/supabase-js');
const https = require('https');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('[FATAL] SUPABASE_URL o SUPABASE_KEY no definidos.');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { resolve(null); }
      });
    }).on('error', reject);
  });
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

let currentSessionSlug = null;
let sessionOpeningBias = null; // { direction: 'UP' | 'DOWN', p0: number, minute: number }
let activeTrade = null;

async function syncAccount() {
  const { data, error } = await supabase.from('poly_shadow_account').select('*').limit(1).single();
  if (error) {
    log('Error cargando cuenta: ' + error.message);
    return null;
  }
  return data;
}

// Busca el mercado horario activo directamente en la serie oficial de Polymarket
async function getActiveHourlyMarket() {
  const url = 'https://gamma-api.polymarket.com/events?series_slug=btc-up-or-down-hourly&closed=false&limit=3';
  const events = await fetchJson(url);
  if (!events || !events.length) return null;

  // Filtrar el evento activo cuya fecha de fin sea futura
  const now = Date.now();
  const ev = events.find(e => new Date(e.endDate).getTime() > now) || events[0];
  const market = ev.markets && ev.markets[0];
  if (!market) return null;

  let tokens = [];
  try {
    tokens = typeof market.clobTokenIds === 'string' ? JSON.parse(market.clobTokenIds) : market.clobTokenIds;
  } catch (e) {}

  const startTime = ev.startTime ? new Date(ev.startTime).getTime() : (new Date(ev.endDate).getTime() - 3600000);
  const endTime = new Date(ev.endDate).getTime();

  return {
    slug: ev.slug,
    title: ev.title,
    conditionId: market.conditionId,
    tokens, // [0] = UP (SÍ), [1] = DOWN (NO)
    startTime,
    endTime,
    priceToBeat: ev.eventMetadata ? ev.eventMetadata.priceToBeat : null
  };
}

// Consulta libro L2 CLOB de Polymarket en tiempo real
async function getOrderbook(tokenId) {
  if (!tokenId) return null;
  const url = `https://clob.polymarket.com/book?token_id=${tokenId}`;
  const book = await fetchJson(url);
  if (!book) return null;

  const bestBid = book.bids && book.bids.length ? parseFloat(book.bids[book.bids.length - 1].price) : null;
  const bestAsk = book.asks && book.asks.length ? parseFloat(book.asks[0].price) : null;
  return { bestBid, bestAsk, rawBook: book };
}

async function runTick() {
  try {
    const account = await syncAccount();
    if (!account) return;

    if (account.is_paused) {
      log('Bot en PAUSA por regla de Drawdown ($50 alcanzado).');
      return;
    }

    const market = await getActiveHourlyMarket();
    if (!market || !market.tokens || market.tokens.length < 2) {
      log('Esperando mercado activo en serie btc-up-or-down-hourly...');
      return;
    }

    const now = Date.now();
    const elapsedMinutes = (now - market.startTime) / 60000;
    const remainingMinutes = (market.endTime - now) / 60000;

    // Nueva sesión horaria detectada
    if (currentSessionSlug !== market.slug) {
      currentSessionSlug = market.slug;
      sessionOpeningBias = null;
      log(`🔄 NUEVA SESIÓN HORARIA EN POLYMARKET: ${market.slug} (Precio a superar: $${market.priceToBeat || 'N/A'})`);
    }

    const upToken = market.tokens[0];   // UP
    const downToken = market.tokens[1]; // DOWN

    const [upBook, downBook] = await Promise.all([
      getOrderbook(upToken),
      getOrderbook(downToken)
    ]);

    const upBid = upBook?.bestBid;
    const upAsk = upBook?.bestAsk;
    const downBid = downBook?.bestBid;
    const downAsk = downBook?.bestAsk;

    // 1. GESTIÓN DE TRADE ACTIVO (TP $0.55 / SL $0.45 en el libro real)
    if (activeTrade) {
      const currentBook = activeTrade.direction === 'YES' ? upBook : downBook;
      const currentBid = currentBook?.bestBid;

      if (currentBid) {
        log(`[Trade en Curso] ${activeTrade.direction} | Entrada: $${activeTrade.entry_price} | Bid Polymarket: $${currentBid} | TP: $${activeTrade.tp_target} | SL: $${activeTrade.sl_target}`);

        // Take Profit (+10% neto)
        if (currentBid >= activeTrade.tp_target) {
          log(`🎯 TAKE PROFIT ALCANZADO (+10% NETO): ${activeTrade.direction} vendido en libro real a $${currentBid}`);
          await closeTrade(activeTrade, 'WIN', currentBid, 9.98);
          activeTrade = null;
        } 
        // Stop Loss (-10% neto)
        else if (currentBid <= activeTrade.sl_target) {
          log(`🛑 STOP LOSS TOCADO (-10% NETO): ${activeTrade.direction} cortado en libro real a $${currentBid}`);
          await closeTrade(activeTrade, 'LOSS', currentBid, -10.02);
          activeTrade = null;
        }
      }
      return;
    }

    // 2. FASE 1: CAPTURA DE SESGO INICIAL P0 (Minutos 0 a 2.5)
    // El sesgo se extrae ÚNICAMENTE del libro de Polymarket (Up Bid o Down Bid >= 0.58)
    if (!sessionOpeningBias && elapsedMinutes >= 0 && elapsedMinutes <= 2.5) {
      if (upBid && upBid >= 0.58) {
        sessionOpeningBias = { direction: 'YES', p0: upBid, minute: elapsedMinutes };
        log(`💎 SESGO INICIAL POLYMARKET: ALCISTA (UP P0 = $${upBid}) en min ${elapsedMinutes.toFixed(1)}`);
      } else if (downBid && downBid >= 0.58) {
        sessionOpeningBias = { direction: 'NO', p0: downBid, minute: elapsedMinutes };
        log(`💎 SESGO INICIAL POLYMARKET: BAJISTA (DOWN P0 = $${downBid}) en min ${elapsedMinutes.toFixed(1)}`);
      }
    }

    log(`[Polymarket Tick] ${market.slug} | Min: ${elapsedMinutes.toFixed(1)}/60 | Strike: $${market.priceToBeat || '--'} | Sesgo: ${sessionOpeningBias ? sessionOpeningBias.direction + ' (P0: ' + sessionOpeningBias.p0 + ')' : 'PENDIENTE'} | UP (SÍ): ${upBid}/${upAsk} | DOWN (NO): ${downBid}/${downAsk}`);

    // 3. FASE 2: DISPARADOR DE ENTRADA (Minutos 1 a 12)
    // Se ejecuta al precio ASK REAL del libro de Polymarket cuando ocurre el Dip de -$0.10
    if (sessionOpeningBias && elapsedMinutes >= 1.0 && elapsedMinutes <= 12.0) {
      const dipTarget = sessionOpeningBias.p0 - 0.10;

      // Si el sesgo fue UP (SÍ): esperamos a que el Ask de UP caiga al dip
      if (sessionOpeningBias.direction === 'YES' && upAsk) {
        if (upAsk <= Math.min(dipTarget, 0.49) && upAsk >= 0.41) {
          log(`⚡ DISPARADOR DE COMPRA SÍ EN POLYMARKET: P0 fue $${sessionOpeningBias.p0}, Ask real tocó $${upAsk} (TP: $0.55, SL: $0.45)`);
          activeTrade = await openTrade(market.slug, 'YES', upAsk, 0.55, 0.45);
        }
      }
      // Si el sesgo fue DOWN (NO): esperamos a que el Ask de DOWN caiga al dip
      else if (sessionOpeningBias.direction === 'NO' && downAsk) {
        if (downAsk <= Math.min(dipTarget, 0.49) && downAsk >= 0.41) {
          log(`⚡ DISPARADOR DE COMPRA NO EN POLYMARKET: P0 fue $${sessionOpeningBias.p0}, Ask real tocó $${downAsk} (TP: $0.55, SL: $0.45)`);
          activeTrade = await openTrade(market.slug, 'NO', downAsk, 0.55, 0.45);
        }
      }
    }

  } catch (err) {
    log('Error en loop: ' + err.message);
  }
}

async function openTrade(slug, direction, entryPrice, tp, sl) {
  const { data, error } = await supabase.from('poly_shadow_trades').insert({
    session_slug: slug,
    direction: direction,
    entry_price: entryPrice,
    tp_target: tp,
    sl_target: sl,
    capital_invested: 100.00,
    result: 'OPEN'
  }).select().single();

  if (error) {
    log('Error insertando trade: ' + error.message);
    return null;
  }
  return data;
}

async function closeTrade(trade, result, exitPrice, netPnl) {
  await supabase.from('poly_shadow_trades').update({
    exit_price: exitPrice,
    result: result,
    net_pnl: netPnl,
    exit_time: new Date().toISOString()
  }).eq('id', trade.id);

  const { data: acc } = await supabase.from('poly_shadow_account').select('*').limit(1).single();
  if (acc) {
    const newBal = parseFloat(acc.balance) + netPnl;
    const isPaused = newBal <= 50.00;
    const newWins = result === 'WIN' ? acc.wins + 1 : acc.wins;
    const newLosses = result === 'LOSS' ? acc.losses + 1 : acc.losses;
    const peak = Math.max(parseFloat(acc.peak_balance), newBal);

    await supabase.from('poly_shadow_account').update({
      balance: newBal,
      peak_balance: peak,
      total_trades: acc.total_trades + 1,
      wins: newWins,
      losses: newLosses,
      is_paused: isPaused,
      updated_at: new Date().toISOString()
    }).eq('id', acc.id);
  }
}

log('Iniciando Polymarket BTC 1H Shadow Trader conectado a CLOB L2...');
setInterval(runTick, 5000);
runTick();
