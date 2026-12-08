// Hyperliquid funding + OI alerts -> Telegram. Runs on GitHub Actions (Node 20).
// v2: stronger "post-worthy" filter, 4h/24h outcome follow-ups, daily recap.
import fs from 'node:fs';

const TOKEN = process.env.TELEGRAM_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;
const TEST = process.env.TEST_MSG === 'true';

// Settings: change these numbers to tune how many alerts you get.
const C = {
  minOI: 5_000_000,   // ignore coins below this open interest (USD)
  fundAnn: 60,        // base funding flag, annualized percent (+/-)
  oiJump: 10,         // base OI jump flag, percent over the window
  oiWinMin: 60,       // OI comparison window in minutes
  bigOI: 20_000_000,  // a funding flag on a coin this big counts as post-worthy
  cooldownH: 6,       // hours before the same coin + signal can alert again
  maxPerRun: 5,       // most new alerts in one run
  maxPerDay: 10,      // most new alerts in any 24 hours
  recapHourUTC: 7     // daily recap hour in UTC (7 = 8am in Nigeria)
};
const NEUTRAL = 10.95; // normal Hyperliquid funding, annualized percent
const H = 3600000;

if (!TOKEN || !CHAT) {
  console.error('Missing TELEGRAM_TOKEN or TELEGRAM_CHAT_ID secret.');
  process.exit(1);
}

const STATE = 'state/state.json';
let st = {};
try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
st.snaps ||= []; st.sent ||= {}; st.flags ||= []; st.lastRecap ||= '';

async function send(text) {
  for (let i = 0; i < text.length; i += 3800) {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT, text: text.slice(i, i + 3800), disable_web_page_preview: true })
    });
    if (!r.ok) {
      let d = ''; try { d = (await r.json()).description; } catch {}
      throw new Error(`Telegram HTTP ${r.status} ${d}`);
    }
  }
}

const now = Date.now();
const r = await fetch('https://api.hyperliquid.xyz/info', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ type: 'metaAndAssetCtxs' })
});
if (!r.ok) throw new Error('Hyperliquid HTTP ' + r.status);
const [meta, ctx] = await r.json();

const coins = [];
meta.universe.forEach((u, i) => {
  const c = ctx[i];
  if (!c || u.isDelisted) return;
  const px = +c.markPx, prev = +c.prevDayPx;
  if (!(px > 0)) return;
  coins.push({
    coin: u.name, px, oi: +c.openInterest * px, ann: +c.funding * 24 * 365 * 100,
    d24: prev > 0 ? (px / prev - 1) * 100 : null
  });
});
const pxNow = {}; coins.forEach(c => { pxNow[c.coin] = c.px; });

const fmtUSD = n => n >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B' : '$' + (n / 1e6).toFixed(1) + 'M';
const fmtPx = p => p >= 1 ? p.toFixed(3) : p.toPrecision(3);
const sgn = n => n == null ? 'n/a' : (n >= 0 ? '+' : '') + n.toFixed(1) + '%';
const outc = v => v === null || v === undefined ? 'pending' : v === false ? 'missed' : sgn(v);
const utc = t => new Date(t).toISOString().slice(5, 16).replace('T', ' ') + ' UTC';

const READ = {
  'crowded-long': 'Longs are paying shorts AND new positions are piling in. Crowded long, so a flush is possible if price drops. Not a prediction.',
  'crowded-short': 'Shorts are paying longs AND new positions are piling in. Crowded short, so a squeeze is possible if price rises. Not a prediction.',
  'fund-high': 'Longs are paying shorts to stay open. Crowded long, so a flush is possible if price drops. Not a prediction.',
  'fund-neg': 'Shorts are paying longs to stay open. Crowded short, so a squeeze is possible if price rises. Not a prediction.',
  'oi-spike': 'Leveraged positions are being added fast. Direction is unclear.'
};
const LABEL = {
  'crowded-long': 'CROWDED LONG', 'crowded-short': 'CROWDED SHORT',
  'fund-high': 'FUNDING HIGH', 'fund-neg': 'FUNDING NEGATIVE', 'oi-spike': 'OI SPIKE'
};
// Which price direction means the crowd got unwound: +1 up, -1 down, 0 none.
const unwind = t => (t === 'fund-high' || t === 'crowded-long') ? -1 : (t === 'fund-neg' || t === 'crowded-short') ? 1 : 0;

// ---- 1. Outcome tracking on earlier flags ----
const due = [];
for (const f of st.flags) {
  const age = now - f.t;
  for (const [k, lo, hi] of [['o1', 1, 1.75], ['o4', 4, 4.75], ['o24', 24, 26]]) {
    if (f[k] === null || f[k] === undefined) {
      if (age >= hi * H) f[k] = false;
      else if (age >= lo * H && pxNow[f.coin]) {
        f[k] = (pxNow[f.coin] / f.px - 1) * 100;
        if (k !== 'o1') due.push({ f, k });
      }
    }
  }
}

// ---- 2. New post-worthy alerts ----
const target = now - C.oiWinMin * 60000;
let base = null;
for (const s of st.snaps) {
  if (!base || Math.abs(s.t - target) < Math.abs(base.t - target)) base = s;
}
if (base && now - base.t < C.oiWinMin * 60000 * 0.6) base = null;

