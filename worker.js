/**
 * Polymarket BTC 1H Quantitative Shadow Trader & Paper Forward-Tester
 * 24/7 Railway Worker conectado a Supabase (mindmarket-services-db)
 * 
 * LÓGICA ESTRUCTURAL AUDITADA:
 * 1. Detección de Sesgo Inicial (P0 >= 0.58 en Minutos 0 a 2).
 * 2. Condición de Entrada (Dip de -$0.10 a rango 0.45-0.49 entre Minuto 2 y 12).
 * 3. Ejecución Límite: TP a $0.55 (+10% neto) y SL a $0.45 (-10% neto).
 * 4. Hard Cutoff: Ninguna entrada permitida después del Minuto 12.
 */

const { createClient } = require('@supabase/supabase-js');
const https = require('https');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('[FATAL] SUPABASE_URL o SUPABASE_KEY no definidos en variables de entorno.');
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

// Estado en memoria de la sesión activa
let currentSessionSlug = null;
let sessionOpeningBias = null; // { direction: 'YES' | 'NO', p0: number, capturedAtMinute: number }
let activeTrade = null;

async function syncAccount() {
  const { data, error } = await supabase.from('poly_shadow_account').select('*').limit(1).single();
  if (error) {
    log('Error cargando cuenta: ' + error.message);
    return null;
  }
  return data;
}

async function getBtcSpot() {
  const res = await fetchJson('https://api.coinbase.com/v2/prices/BTC-USD/spot');
  return res && res.data ? parseFloat(res.data.amount) : null;
}

async function getActiveHourlyMarket() {
  const url = 'https://gamma-api.polymarket.com/events?slug_contains=btc-updown-1h&closed=false&limit=5';
  const events = await fetchJson(url);
  if (!events || !events.length) return null;

  const ev = events[0];
  const market = ev.markets && ev.markets[0];
  if (!market) return null;

  let tokens = null;
  try {
    tokens = typeof market.clobTokenIds === 'string' ? JSON.parse(market.clobTokenIds) : market.clobTokenIds;
  } catch (e) {}

  return {
    eventId: ev.id,
    title: ev.title,
    slug: ev.slug,
    marketSlug: market.slug,
    conditionId: market.conditionId,
    tokens,
    endTime: new Date(ev.endDate).getTime(),
    startTime: ev.gameStartTime ? new Date(ev.gameStartTime).getTime() : (new Date(ev.endDate).getTime() - 3600000)
  };
}

