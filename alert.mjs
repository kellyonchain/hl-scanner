// Hyperliquid funding + open interest alerts -> Telegram. Runs on GitHub Actions (Node 20).
import fs from 'node:fs';

const TOKEN = process.env.TELEGRAM_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;
const TEST = process.env.TEST_MSG === 'true';

// Settings: change these numbers to tune how many alerts you get.
const C = {
  minOI: 5_000_000,   // only coins with at least this much open interest (USD)
  fundAnn: 60,        // alert when annualized funding is beyond +/- this percent
  oiJump: 10,         // alert when OI rose at least this percent over the window
  oiWinMin: 60,       // OI comparison window in minutes
  cooldownH: 6        // hours before the same coin + signal can alert again
};

if (!TOKEN || !CHAT) {
  console.error('Missing TELEGRAM_TOKEN or TELEGRAM_CHAT_ID secret.');
  process.exit(1);
}

const STATE = 'state/state.json';
let st = { snaps: [], sent: {} };
try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
st.snaps ||= []; st.sent ||= {};

async function send(text) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: CHAT, text, disable_web_page_preview: true })
  });
  if (!r.ok) {
    let d = ''; try { d = (await r.json()).description; } catch {}
    throw new Error(`Telegram HTTP ${r.status} ${d}`);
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
  const px = +c.markPx;
  if (!(px > 0)) return;
  coins.push({ coin: u.name, px, oi: +c.openInterest * px, ann: +c.funding * 24 * 365 * 100 });
});

// Baseline snapshot closest to the window, must be old enough to mean something.
const target = now - C.oiWinMin * 60000;
let base = null;
for (const s of st.snaps) {
  if (!base || Math.abs(s.t - target) < Math.abs(base.t - target)) base = s;
}
if (base && now - base.t < C.oiWinMin * 60000 * 0.6) base = null;

const fmtUSD = n => n >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B' : '$' + (n / 1e6).toFixed(1) + 'M';
const fmtPx = p => p >= 1 ? p.toFixed(3) : p.toPrecision(3);

const alerts = [];
for (const c of coins) {
  if (c.oi < C.minOI) continue;
  let oiD = null;
  if (base && base.d[c.coin] > 0) oiD = (c.oi / base.d[c.coin] - 1) * 100;
  const fHit = Math.abs(c.ann) >= C.fundAnn;
  const oHit = oiD !== null && oiD >= C.oiJump;
  if (!fHit && !oHit) continue;
  let type, label;
  if (fHit && oHit) { type = c.ann > 0 ? 'crowded-long' : 'crowded-short'; label = c.ann > 0 ? 'CROWDED LONG' : 'CROWDED SHORT'; }
  else if (fHit) { type = c.ann > 0 ? 'fund-high' : 'fund-neg'; label = c.ann > 0 ? 'Funding high' : 'Funding negative'; }
  else { type = 'oi-spike'; label = 'OI spike'; }
  const key = c.coin + '|' + type;
  if (st.sent[key] && now - st.sent[key] < C.cooldownH * 3600000) continue;
  alerts.push({ key, rank: (fHit && oHit ? 1e6 : 0) + Math.abs(c.ann),
    line: `${label}: ${c.coin}\nPrice ${fmtPx(c.px)} | Funding ${c.ann.toFixed(0)}% ann. | OI ${fmtUSD(c.oi)}` +
          (oiD === null ? '' : ` (${oiD >= 0 ? '+' : ''}${oiD.toFixed(1)}% in ${C.oiWinMin}m)`) });
}
alerts.sort((a, b) => b.rank - a.rank);

let failed = false;
try {
  if (TEST) await send('Test: your Hyperliquid alert bot is connected.');
  if (alerts.length) {
    const top = alerts.slice(0, 10);
    const more = alerts.length > top.length ? `\n+${alerts.length - top.length} more` : '';
    await send('Hyperliquid scan\n\n' + top.map(a => a.line).join('\n\n') + more);
    alerts.forEach(a => { st.sent[a.key] = now; });
  }
} catch (e) {
  console.error('Send failed:', e.message);
  failed = true;
}

// Save snapshot (liquid coins only) and clean old data.
const d = {};
coins.forEach(c => { if (c.oi >= 1e6) d[c.coin] = Math.round(c.oi); });
st.snaps.push({ t: now, d });
st.snaps = st.snaps.filter(s => now - s.t <= 3 * 3600000);
for (const k of Object.keys(st.sent)) if (now - st.sent[k] > 24 * 3600000) delete st.sent[k];
fs.mkdirSync('state', { recursive: true });
fs.writeFileSync(STATE, JSON.stringify(st));

console.log(`Coins ${coins.length}, alerts ${alerts.length}, baseline ${base ? 'yes' : 'not yet'}`);
if (failed) process.exit(1);
