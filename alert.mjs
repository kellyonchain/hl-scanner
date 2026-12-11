// Hyperliquid scanner -> Telegram. Runs on GitHub Actions (Node 20).
// v3: more signals, a ready-to-edit post draft, and a chart on every flag.
import fs from 'node:fs';

const TOKEN = process.env.TELEGRAM_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;
const TEST = process.env.TEST_MSG === 'true';
const API = 'https://api.hyperliquid.xyz/info';
const H = 3600000;
const NEUTRAL = 10.95; // normal Hyperliquid funding, annualized percent

// Settings: change these numbers to tune what you get.
const C = {
  minOI: 5_000_000,   // ignore coins below this open interest (USD)
  fundAnn: 60,        // base funding flag, annualized percent (+/-)
  oiJump: 10,         // base OI jump flag, percent over the window
  oiWinMin: 60,       // OI comparison window in minutes
  bigOI: 20_000_000,  // a funding flag on a coin this big counts as post-worthy
  cooldownH: 6,       // hours before the same coin + signal can post again
  maxPerRun: 3,       // most new posts in one run
  maxPerDay: 8,       // most new posts in any 24 hours
  clusterMin: 3,      // this many OI spikes in one run become ONE market-wide post
  moveMin: 4,         // price move (%) that counts for the "positions closing" signal
  closeOI: 8,         // OI drop (%) that counts for the "positions closing" signal
  flipMin: 40,        // funding must be beyond +/- this (annualized %) on both sides of a flip
  chartHours: 12,     // hours of price shown on the chart
  recapHourUTC: 7     // daily recap hour in UTC (7 = 8am in Nigeria)
};

if (!TOKEN || !CHAT) {
  console.error('Missing TELEGRAM_TOKEN or TELEGRAM_CHAT_ID secret.');
  process.exit(1);
}

const STATE = 'state/state.json';
let st = {};
try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
st.snaps ||= []; st.sent ||= {}; st.flags ||= []; st.lastRecap ||= '';

// ---------- Telegram ----------
async function tg(method, body, isForm) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, isForm
    ? { method: 'POST', body }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) {
    let d = ''; try { d = (await r.json()).description; } catch {}
    throw new Error(`Telegram ${method} HTTP ${r.status} ${d}`);
  }
}
async function sendText(text) {
  for (let i = 0; i < text.length; i += 3800) {
    await tg('sendMessage', { chat_id: CHAT, text: text.slice(i, i + 3800), disable_web_page_preview: true });
  }
}
async function sendPhoto(png, caption) {
  const fd = new FormData();
  fd.append('chat_id', CHAT);
  fd.append('caption', caption.slice(0, 1000));
  fd.append('photo', new Blob([png], { type: 'image/png' }), 'chart.png');
  await tg('sendPhoto', fd, true);
}

// ---------- Formatting ----------
const fmtUSD = n => n >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B' : '$' + (n / 1e6).toFixed(1) + 'M';
const fmtPx = p => p >= 1 ? p.toFixed(3) : p.toPrecision(3);
const sgn = n => n == null ? 'n/a' : (n >= 0 ? '+' : '') + n.toFixed(1) + '%';
const outc = v => v === null || v === undefined ? 'pending' : v === false ? 'missed' : sgn(v);
const utc = t => new Date(t).toISOString().slice(5, 16).replace('T', ' ') + ' UTC';
const LABEL = {
  'crowded-long': 'CROWDED LONG', 'crowded-short': 'CROWDED SHORT',
  'fund-high': 'FUNDING HIGH', 'fund-neg': 'FUNDING NEGATIVE', 'oi-spike': 'OI SPIKE',
  'close-short': 'SHORTS CLOSING', 'close-long': 'LONGS CLOSING',
  'flip-pos': 'FUNDING FLIPPED UP', 'flip-neg': 'FUNDING FLIPPED DOWN', 'cluster': 'MARKET-WIDE OI BUILD'
};
// Which price direction means the crowd got unwound: +1 up, -1 down, 0 none.
const unwind = t => (t === 'fund-high' || t === 'crowded-long') ? -1 : (t === 'fund-neg' || t === 'crowded-short') ? 1 : 0;