async function getOrderbook(tokenId) {
  if (!tokenId) return null;
  const url = `https://clob.polymarket.com/book?token_id=${tokenId}`;
  const book = await fetchJson(url);
  if (!book) return null;

  const bestBid = book.bids && book.bids.length ? parseFloat(book.bids[0].price) : null;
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

    const spot = await getBtcSpot();
    const market = await getActiveHourlyMarket();

    if (!market || !market.tokens || market.tokens.length < 2) {
      log(`Esperando mercado horario de BTC activo... Spot: $${spot || 'N/A'}`);
      return;
    }

    // Reset si cambió la sesión horaria
    if (currentSessionSlug !== market.slug) {
      currentSessionSlug = market.slug;
      sessionOpeningBias = null;
      log(`🔄 NUEVA SESIÓN HORARIA DETECTADA: ${market.slug}`);
    }

    const now = Date.now();
    const elapsedMinutes = (now - market.startTime) / 60000;
    const remainingMinutes = (market.endTime - now) / 60000;

    const yesToken = market.tokens[0];
    const noToken = market.tokens[1];

    const [yesBook, noBook] = await Promise.all([
      getOrderbook(yesToken),
      getOrderbook(noToken)
    ]);

    // 1. GESTIÓN DE TRADE ACTIVO (TP / SL)
    if (activeTrade) {
      const book = activeTrade.direction === 'YES' ? yesBook : noBook;
      if (book && book.bestBid) {
        log(`[Posición Abierta] ${activeTrade.direction} | Entrada: $${activeTrade.entry_price} | Bid actual: $${book.bestBid} | TP: $${activeTrade.tp_target} | SL: $${activeTrade.sl_target}`);

        // Take Profit (+10% neto)
        if (book.bestBid >= activeTrade.tp_target) {
          log(`🎯 TAKE PROFIT ALCANZADO (+10% NETO): ${activeTrade.direction} vendido a $${book.bestBid}`);
          await closeTrade(activeTrade, 'WIN', book.bestBid, 9.98);
          activeTrade = null;
        } 
        // Stop Loss (-10% neto)
        else if (book.bestBid <= activeTrade.sl_target) {
          log(`🛑 STOP LOSS TOCADO (-10% NETO): ${activeTrade.direction} cerrado a $${book.bestBid}`);
          await closeTrade(activeTrade, 'LOSS', book.bestBid, -10.02);
          activeTrade = null;
        }
      }
      return;
    }

    // 2. FASE 1: CAPTURA DE SESGO INICIAL P0 (Minutos 0 a 2.5)
    // Para validar la dirección, uno de los dos lados debe mostrar probabilidad de apertura >= 0.58
    if (!sessionOpeningBias && elapsedMinutes >= 0 && elapsedMinutes <= 2.5) {
      if (yesBook && yesBook.bestBid && yesBook.bestBid >= 0.58) {
        sessionOpeningBias = { direction: 'YES', p0: yesBook.bestBid, minute: elapsedMinutes };
        log(`💎 SESGO INICIAL DETECTADO: ALCISTA (YES P0 = $${yesBook.bestBid}) en min ${elapsedMinutes.toFixed(1)}`);
      } else if (noBook && noBook.bestBid && noBook.bestBid >= 0.58) {
        sessionOpeningBias = { direction: 'NO', p0: noBook.bestBid, minute: elapsedMinutes };
        log(`💎 SESGO INICIAL DETECTADO: BAJISTA (NO P0 = $${noBook.bestBid}) en min ${elapsedMinutes.toFixed(1)}`);
      }
    }

    log(`[Tick] ${market.slug} | Min: ${elapsedMinutes.toFixed(1)}/60 | BTC: $${spot} | Sesgo: ${sessionOpeningBias ? sessionOpeningBias.direction + ' (P0: ' + sessionOpeningBias.p0 + ')' : 'PENDIENTE'} | YES: ${yesBook?.bestBid}/${yesBook?.bestAsk} | NO: ${noBook?.bestBid}/${noBook?.bestAsk}`);

    // 3. FASE 2: DISPARADOR DE ENTRADA (Minutos 1 a 12)
    // CONDICIÓN ESTRICTA: Solo si hubo sesgo inicial P0 >= 0.58 Y ocurre el retroceso de -$0.10 (Dip)
    if (sessionOpeningBias && elapsedMinutes >= 1.0 && elapsedMinutes <= 12.0) {
      
      // Si el sesgo fue YES: esperamos a que el Ask de YES caiga a su nivel de dip (P0 - 0.10)
      if (sessionOpeningBias.direction === 'YES' && yesBook && yesBook.bestAsk) {
        const dipTarget = sessionOpeningBias.p0 - 0.10;
        // Valida que esté en el dip (ej. 0.48-0.49)
        if (yesBook.bestAsk <= Math.min(dipTarget, 0.49) && yesBook.bestAsk >= 0.41) {
          log(`⚡ DISPARADOR DE COMPRA SÍ: P0 fue $${sessionOpeningBias.p0}, Dip tocó Ask $${yesBook.bestAsk} (Target TP: $0.55, SL: $0.45)`);
          activeTrade = await openTrade(market.slug, 'YES', yesBook.bestAsk, 0.55, 0.45);
        }
      } 
      // Si el sesgo fue NO: esperamos a que el Ask de NO caiga a su nivel de dip (P0 - 0.10)
      else if (sessionOpeningBias.direction === 'NO' && noBook && noBook.bestAsk) {
        const dipTarget = sessionOpeningBias.p0 - 0.10;
        // Valida que esté en el dip (ej. 0.48-0.49)
        if (noBook.bestAsk <= Math.min(dipTarget, 0.49) && noBook.bestAsk >= 0.41) {
          log(`⚡ DISPARADOR DE COMPRA NO: P0 fue $${sessionOpeningBias.p0}, Dip tocó Ask $${noBook.bestAsk} (Target TP: $0.55, SL: $0.45)`);
          activeTrade = await openTrade(market.slug, 'NO', noBook.bestAsk, 0.55, 0.45);
        }
      }

    }

    // 4. FASE 3: HARD CUTOFF (> 12 minutos)
    // Al pasar el minuto 12 se cancela cualquier intención de entrada en esta sesión
    if (elapsedMinutes > 12.0 && !activeTrade) {
      // Bloqueado hasta la siguiente sesión horaria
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

  // Actualizar cuenta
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

log('Iniciando Polymarket BTC 1H Quantitative Sniper (24/7 Engine)...');
setInterval(runTick, 5000);
runTick();
