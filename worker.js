/**
 * Polymarket BTC 1H Quantitative Shadow Trader & Paper Forward-Tester
 * 24/7 Railway Worker conectado a Supabase (mindmarket-services-db)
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

    const now = Date.now();
    const elapsedMinutes = (now - market.startTime) / 60000;
    const remainingMinutes = (market.endTime - now) / 60000;

    const yesToken = market.tokens[0];
    const noToken = market.tokens[1];

    const [yesBook, noBook] = await Promise.all([
      getOrderbook(yesToken),
      getOrderbook(noToken)
    ]);

    log(`[Tick] ${market.slug} | Minuto: ${elapsedMinutes.toFixed(1)}/60 | BTC: $${spot} | YES: ${yesBook?.bestBid}/${yesBook?.bestAsk} | NO: ${noBook?.bestBid}/${noBook?.bestAsk}`);

    // Verificar si hay trade activo que resolver
    if (activeTrade) {
      const book = activeTrade.direction === 'YES' ? yesBook : noBook;
      if (book && book.bestBid) {
        // TP check (+10% neto)
        if (book.bestBid >= activeTrade.tp_target) {
          log(`🎯 TAKE PROFIT ALCANZADO: ${activeTrade.direction} vendido a ${book.bestBid}`);
          await closeTrade(activeTrade, 'WIN', book.bestBid, 9.98);
          activeTrade = null;
        } 
        // SL check (-10% neto)
        else if (book.bestBid <= activeTrade.sl_target) {
          log(`🛑 STOP LOSS TOCADO: ${activeTrade.direction} cerrado a ${book.bestBid}`);
          await closeTrade(activeTrade, 'LOSS', book.bestBid, -10.02);
          activeTrade = null;
        }
      }
      return;
    }

    // Si no hay trade activo, evaluar disparador en los primeros 12 minutos
    if (elapsedMinutes >= 0 && elapsedMinutes <= 12) {
      // Regla YES: si Ask es dip a 0.48-0.49
      if (yesBook && yesBook.bestAsk && yesBook.bestAsk <= 0.49 && yesBook.bestAsk >= 0.42) {
        log(`⚡ DISPARADOR YES: Ask $${yesBook.bestAsk}`);
        activeTrade = await openTrade(market.slug, 'YES', yesBook.bestAsk, 0.55, 0.45);
      } 
      // Regla NO: si Ask de NO es dip a 0.48-0.49
      else if (noBook && noBook.bestAsk && noBook.bestAsk <= 0.49 && noBook.bestAsk >= 0.42) {
        log(`⚡ DISPARADOR NO: Ask $${noBook.bestAsk}`);
        activeTrade = await openTrade(market.slug, 'NO', noBook.bestAsk, 0.55, 0.45);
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

log('Iniciando Polymarket BTC 1H Shadow Worker (Railway 24/7)...');
setInterval(runTick, 5000);
runTick();