// ---------- Charts (QuickChart renders the image, Telegram shows it) ----------
const ACC = '#f5a524', TXT = '#e8eaed', MUT = '#8a93a0', GRID = 'rgba(255,255,255,0.07)';
const handle = { display: true, labelString: '@kelly_onchain', fontColor: MUT };
const titleOpt = (a, b) => ({ display: true, text: [a, b], fontColor: TXT, fontSize: 20, padding: 14 });

function lineCfg(title, sub, labels, data) {
  const last = data.length - 1;
  return {
    type: 'line',
    data: { labels, datasets: [{ data, borderColor: ACC, borderWidth: 2, fill: false, lineTension: 0.15,
      pointRadius: data.map((_, i) => i === last ? 6 : 0), pointBackgroundColor: ACC }] },
    options: { legend: { display: false }, title: titleOpt(title, sub),
      scales: { xAxes: [{ ticks: { fontColor: MUT, maxTicksLimit: 6 }, gridLines: { display: false }, scaleLabel: handle }],
                yAxes: [{ ticks: { fontColor: MUT }, gridLines: { color: GRID } }] } }
  };
}
function barCfg(title, sub, labels, data) {
  return {
    type: 'horizontalBar',
    data: { labels, datasets: [{ data, backgroundColor: ACC }] },
    options: { legend: { display: false }, title: titleOpt(title, sub),
      scales: { xAxes: [{ ticks: { fontColor: MUT }, gridLines: { color: GRID }, scaleLabel: handle }],
                yAxes: [{ ticks: { fontColor: TXT }, gridLines: { display: false } }] } }
  };
}
async function candles(coin) {
  const end = Date.now();
  const r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '15m', startTime: end - C.chartHours * H, endTime: end } }) });
  if (!r.ok) throw new Error('candles HTTP ' + r.status);
  const a = await r.json();
  return a.map(x => ({ t: x.t, c: +x.c })).filter(x => x.c > 0);
}
async function chartPng(cfg) {
  const r = await fetch('https://quickchart.io/chart', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chart: cfg, width: 900, height: 500, backgroundColor: '#101318', format: 'png', version: '2' }) });
  if (!r.ok) throw new Error('chart HTTP ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}

// ---------- Hyperliquid data ----------
const now = Date.now();
const r0 = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ type: 'metaAndAssetCtxs' }) });
if (!r0.ok) throw new Error('Hyperliquid HTTP ' + r0.status);
const [meta, ctx] = await r0.json();

const coins = [];
meta.universe.forEach((u, i) => {
  const c = ctx[i];
  if (!c || u.isDelisted) return;
  const px = +c.markPx, prev = +c.prevDayPx;
  if (!(px > 0)) return;
  coins.push({ coin: u.name, px, oi: +c.openInterest * px, ann: +c.funding * 24 * 365 * 100,
    d24: prev > 0 ? (px / prev - 1) * 100 : null });
});
const pxNow = {}; coins.forEach(c => { pxNow[c.coin] = c.px; });

// ---------- 1. Outcome tracking on earlier flags ----------
const due = [];
for (const f of st.flags) {
  const age = now - f.t;
  for (const [k, lo, hi] of [['o1', 1, 3], ['o4', 4, 8], ['o24', 24, 32]]) {
    if (f[k] === null || f[k] === undefined) {
      if (age >= hi * H) f[k] = false;
      else if (age >= lo * H && pxNow[f.coin]) {
        f[k] = (pxNow[f.coin] / f.px - 1) * 100;
        f[k + 'h'] = +(age / H).toFixed(1); // real hours since the flag
        if (k !== 'o1') due.push({ f, k });
      }
    }
  }
}

// ---------- 2. Baseline snapshot ----------
const target = now - C.oiWinMin * 60000;
let base = null;
for (const s of st.snaps) {
  if (!base || Math.abs(s.t - target) < Math.abs(base.t - target)) base = s;
}
// Only trust a baseline close to the window (0.6x to 1.6x) so the numbers mean what they say.
if (base && (now - base.t < C.oiWinMin * 60000 * 0.6 || now - base.t > C.oiWinMin * 60000 * 1.6)) base = null;
const baseMin = base ? Math.round((now - base.t) / 60000) : C.oiWinMin;
const snapOf = coin => { // old snapshots stored just the OI number
  const b = base && base.d[coin];
  if (b == null) return {};
  return Array.isArray(b) ? { oi: b[0], px: b[1], ann: b[2] } : { oi: b };
};