const cands = [];
for (const c of coins) {
  if (c.oi < C.minOI) continue;
  let oiD = null;
  if (base && base.d[c.coin] > 0) oiD = (c.oi / base.d[c.coin] - 1) * 100;
  const fHit = Math.abs(c.ann) >= C.fundAnn;
  const oHit = oiD !== null && oiD >= C.oiJump;
  if (!fHit && !oHit) continue;
  const strong = (fHit && oHit) || Math.abs(c.ann) >= 2 * C.fundAnn ||
    (oiD !== null && oiD >= 2 * C.oiJump) || (fHit && c.oi >= C.bigOI);
  if (!strong) continue;
  let type;
  if (fHit && oHit) type = c.ann > 0 ? 'crowded-long' : 'crowded-short';
  else if (fHit) type = c.ann > 0 ? 'fund-high' : 'fund-neg';
  else type = 'oi-spike';
  const key = c.coin + '|' + type;
  if (st.sent[key] && now - st.sent[key] < C.cooldownH * H) continue;
  cands.push({ c, oiD, type, key, rank: (fHit && oHit ? 1e6 : 0) + Math.abs(c.ann) + (oiD || 0) * 5 });
}
cands.sort((a, b) => b.rank - a.rank);
const dayCount = st.flags.filter(f => now - f.t < 24 * H).length;
const room = Math.max(0, Math.min(C.maxPerRun, C.maxPerDay - dayCount));
const picked = cands.slice(0, room);

const alertText = picked.map(({ c, oiD, type }) =>
  `${LABEL[type]}: ${c.coin}\n` +
  `Price ${fmtPx(c.px)} (24h ${sgn(c.d24)})\n` +
  `Funding ${c.ann.toFixed(0)}% annualized, about ${Math.abs(c.ann / NEUTRAL).toFixed(1)}x the normal rate (+11%)\n` +
  `Open interest ${fmtUSD(c.oi)}` + (oiD === null ? '' : ` (${sgn(oiD)} in ${C.oiWinMin}m)`) + '\n' +
  `${READ[type]}\nFlagged ${utc(now)}`
).join('\n\n');

// ---- 3. Daily recap (flags from the last 36h with their outcomes) ----
const today = new Date(now).toISOString().slice(0, 10);
const doRecap = TEST || (new Date(now).getUTCHours() === C.recapHourUTC && st.lastRecap !== today);
let recapText = '';
if (doRecap) {
  const fl = st.flags.filter(f => now - f.t < 36 * H).sort((a, b) => a.t - b.t);
  if (fl.length) {
    const lines = fl.map(f =>
      `${f.coin} ${LABEL[f.type]} @ ${fmtPx(f.px)} (${utc(f.t)})\n   1h ${outc(f.o1)} | 4h ${outc(f.o4)} | 24h ${outc(f.o24)}`);
    const scored = fl.filter(f => unwind(f.type) !== 0 && typeof f.o4 === 'number');
    const hits = scored.filter(f => f.o4 * unwind(f.type) > 0).length;
    recapText = 'Daily recap (last 36h)\n\n' + lines.join('\n') +
      (scored.length ? `\n\nAt 4h, price moved the unwind way in ${hits} of ${scored.length} funding flags.` : '') +
      '\nNote: price change is raw, since the flag.';
  } else if (TEST) {
    recapText = 'Daily recap: no flags in the last 36h yet.';
  }
}

// ---- 4. Send ----
let failed = false;
try {
  if (TEST) await send('Test: your Hyperliquid alert bot is connected.');
  if (picked.length) {
    await send('Hyperliquid post-worthy flags\n\n' + alertText);
    picked.forEach(({ c, oiD, type, key }) => {
      st.sent[key] = now;
      st.flags.push({ id: c.coin + '-' + now, t: now, coin: c.coin, type, px: c.px, ann: c.ann, oi: c.oi, oiD,
        d24: c.d24, o1: null, o4: null, o24: null });
    });
  }
  if (due.length) {
    await send('Outcomes\n\n' + due.map(({ f, k }) =>
      `${f.coin} (${LABEL[f.type]}) flagged at ${fmtPx(f.px)}\n${k === 'o4' ? '4h' : '24h'} later: ${sgn(f[k])} since flag`).join('\n\n'));
  }
  if (recapText) {
    await send(recapText);
    if (!TEST) st.lastRecap = today;
  }
} catch (e) {
  console.error('Send failed:', e.message);
  failed = true;
}

// ---- 5. Save state ----
const d = {};
coins.forEach(c => { if (c.oi >= 1e6) d[c.coin] = Math.round(c.oi); });
st.snaps.push({ t: now, d });
st.snaps = st.snaps.filter(s => now - s.t <= 3 * H);
for (const k of Object.keys(st.sent)) if (now - st.sent[k] > 24 * H) delete st.sent[k];
st.flags = st.flags.filter(f => now - f.t <= 72 * H).slice(-300);
fs.mkdirSync('state', { recursive: true });
fs.writeFileSync(STATE, JSON.stringify(st));

console.log(`Coins ${coins.length}, new ${picked.length}, outcomes ${due.length}, baseline ${base ? 'yes' : 'not yet'}`);
if (failed) process.exit(1);
