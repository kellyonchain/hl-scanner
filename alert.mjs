// Hyperliquid scanner -> Telegram. Runs on GitHub Actions (Node 20).
// v3: more signals, a ready-to-edit post draft, and a chart on every flag.
import fs from 'node:fs';
import { execSync } from 'node:child_process';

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

// BEGIN CHART
// Custom charts: drawn as SVG, turned into PNG by resvg. Falls back to QuickChart if resvg is missing.
const FONT = "DejaVu Sans Mono, Liberation Mono, Menlo, monospace";
const BG = '#0d1015', INK = '#f1f3f5', DIM = '#7d8794', LINEC = '#1b212a', ACC2 = '#e8a33d';
const xesc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const axisFmt = v => v >= 100 ? v.toFixed(1) : v >= 1 ? v.toFixed(3) : v.toPrecision(3);
const hhmm = t => new Date(t).toISOString().slice(11, 16);

function svgFrame(W, Hh, inner, sub, title) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${Hh}" viewBox="0 0 ${W} ${Hh}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${ACC2}" stop-opacity="0.20"/>` +
    `<stop offset="1" stop-color="${ACC2}" stop-opacity="0"/></linearGradient></defs>` +
    `<rect width="${W}" height="${Hh}" fill="${BG}"/>` +
    `<text x="40" y="64" font-family="${FONT}" font-size="34" font-weight="700" fill="${INK}">${xesc(title)}</text>` +
    `<text x="40" y="100" font-family="${FONT}" font-size="20" fill="${DIM}">${xesc(sub)}</text>` +
    inner +
    `<text x="40" y="${Hh - 24}" font-family="${FONT}" font-size="18" fill="${DIM}">@kelly_onchain</text>` +
    `<text x="${W - 40}" y="${Hh - 24}" text-anchor="end" font-family="${FONT}" font-size="18" fill="${DIM}">data: hyperliquid</text></svg>`;
}

function svgLine(sp) {
  const W = 1000, Hh = 640, L = 40, R = 810, T = 150, B = 510;
  const pts = sp.points, cs = pts.map(p => p.c);
  let lo = Math.min(...cs, sp.flagPx), hi = Math.max(...cs, sp.flagPx);
  const pad = (hi - lo) * 0.12 || hi * 0.01; lo -= pad; hi += pad;
  const X = i => L + (R - L) * i / (pts.length - 1);
  const Y = v => B - (B - T) * (v - lo) / (hi - lo);
  let g = '';
  for (let k = 0; k <= 3; k++) {
    const yy = T + (B - T) * k / 3, val = hi - (hi - lo) * k / 3;
    g += `<line x1="${L}" y1="${yy}" x2="${R}" y2="${yy}" stroke="${LINEC}" stroke-width="1"/>` +
         `<text x="${R + 16}" y="${yy + 6}" font-family="${FONT}" font-size="18" fill="${DIM}">${axisFmt(val)}</text>`;
  }
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(p.c).toFixed(1)}`).join(' ');
  const area = `${d} L${X(pts.length - 1).toFixed(1)},${B} L${L},${B} Z`;
  const last = pts.length - 1, fy = Y(sp.flagPx);
  // callout box: try six spots and use one the price line does not touch
  const rows = sp.callout || [], bw = 340, rowH = 36, bh = 36 + Math.max(rows.length - 1, 0) * rowH + 24;
  const spots = [[R - bw - 12, T + 10], [L + 12, T + 10], [R - bw - 12, B - bh - 10], [L + 12, B - bh - 10],
                 [(L + R - bw) / 2, T + 10], [(L + R - bw) / 2, B - bh - 10]];
  const hits = ([sx, sy]) => pts.filter((p, i) => X(i) >= sx - 14 && X(i) <= sx + bw + 14 && Y(p.c) >= sy - 14 && Y(p.c) <= sy + bh + 14).length;
  const [bx, by] = spots.map(s2 => [s2, hits(s2)]).sort((a, b) => a[1] - b[1])[0][0];
  let box = `<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" rx="10" fill="#12161c" stroke="#272e39"/>`;
  rows.forEach((r, i) => {
    const ry = by + 36 + i * rowH;
    box += `<text x="${bx + 18}" y="${ry}" font-family="${FONT}" font-size="17" fill="${DIM}">${xesc(r[0])}</text>` +
           `<text x="${bx + bw - 18}" y="${ry}" text-anchor="end" font-family="${FONT}" font-size="19" font-weight="700" fill="${INK}">${xesc(r[1])}</text>`;
  });
  const xl = (i, a) => `<text x="${X(i).toFixed(1)}" y="${B + 36}" text-anchor="${a}" font-family="${FONT}" font-size="18" fill="${DIM}">${hhmm(pts[i].t)}</text>`;
  return svgFrame(W, Hh,
    g + `<path d="${area}" fill="url(#g)"/>` +
    `<line x1="${L}" y1="${fy}" x2="${R}" y2="${fy}" stroke="${ACC2}" stroke-opacity="0.45" stroke-dasharray="4 7"/>` +
    `<path d="${d}" fill="none" stroke="${ACC2}" stroke-width="3.5" stroke-linejoin="round" stroke-linecap="round"/>` +
    `<circle cx="${X(last)}" cy="${Y(pts[last].c)}" r="15" fill="${ACC2}" fill-opacity="0.22"/>` +
    `<circle cx="${X(last)}" cy="${Y(pts[last].c)}" r="7" fill="${ACC2}"/>` +
    box + xl(0, 'start') + xl(Math.floor(last / 2), 'middle') + xl(last, 'end') +
    `<text x="${R}" y="${B + 60}" text-anchor="end" font-family="${FONT}" font-size="15" fill="${DIM}">utc</text>`,
    sp.sub, sp.title);
}