// ---------- 3. Spot things worth posting ----------
const singles = [];
for (const c of coins) {
  if (c.oi < C.minOI) continue;
  const b = snapOf(c.coin);
  const oiD = b.oi > 0 ? (c.oi / b.oi - 1) * 100 : null;
  const pc = b.px > 0 ? (c.px / b.px - 1) * 100 : null;
  const fHit = Math.abs(c.ann) >= C.fundAnn;
  const oHit = oiD !== null && oiD >= C.oiJump;
  let type = null, rank = 0;
  const strong = (fHit && oHit) || Math.abs(c.ann) >= 2 * C.fundAnn ||
    (oiD !== null && oiD >= 2 * C.oiJump) || (fHit && c.oi >= C.bigOI);
  if (fHit && oHit) { type = c.ann > 0 ? 'crowded-long' : 'crowded-short'; rank = 1e6; }
  else if (fHit && strong) { type = c.ann > 0 ? 'fund-high' : 'fund-neg'; rank = 1e5; }
  else if (oHit && strong) { type = 'oi-spike'; rank = 1e4; }
  else if (pc !== null && oiD !== null && oiD <= -C.closeOI && Math.abs(pc) >= C.moveMin) {
    type = pc > 0 ? 'close-short' : 'close-long'; rank = 5e4;
  } else if (b.ann != null && ((b.ann <= -C.flipMin && c.ann >= C.flipMin) || (b.ann >= C.flipMin && c.ann <= -C.flipMin))) {
    type = c.ann > 0 ? 'flip-pos' : 'flip-neg'; rank = 6e4;
  }
  if (!type) continue;
  const key = c.coin + '|' + type;
  if (st.sent[key] && now - st.sent[key] < C.cooldownH * H) continue;
  singles.push({ c, oiD, pc, bFund: b.ann, type, key, rank: rank + Math.abs(c.ann) + Math.abs(oiD || 0) * 5 });
}

// Several OI spikes at once is a market-wide story, not five separate posts.
let list = singles;
const spikes = singles.filter(s => s.type === 'oi-spike').sort((a, b) => b.oiD - a.oiD);
if (spikes.length >= C.clusterMin && !(st.sent['cluster|oi'] && now - st.sent['cluster|oi'] < C.cooldownH * H)) {
  list = singles.filter(s => s.type !== 'oi-spike');
  list.push({ type: 'cluster', members: spikes.slice(0, 6), all: spikes, key: 'cluster|oi', rank: 5e5 });
}
list.sort((a, b) => b.rank - a.rank);
const dayGroups = new Set(st.flags.filter(f => now - f.t < 24 * H).map(f => f.g || f.id)).size;
const picked = list.slice(0, Math.max(0, Math.min(C.maxPerRun, C.maxPerDay - dayGroups)));

