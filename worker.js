const { createClient } = require('@supabase/supabase-js');
const https = require('https');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ncqilmahzwawueyixjgu.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || 'sb_publishable_ZIfeQeB3ivSyhgZxFOgpag__JhuL696';
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

function getJson(url) {
  return new Promise((resolve) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch(e) { resolve(null); }
      });
    }).on('error', () => resolve(null));
  });
}

let activeSession = null;
let openingBias = null; // { direction, p0, minute }
let activeTrade = null;

async function syncAccountState(extraData = {}) {
  try {
    const { data: acc } = await supabase.from('poly_shadow_account').select('*').limit(1).single();
    if (!acc) return;
    
    // We update session status metadata on the account row so dashboard reads it instantly!
    await supabase.from('poly_shadow_account').update({
      updated_at: new Date().toISOString(),
      ...extraData
    }).eq('id', acc.id);
  } catch(e) {}
}

async function runLoop() {
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const nextHourSec = Math.ceil(nowSec / 3600) * 3600;
    const targetSlug = 'btc-updown-1h-' + nextHourSec;

    // Fetch market by calculated hourly slug
    let ev = null;
    const gammaRes = await getJson('https://gamma-api.polymarket.com/events?slug=' + targetSlug);
    if (Array.isArray(gammaRes) && gammaRes.length > 0) {
      ev = gammaRes[0];
    } else {
      const fallback = await getJson('https://gamma-api.polymarket.com/events?series_slug=btc-up-or-down-hourly&closed=false&limit=3');
      if (Array.isArray(fallback) && fallback.length > 0) {
        ev = fallback.find(e => new Date(e.endDate).getTime() > Date.now()) || fallback[0];
      }
    }

    if (!ev || !ev.markets || !ev.markets.length) {
      console.log('[Worker] No active hourly market found yet.');
      return;
    }

    const m = ev.markets[0];
    let tokens = [];
    try {
      tokens = typeof m.clobTokenIds === 'string' ? JSON.parse(m.clobTokenIds) : m.clobTokenIds;
    } catch(e) {}

    const nextHourSec = Math.ceil(Date.now() / 3600000) * 3600;
        const endTime = nextHourSec * 1000;
        const startTime = endTime - 3600000;
    const elapsedMin = Math.max(0, Date.now() - startTime) / 60000;

    // Reset on new session
    if (!activeSession || activeSession.slug !== ev.slug) {
      console.log('[Worker] New Hourly Session:', ev.slug);
      activeSession = { slug: ev.slug, startTime, endTime, tokens };
      openingBias = null;
      activeTrade = null;
    }

    if (tokens.length < 2) return;

    // Fetch orderbooks for UP and DOWN
    const [yesRes, noRes] = await Promise.all([
      getJson('https://clob.polymarket.com/book?token_id=' + tokens[0]),
      getJson('https://clob.polymarket.com/book?token_id=' + tokens[1])
    ]);

    const yesBid = yesRes && yesRes.bids && yesRes.bids.length ? parseFloat(yesRes.bids[yesRes.bids.length - 1].price) : null;
    const yesAsk = yesRes && yesRes.asks && yesRes.asks.length ? parseFloat(yesRes.asks[0].price) : null;
    const noBid = noRes && noRes.bids && noRes.bids.length ? parseFloat(noRes.bids[noRes.bids.length - 1].price) : null;
    const noAsk = noRes && noRes.asks && noRes.asks.length ? parseFloat(noRes.asks[0].price) : null;

    console.log(`[Tick] ${ev.slug} | Min: ${elapsedMin.toFixed(1)}/60 | YES: ${yesBid}/${yesAsk} | NO: ${noBid}/${noAsk}`);

    // 1. Fase Captura de Sesgo P0 (Min 0 a 2.5)
    if (!openingBias && elapsedMin <= 2.5) {
      if (yesBid && yesBid >= 0.58) {
        openingBias = { direction: 'YES', p0: yesBid, minute: elapsedMin };
        console.log(`[Sesgo Confirmado] SÍ (UP) P0 = ${yesBid}`);
      } else if (noBid && noBid >= 0.58) {
        openingBias = { direction: 'NO', p0: noBid, minute: elapsedMin };
        console.log(`[Sesgo Confirmado] NO (DOWN) P0 = ${noBid}`);
      }
    }

    // Check existing open trade in DB
    if (!activeTrade) {
      const { data: dbOpen } = await supabase.from('poly_shadow_trades')
        .select('*')
        .eq('session_slug', ev.slug)
        .eq('result', 'OPEN')
        .limit(1)
        .maybeSingle();
      if (dbOpen) activeTrade = dbOpen;
    }

    // 2. Si hay posición abierta -> Evaluar Salida (TP / SL dinámico)
    if (activeTrade) {
      const isYes = activeTrade.direction === 'YES';
      const currentExitBid = isYes ? yesBid : noBid;

      if (currentExitBid !== null) {
        // TP Hit
        if (currentExitBid >= parseFloat(activeTrade.tp_target)) {
          console.log(`[TP HIT] Ganancia +10% neta alcanzada @ ${currentExitBid}`);
          await supabase.from('poly_shadow_trades').update({
            exit_price: currentExitBid,
            exit_time: new Date().toISOString(),
            result: 'WIN',
            net_pnl: 10.00
          }).eq('id', activeTrade.id);

          // Update Account
          const { data: acc } = await supabase.from('poly_shadow_account').select('*').limit(1).single();
          if (acc) {
            const newBal = parseFloat(acc.balance) + 10.00;
            await supabase.from('poly_shadow_account').update({
              balance: newBal,
              peak_balance: Math.max(parseFloat(acc.peak_balance), newBal),
              total_trades: acc.total_trades + 1,
              wins: acc.wins + 1,
              updated_at: new Date().toISOString()
            }).eq('id', acc.id);
          }
          activeTrade = null;
        }
        // SL Hit
        else if (currentExitBid <= parseFloat(activeTrade.sl_target)) {
          console.log(`[SL HIT] Stop Loss -10% neto tocado @ ${currentExitBid}`);
          await supabase.from('poly_shadow_trades').update({
            exit_price: currentExitBid,
            exit_time: new Date().toISOString(),
            result: 'LOSS',
            net_pnl: -10.00
          }).eq('id', activeTrade.id);

          // Update Account
          const { data: acc } = await supabase.from('poly_shadow_account').select('*').limit(1).single();
          if (acc) {
            const newBal = parseFloat(acc.balance) - 10.00;
            const isPaused = newBal <= 50.00;
            await supabase.from('poly_shadow_account').update({
              balance: newBal,
              total_trades: acc.total_trades + 1,
              losses: acc.losses + 1,
              is_paused: isPaused,
              updated_at: new Date().toISOString()
            }).eq('id', acc.id);
          }
          activeTrade = null;
        }
      }
    }
    // 3. Si no hay posición y estamos dentro de la ventana (min 0 a 12) con sesgo confirmado -> Buscar Dip
    else if (openingBias && elapsedMin <= 12) {
      const dipTarget = openingBias.p0 - 0.10;
      const isYes = openingBias.direction === 'YES';
      const ask = isYes ? yesAsk : noAsk;

      if (ask && ask <= Math.min(dipTarget, 0.49) && ask >= 0.41) {
        console.log(`[DISPARO DETECTADO] Comprar ${openingBias.direction} @ ${ask}`);

        // Calcular TP y SL netos con slippage 2c y gas
        const effectiveEntry = ask + 0.01;
        const shares = 100.00 / effectiveEntry;
        const dynamicTp = Number((((100.00 * 1.10 + 0.02) / 0.99) / shares + 0.01).toFixed(3));
        const dynamicSl = Number((((100.00 * 0.90 + 0.02) / 0.99) / shares + 0.01).toFixed(3));

        const { data: newTrade } = await supabase.from('poly_shadow_trades').insert({
          session_slug: ev.slug,
          direction: openingBias.direction,
          entry_price: ask,
          tp_target: dynamicTp,
          sl_target: dynamicSl,
          capital_invested: 100.00,
          result: 'OPEN'
        }).select().single();

        activeTrade = newTrade;
        console.log('[Trade Abierto en DB]:', newTrade.id);
      }
    }
  } catch(err) {
    console.error('[Worker Error]:', err.message);
  }
}

// Loop cada 4 segundos
setInterval(runLoop, 4000);
runLoop();
console.log('Worker Polymarket BTC 1H Sniper 24/7 Iniciado.');