function svgBars(sp) {
  const W = 1000, rows = sp.rows, rh = 74, T = 150, Hh = T + rows.length * rh + 80;
  const max = Math.max(...rows.map(r => r[1]), 1), x0 = 210, bwMax = 600;
  let inner = '';
  rows.forEach((r, i) => {
    const yy = T + i * rh, w = Math.max(6, bwMax * r[1] / max);
    inner += `<text x="40" y="${yy + 34}" font-family="${FONT}" font-size="26" font-weight="700" fill="${INK}">${xesc(r[0])}</text>` +
             `<rect x="${x0}" y="${yy + 8}" width="${w.toFixed(1)}" height="38" rx="5" fill="${ACC2}"/>` +
             `<text x="${(x0 + w + 16).toFixed(1)}" y="${yy + 36}" font-family="${FONT}" font-size="24" fill="${INK}">${r[1] >= 0 ? '+' : ''}${r[1].toFixed(1)}%</text>`;
  });
  return svgFrame(W, Hh, inner, sp.sub, sp.title);
}

let renderErr = '', installTried = false, engine = 'none';
async function loadResvg() {
  try {
    const m = await import('@resvg/resvg-js');
    return m.Resvg || (m.default && m.default.Resvg) || null;
  } catch (e) { renderErr = String(e.message).split('\n')[0].slice(0, 140); return null; }
}
async function renderPng(svg) {
  let Resvg = await loadResvg();
  if (!Resvg && !installTried) { // install the chart tool ourselves, no workflow edit needed
    installTried = true;
    try { execSync('sudo -n apt-get install -y fonts-dejavu-core', { stdio: 'ignore', timeout: 60000 }); } catch {}
    try {
      execSync('npm install --no-save --no-audit --no-fund @resvg/resvg-js@2.6.2', { stdio: 'ignore', timeout: 120000 });
      Resvg = await loadResvg();
    } catch (e) { renderErr = 'install failed: ' + String(e.message).split('\n')[0].slice(0, 100); }
  }
  if (!Resvg) { engine = 'fallback'; return null; }
  try {
    const png = new Resvg(svg, { fitTo: { mode: 'width', value: 1000 },
      font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans Mono' } }).render().asPng();
    engine = 'custom';
    return png;
  } catch (e) { renderErr = 'render failed: ' + String(e.message).slice(0, 120); engine = 'fallback'; return null; }
}
// END CHART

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
    const names = m.map(x => `${x.c.coin} ${sgn(x.oiD)}`).join(', ');
    const calm = it.all.filter(x => Math.abs(x.c.ann - NEUTRAL) < 15).length;
    const up = it.all.filter(x => x.c.d24 != null && x.c.d24 > 0).length;
    return `${n} Hyperliquid coins saw open interest jump ${lo}% to ${hi}% in about ${baseMin} minutes.\n\n${names}.\n\n` +
      `Funding is still near normal on ${calm} of ${n}, and ${up} of ${n} are up over 24h.`;
  }
  const { c, oiD, pc, type } = it;
  const v = (c.coin.charCodeAt(0) + Math.floor(now / H)) % 2; // alternate wording so posts don't all read the same
  const ann = Math.round(c.ann), annAbs = Math.abs(ann), mult = (Math.abs(c.ann) / NEUTRAL).toFixed(1);
  const px24 = c.d24 == null ? '' : `Price is ${c.d24 >= 0 ? 'up' : 'down'} ${Math.abs(c.d24).toFixed(1)}% in 24h.`;
  const oiLine = oiD !== null && oiD >= C.oiJump
    ? `Open interest is ${fmtUSD(c.oi)}, up ${oiD.toFixed(1)}% in ${baseMin}m.` : `Open interest is ${fmtUSD(c.oi)}.`;
  const para2 = [oiLine, px24].filter(Boolean).join(' ');
  const fundPhrase = Math.abs(c.ann - NEUTRAL) < 15 ? 'still near normal' : `${ann}% annualized`;
  switch (type) {
    case 'fund-high': case 'crowded-long':
      return v ? `Longs are paying ${annAbs}% a year to hold ${c.coin} on Hyperliquid. Normal is around 11%.\n\n${para2}`
               : `${c.coin} funding on Hyperliquid is ${ann}% annualized, ${mult}x the normal rate.\n\nLongs are paying shorts to hold. ${para2}`;
    case 'fund-neg': case 'crowded-short':
      return v ? `Shorts are paying ${annAbs}% a year to hold ${c.coin} on Hyperliquid. Normally it's longs paying, around 11%.\n\n${para2}`
               : `${c.coin} funding on Hyperliquid is ${ann}% annualized, ${mult}x the normal rate.\n\nShorts are paying longs to hold. ${para2}`;
    case 'oi-spike':
      return v ? `${fmtUSD(c.oi)} of open interest on ${c.coin} now, up ${oiD.toFixed(1)}% in the last ${baseMin} minutes.\n\nFunding is ${fundPhrase}. ${px24}`
               : `${c.coin} open interest on Hyperliquid is up ${oiD.toFixed(1)}% in ${baseMin} minutes, to ${fmtUSD(c.oi)}.\n\nFunding is ${fundPhrase}. ${px24}`;
    case 'close-short':
      return `${c.coin} is up ${pc.toFixed(1)}% in ${baseMin} minutes while open interest fell ${Math.abs(oiD).toFixed(1)}% to ${fmtUSD(c.oi)}.\n\nUsually that's shorts closing, not new longs coming in.`;
    case 'close-long':
      return `${c.coin} is down ${Math.abs(pc).toFixed(1)}% in ${baseMin} minutes while open interest fell ${Math.abs(oiD).toFixed(1)}% to ${fmtUSD(c.oi)}.\n\nUsually that's longs closing out or getting liquidated.`;
    case 'flip-pos': case 'flip-neg':
      return `${c.coin} funding on Hyperliquid flipped from ${Math.round(it.bFund)}% to ${ann}% annualized in about ${baseMin} minutes.\n\n` +
        `${c.ann > 0 ? 'Longs now pay shorts.' : 'Shorts now pay longs.'} ${px24}`;
  }
  return '';
}
async function chartFor(it) {
  if (it.type === 'cluster') {
    const labels = it.members.map(x => x.c.coin), vals = it.members.map(x => +x.oiD.toFixed(1));
    return {
      spec: { kind: 'bars', title: `OI jumped on ${it.all.length} coins in ~${baseMin} min`,
        sub: 'change in open interest · hyperliquid', rows: labels.map((l, i) => [l, vals[i]]) },
      cfg: barCfg(`Open interest change, last ~${baseMin} min`, `${it.all.length} coins · Hyperliquid`, labels, vals)
    };
  }
  const cs = await candles(it.c.coin);
  if (cs.length < 4) return null;
  const sub = `${LABEL[it.type].toLowerCase()} · flagged ${utc(now).toLowerCase()}`;
  return {
    spec: { kind: 'line', title: `${it.c.coin} price, last ${C.chartHours}h`, sub, points: cs, flagPx: it.c.px,
      callout: [['flag price', fmtPx(it.c.px)], ['funding', `${Math.round(it.c.ann)}% ann.`],
        ['open interest', fmtUSD(it.c.oi) + (it.oiD == null ? '' : ` ${sgn(it.oiD)}`)], ['24h price', sgn(it.c.d24)]] },
    cfg: lineCfg(`${it.c.coin} price, last ${C.chartHours}h`, sub,
      cs.map(x => hhmm(x.t)), cs.map(x => x.c))
  };
}
async function sendItem(it, header) {
  const tag = it.type === 'cluster' ? LABEL.cluster : `${it.c.coin} · ${LABEL[it.type]}`;
  const caption = `${draft(it)}\n\n—\n${header ? header + ' · ' : ''}${tag} · ${utc(now)}`;
  try {
    const ch = await chartFor(it);
    if (ch) {
      let png = await renderPng(ch.spec.kind === 'bars' ? svgBars(ch.spec) : svgLine(ch.spec));
      if (!png) png = await chartPng(ch.cfg);
      await sendPhoto(png, caption);
      return;
    }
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
    await sendText(engine === 'custom' ? 'Chart engine: custom (new look).' : `Chart engine: fallback (old look). Reason: ${renderErr || 'unknown'}`);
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
        `Draft: ${f.coin}, flagged at ${fmtPx(f.px)}. ${h} hours on it's ${v >= 0 ? 'up' : 'down'} ${Math.abs(v).toFixed(1)}%.`;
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