// ---------- 4. Post drafts ----------
function draft(it) {
  if (it.type === 'cluster') {
    const m = it.members, n = it.all.length;
    const lo = Math.min(...it.all.map(x => x.oiD)).toFixed(0), hi = Math.max(...it.all.map(x => x.oiD)).toFixed(0);
    const list2 = m.map(x => `${x.c.coin} ${sgn(x.oiD)}`).join(', ');
    const calm = it.all.filter(x => Math.abs(x.c.ann - NEUTRAL) < 15).length;
    const up = it.all.filter(x => x.c.d24 != null && x.c.d24 > 0).length;
    return `${n} Hyperliquid coins saw open interest jump ${lo}% to ${hi}% in about ${baseMin} minutes.\n\n${list2}.\n\n` +
      `Funding is still near normal on ${calm} of ${n}, and ${up} of ${n} are up over 24h.\n\nLogging all ${n}. I'll check back at 4h and 24h.`;
  }
  const { c, oiD, pc, type } = it;
  const mult = (Math.abs(c.ann) / NEUTRAL).toFixed(1);
  const d24 = c.d24 == null ? '' : ` Price is ${c.d24 >= 0 ? 'up' : 'down'} ${Math.abs(c.d24).toFixed(1)}% in 24h.`;
  const tail = `Flagged at ${fmtPx(c.px)}. I'll check back at 4h and 24h.`;
  const oiPart = oiD !== null && oiD >= C.oiJump ? `, and open interest is up ${oiD.toFixed(1)}% in ${baseMin}m` : '';
  const fundPhrase = Math.abs(c.ann - NEUTRAL) < 15 ? 'still near normal' : `${Math.round(c.ann)}% annualized`;
  switch (type) {
    case 'fund-high': case 'crowded-long':
      return `${c.coin} funding on Hyperliquid is ${Math.round(c.ann)}% annualized, ${mult}x the normal rate.\n\nLongs are paying shorts to stay in${oiPart}.${d24}\n\n${tail}`;
    case 'fund-neg': case 'crowded-short':
      return `${c.coin} funding on Hyperliquid is ${Math.round(c.ann)}% annualized, ${mult}x the normal rate.\n\nShorts are paying longs to stay in${oiPart}.${d24}\n\n${tail}`;
    case 'oi-spike':
      return `${c.coin} open interest on Hyperliquid jumped ${oiD.toFixed(1)}% in ${baseMin} minutes to ${fmtUSD(c.oi)}.\n\nFunding is ${fundPhrase}.${d24}\n\n${tail}`;
    case 'close-short':
      return `${c.coin} is up ${pc.toFixed(1)}% in ${baseMin} minutes while open interest fell ${Math.abs(oiD).toFixed(1)}% to ${fmtUSD(c.oi)}.\n\nThat usually means shorts closing out, not new longs coming in.\n\n${tail}`;
    case 'close-long':
      return `${c.coin} is down ${Math.abs(pc).toFixed(1)}% in ${baseMin} minutes while open interest fell ${Math.abs(oiD).toFixed(1)}% to ${fmtUSD(c.oi)}.\n\nThat usually means longs closing out or getting liquidated.\n\n${tail}`;
    case 'flip-pos': case 'flip-neg':
      return `${c.coin} funding on Hyperliquid flipped from ${Math.round(it.bFund)}% to ${Math.round(c.ann)}% annualized in about ${baseMin} minutes.\n\n` +
        `${c.ann > 0 ? 'Longs now pay shorts' : 'Shorts now pay longs'}, so the crowded side changed.${d24}\n\n${tail}`;
  }
  return '';
}
async function chartFor(it) {
  if (it.type === 'cluster') {
    return barCfg(`Open interest change, last ~${baseMin} min`, `${it.all.length} coins · Hyperliquid`,
      it.members.map(x => x.c.coin), it.members.map(x => +x.oiD.toFixed(1)));
  }
  const cs = await candles(it.c.coin);
  if (cs.length < 4) return null;
  const sub = `${LABEL[it.type].toLowerCase()} · funding ${Math.round(it.c.ann)}% · OI ${fmtUSD(it.c.oi)}` +
    (it.oiD == null ? '' : ` (${sgn(it.oiD)})`);
  return lineCfg(`${it.c.coin} price, last ${C.chartHours}h`, sub,
    cs.map(x => new Date(x.t).toISOString().slice(11, 16)), cs.map(x => x.c));
}
async function sendItem(it, header) {
  const tag = it.type === 'cluster' ? LABEL.cluster : `${it.c.coin} · ${LABEL[it.type]}`;
  const caption = `${draft(it)}\n\n—\n${header ? header + ' · ' : ''}${tag} · ${utc(now)}`;
  try {
    const cfg = await chartFor(it);
    if (cfg) { await sendPhoto(await chartPng(cfg), caption); return; }
  } catch (e) { console.error('Chart skipped:', e.message); }
  await sendText(caption);
}

