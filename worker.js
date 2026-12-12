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
let sessionOpeningBias = null; // { direction: 'YES' | 'NO', p0: number, minute: number }
let activeTrade = null;

const CAPITAL_PER_TRADE = 100.00;
const GAS_FEE_ROUNDTRIP = 0.02; // $0.02 estimado gas Polygon (0.01 in + 0.01 out)
const SLIPPAGE_PER_SIDE = 0.01; // 1¢ spread/slippage buffer en entrada y salida
const TAKER_FEE_RATE = 0.01;    // 1% tasa crypto fees v2 de Polymarket

/**
 * CÁLCULO DINÁMICO DE TP Y SL CON FRICCIÓN INTRÍNSECA:
 * Para garantizar exactamente +10% neto (+$10) y -10% neto (-$10) sobre el capital:
 * 
 * Al comprar: Precio efectivo de compra = askPrice + SLIPPAGE_PER_SIDE (ej. 0.48 + 0.01 = 0.49)
 * Contratos = Capital / Precio efectivo
 * 
 * Al vender para Take Profit (+10% NETO):
 * Net PnL = Contratos * (exitBid - SLIPPAGE_PER_SIDE) * (1 - TAKER_FEE_RATE) - Capital - GAS_FEE = +0.10 * Capital
 * Despejando exitBid:
 * exitBid = [ (1.10 * Capital + GAS_FEE) / (Contratos * (1 - TAKER_FEE_RATE)) ] + SLIPPAGE_PER_SIDE
 * 
 * Al vender para Stop Loss (-10% NETO):
 * Net PnL = Contratos * (exitBid - SLIPPAGE_PER_SIDE) * (1 - TAKER_FEE_RATE) - Capital - GAS_FEE = -0.10 * Capital
 * Despejando exitBid:
 * exitBid = [ (0.90 * Capital + GAS_FEE) / (Contratos * (1 - TAKER_FEE_RATE)) ] + SLIPPAGE_PER_SIDE
 */
function calculateDynamicTargets(entryAskPrice, capital = CAPITAL_PER_TRADE) {
  const effectiveEntryPrice = entryAskPrice + SLIPPAGE_PER_SIDE;
  const shares = capital / effectiveEntryPrice;

  const targetGrossTpRevenue = (capital * 1.10 + GAS_FEE_ROUNDTRIP) / (1 - TAKER_FEE_RATE);
  const tpBidPrice = (targetGrossTpRevenue / shares) + SLIPPAGE_PER_SIDE;

  const targetGrossSlRevenue = (capital * 0.90 + GAS_FEE_ROUNDTRIP) / (1 - TAKER_FEE_RATE);
  const slBidPrice = (targetGrossSlRevenue / shares) + SLIPPAGE_PER_SIDE;

  // Redondear a 3 decimales (ticks de Polymarket son 0.001 o 0.01)
  return {
    tpTarget: parseFloat(tpBidPrice.toFixed(3)),
    slTarget: parseFloat(slBidPrice.toFixed(3)),
    effectiveEntry: parseFloat(effectiveEntryPrice.toFixed(3)),
    shares: parseFloat(shares.toFixed(2))
  };
}

async function syncAccount() {
  const { data, error } = await supabase.from('poly_shadow_account').select('*').limit(1).single();
  if (error) {
    log('Error cargando cuenta: ' + error.message);
    return null;
  }
  return data;
}

async function getActiveHourlyMarket() {
  const url = 'https://gamma-api.polymarket.com/events?series_slug=btc-up-or-down-hourly&closed=false&limit=3';
  const events = await fetchJson(url);
  if (!events || !events.length) return null;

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

async function getOrderbook(tokenId) {
  if (!tokenId) return null;
  const url = `https://clob.polymarket.com/book?token_id=${tokenId}`;
  const book = await fetchJson(url);
  if (!book) return null;

  const bestBid = book.bids && book.bids.length ? parseFloat(book.bids[book.bids.length - 1].price) : null;
  const bestAsk = book.asks && book.asks.length ? parseFloat(book.asks[0].price) : null;
  return { bestBid, bestAsk };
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

    // 1. GESTIÓN DE TRADE ACTIVO (Monitoreo continuo contra TP y SL netos)
    if (activeTrade) {
      const currentBook = activeTrade.direction === 'YES' ? upBook : downBook;
      const currentBid = currentBook?.bestBid;

      if (currentBid) {
        log(`[Posición Abierta] ${activeTrade.direction} | Entrada Ask: $${activeTrade.entry_price} | Bid Polymarket: $${currentBid} | TP Neto: $${activeTrade.tp_target} | SL Neto: $${activeTrade.sl_target}`);

        // Take Profit (+10% neto intrínseco alcanzado)
        if (currentBid >= activeTrade.tp_target) {
          log(`🎯 TAKE PROFIT ALCANZADO (+10.0% NETO INTRÍNSECO): ${activeTrade.direction} vendido a $${currentBid}`);
          await closeTrade(activeTrade, 'WIN', currentBid, 10.00);
          activeTrade = null;
        } 
        // Stop Loss (-10% neto intrínseco tocado)
        else if (currentBid <= activeTrade.sl_target) {
          log(`🛑 STOP LOSS TOCADO (-10.0% NETO INTRÍNSECO): ${activeTrade.direction} cortado a $${currentBid}`);
          await closeTrade(activeTrade, 'LOSS', currentBid, -10.00);
          activeTrade = null;
        }
      }
      return;
    }

    // 2. FASE 1: CAPTURA DE SESGO INICIAL P0 (Minutos 0 a 2.5)
    // El sesgo proviene 100% del CLOB de Polymarket (Up Bid o Down Bid >= 0.58)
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

    // 3. FASE 2: DISPARADOR DE ENTRADA CON CÁLCULO INTRÍNSECO (Minutos 1 a 12)
    if (sessionOpeningBias && elapsedMinutes >= 1.0 && elapsedMinutes <= 12.0) {
      const dipTarget = sessionOpeningBias.p0 - 0.10;

      // Señal SÍ (UP)
      if (sessionOpeningBias.direction === 'YES' && upAsk) {
        if (upAsk <= Math.min(dipTarget, 0.49) && upAsk >= 0.41) {
          const targets = calculateDynamicTargets(upAsk, CAPITAL_PER_TRADE);
          log(`⚡ DISPARADOR DE COMPRA SÍ: Ask $${upAsk} | Targets Netos (+10%/-10%): TP=$${targets.tpTarget}, SL=$${targets.slTarget}`);
          activeTrade = await openTrade(market.slug, 'YES', upAsk, targets.tpTarget, targets.slTarget);
        }
      }
      // Señal NO (DOWN)
      else if (sessionOpeningBias.direction === 'NO' && downAsk) {
        if (downAsk <= Math.min(dipTarget, 0.49) && downAsk >= 0.41) {
          const targets = calculateDynamicTargets(downAsk, CAPITAL_PER_TRADE);
          log(`⚡ DISPARADOR DE COMPRA NO: Ask $${downAsk} | Targets Netos (+10%/-10%): TP=$${targets.tpTarget}, SL=$${targets.slTarget}`);
          activeTrade = await openTrade(market.slug, 'NO', downAsk, targets.tpTarget, targets.slTarget);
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
    capital_invested: CAPITAL_PER_TRADE,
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

log('Iniciando Polymarket BTC 1H Quantitative Sniper (Cálculo 10% Neto Intrínseco Activo)...');
setInterval(runTick, 5000);
runTick();