// ---------- 5. Daily recap ----------
const today = new Date(now).toISOString().slice(0, 10);
const doRecap = TEST || (new Date(now).getUTCHours() === C.recapHourUTC && st.lastRecap !== today);
let recapText = '';
if (doRecap) {
  const fl = st.flags.filter(f => now - f.t < 36 * H).sort((a, b) => a.t - b.t);
  if (fl.length) {
    const lines = fl.map(f =>
      `${f.coin} ${LABEL[f.type] || f.type} @ ${fmtPx(f.px)} (${utc(f.t)})\n   1h ${outc(f.o1)} | 4h ${outc(f.o4)} | 24h ${outc(f.o24)}`);
    const scored = fl.filter(f => unwind(f.type) !== 0 && typeof f.o4 === 'number');
    const hits = scored.filter(f => f.o4 * unwind(f.type) > 0).length;
    recapText = 'Daily recap (last 36h)\n\n' + lines.join('\n') +
      (scored.length ? `\n\nAt 4h, price moved the unwind way in ${hits} of ${scored.length} funding flags.` : '') +
      '\nNote: price change is raw, since the flag.';
  } else if (TEST) {
    recapText = 'Daily recap: no flags in the last 36h yet.';
  }
}

// ---------- 6. Send ----------
let failed = false;
try {
  if (TEST) {
    await sendText('Test: your Hyperliquid alert bot is connected. Sending one sample post with a chart (not logged).');
    const top = coins.filter(c => c.oi >= C.minOI).sort((a, b) => Math.abs(b.ann) - Math.abs(a.ann))[0];
    if (top) await sendItem({ c: top, oiD: null, pc: null, type: top.ann >= 0 ? 'fund-high' : 'fund-neg' }, 'SAMPLE');
  }
  for (const it of picked) {
    await sendItem(it);
    const g = now;
    if (it.type === 'cluster') {
      st.sent[it.key] = now;
      it.all.forEach(x => {
        st.sent[x.key] = now;
        st.flags.push({ id: x.c.coin + '-' + now, g, t: now, coin: x.c.coin, type: 'oi-spike', px: x.c.px, ann: x.c.ann,
          oi: x.c.oi, oiD: x.oiD, d24: x.c.d24, o1: null, o4: null, o24: null });
      });
    } else {
      st.sent[it.key] = now;
      st.flags.push({ id: it.c.coin + '-' + now, g, t: now, coin: it.c.coin, type: it.type, px: it.c.px, ann: it.c.ann,
        oi: it.c.oi, oiD: it.oiD, d24: it.c.d24, o1: null, o4: null, o24: null });
    }
  }
  if (due.length) {
    await sendText('Outcomes\n\n' + due.map(({ f, k }) => {
      const v = f[k], h = f[k + 'h'];
      return `${f.coin} (${LABEL[f.type] || f.type}) flagged at ${fmtPx(f.px)}\n${h}h later: ${sgn(v)} since flag\n` +
        `Draft: ${f.coin} update. Flagged at ${fmtPx(f.px)}, ${h} hours later it's ${v >= 0 ? 'up' : 'down'} ${Math.abs(v).toFixed(1)}%.`;
    }).join('\n\n'));
  }
  if (recapText) {
    await sendText(recapText);
    if (!TEST) st.lastRecap = today;
  }
} catch (e) {
  console.error('Send failed:', e.message);
  failed = true;
}

// ---------- 7. Save state ----------
const d = {};
coins.forEach(c => { if (c.oi >= 1e6) d[c.coin] = [Math.round(c.oi), c.px, +c.ann.toFixed(1)]; });
st.snaps.push({ t: now, d });
st.snaps = st.snaps.filter(s => now - s.t <= 3 * H);
for (const k of Object.keys(st.sent)) if (now - st.sent[k] > 24 * H) delete st.sent[k];
st.flags = st.flags.filter(f => now - f.t <= 72 * H).slice(-300);
fs.mkdirSync('state', { recursive: true });
fs.writeFileSync(STATE, JSON.stringify(st));

console.log(`Coins ${coins.length}, posts ${picked.length}, outcomes ${due.length}, baseline ${base ? baseMin + 'm' : 'not yet'}`);
if (failed) process.exit(1);
