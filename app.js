'use strict';

/* ================= Dane ================= */

const STORE_KEY = 'pitstop.v1';
const BACKUP_REMIND_DAYS = 14;
const BACKUP_REMIND_CHANGES = 5;
const COST_TAGS = ['Wymiana kół', 'Dolewka oleju', 'Przegląd', 'Wymiana oleju', 'Filtry', 'Hamulce', 'Opony', 'Wycieraczki', 'Blacharka', 'Badanie techniczne', 'Naprawa', 'Inne'];
const fold = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');
// Rozpoznaje tagi ze starego opisu kosztu (Fuelio / wcześniejsze wersje).
function autoTags(title, note) {
  const t = fold(title), all = fold(title + ' ' + note), tags = [];
  if (/wymiana (kol|na |za |zim)|kola zimowe|wywaz/.test(t)) tags.push('Wymiana kół');
  if (/olej/.test(t) && !/przegl|filtr|serwis|wymian/.test(t)) tags.push('Dolewka oleju');
  if (/przegl|serwis roczny|serwis olej/.test(t)) tags.push('Przegląd');
  if (/wymian\w* oleju|olej \+ filtr|olej, filtr|serwis olej/.test(all)) tags.push('Wymiana oleju');
  if (/filtr/.test(all)) tags.push('Filtry');
  if (/klock|tarcz|hamulc/.test(all)) tags.push('Hamulce');
  if (/opon|kola zimowe/.test(t)) tags.push('Opony');
  if (/wycieraczk/.test(t)) tags.push('Wycieraczki');
  if (/lakier|wgniot|blach/.test(t)) tags.push('Blacharka');
  if (/badanie techniczne/.test(t)) tags.push('Badanie techniczne');
  if (/wulkaniz|geometri|stabilizator|napraw|\bh8\b|zarow/.test(t)) tags.push('Naprawa');
  if (!tags.length) tags.push('Inne');
  return tags;
}
// Stary format {cat, title} → {tags}, opis przechodzi do notatki (chyba że to sama nazwa tagu).
function migrateCosts(costs) {
  for (const c of costs || []) {
    if (Array.isArray(c.tags)) continue;
    const title = (c.title || '').trim(), note = (c.note || '').trim();
    c.tags = autoTags(title, note);
    const redundant = !title || c.tags.some(g => fold(g) === fold(title));
    c.note = redundant ? note : title + (note ? ' — ' + note : '');
    delete c.title; delete c.cat;
  }
}
const costLabel = (c) => (c.tags && c.tags.length ? c.tags.join(' · ') : (c.title || c.cat || 'Koszt'));
const FUEL_TYPES = ['Benzyna', 'Diesel', 'LPG', 'Benzyna + LPG', 'Hybryda', 'Inne'];

let db = load();
let state = { tab: 'log', period: 'years' };

function emptyDb() {
  return { version: 1, vehicles: [], activeVehicle: null, fuelings: [], costs: [], lastBackup: null, created: new Date().toISOString() };
}
function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) { const d = Object.assign(emptyDb(), JSON.parse(raw)); migrateCosts(d.costs); return d; }
  } catch (e) { console.error(e); }
  return emptyDb();
}
function markChanged(n = 1) { db.changesSinceBackup = (db.changesSinceBackup || 0) + n; }
function save() {
  localStorage.setItem(STORE_KEY, JSON.stringify(db));
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function activeVehicle() {
  return db.vehicles.find(v => v.id === db.activeVehicle) || db.vehicles[0] || null;
}
function vehicleFuelings(vid) {
  return db.fuelings.filter(f => f.vid === vid).sort((a, b) => a.odo - b.odo || a.date.localeCompare(b.date));
}
function vehicleCosts(vid) {
  return db.costs.filter(c => c.vid === vid).sort((a, b) => b.date.localeCompare(a.date));
}

/* ================= Formatowanie ================= */

const nf = (d) => new Intl.NumberFormat('pl-PL', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmt = (n, d = 2) => (n == null || !isFinite(n)) ? '—' : nf(d).format(n);
const fmtKm = (n) => (n == null || !isFinite(n)) ? '—' : nf(0).format(n);
const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const pad = (n) => String(n).padStart(2, '0');
const MONTHS = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];
const MONTHS_SHORT = ['sty', 'lut', 'mar', 'kwi', 'maj', 'cze', 'lip', 'sie', 'wrz', 'paź', 'lis', 'gru'];
function fmtDate(iso) { const [y, m, d] = iso.split('-'); return `${d}.${m}.${y}`; }
function monthLabel(ym) { const [y, m] = ym.split('-'); return `${MONTHS[+m - 1]} ${y}`; }
function num(v) {
  if (v == null) return NaN;
  const s = String(v).trim().replace(/\s/g, '').replace(',', '.');
  return s === '' ? NaN : Number(s);
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ================= Obliczenia ================= */

// Spalanie liczone metodą "od pełnego do pełnego".
function segments(fuelings) {
  const out = [];
  let lastFull = null, liters = 0, cost = 0, broken = false;
  for (const f of fuelings) {
    if (!lastFull) { if (f.full) lastFull = f; continue; }
    liters += f.liters; cost += f.total;
    if (f.missed) broken = true;
    if (f.full) {
      const dist = f.odo - lastFull.odo;
      if (!broken && dist > 0) out.push({ endId: f.id, date: f.date, dist, liters, cost, cons: liters / dist * 100 });
      lastFull = f; liters = 0; cost = 0; broken = false;
    }
  }
  return out;
}

function periodStart(period) {
  const d = new Date();
  if (period === 'year') return d.getFullYear() + '-01-01';
  if (period === '12m') { d.setFullYear(d.getFullYear() - 1); return d.toISOString().slice(0, 10); }
  return '0000-00-00';
}

function computeStats(vid, period) {
  const all = vehicleFuelings(vid);
  const from = periodStart(period);
  const fs = all.filter(f => f.date >= from);
  const segs = segments(all).filter(s => s.date >= from);
  const costs = vehicleCosts(vid).filter(c => c.date >= from);

  const segL = segs.reduce((a, s) => a + s.liters, 0);
  const segD = segs.reduce((a, s) => a + s.dist, 0);
  const fuelCost = fs.reduce((a, f) => a + f.total, 0);
  const liters = fs.reduce((a, f) => a + f.liters, 0);
  const otherCost = costs.reduce((a, c) => a + c.amount, 0);

  // Dystans w okresie: od ostatniego tankowania przed okresem (jeśli jest) do ostatniego w okresie.
  let km = null, costForKm = 0;
  if (fs.length) {
    const firstIdx = all.indexOf(fs[0]);
    const startF = firstIdx > 0 ? all[firstIdx - 1] : fs[0];
    km = fs[fs.length - 1].odo - startF.odo;
    // Paliwo zatankowane przy pierwszym punkcie odniesienia nie było zużyte w tym dystansie.
    costForKm = fs.reduce((a, f) => a + (f === startF ? 0 : f.total), 0);
  }

  return {
    count: fs.length,
    avgCons: segD > 0 ? segL / segD * 100 : null,
    lastCons: segs.length ? segs[segs.length - 1].cons : null,
    fuelCost, otherCost, liters, km,
    avgPrice: liters > 0 ? fuelCost / liters : null,
    costPerKm: km > 0 ? costForKm / km : null,
    totalPerKm: km > 0 ? (costForKm + otherCost) / km : null,
    segs, fs, costs,
  };
}

/* ================= Render ================= */

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');

function render() {
  const v = activeVehicle();
  if (v && db.activeVehicle !== v.id) { db.activeVehicle = v.id; save(); }
  $('#vehicleName').textContent = v ? v.name : 'Dodaj pojazd';
  if (state.tab === 'lease' && !(v && v.lease)) state.tab = 'log';
  $('#leaseTab').classList.toggle('hidden', !(v && v.lease));
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.tab === state.tab));
  $('#fab').classList.toggle('hidden', state.tab !== 'log' && state.tab !== 'costs');
  renderBackupBanner();

  if (!v && state.tab !== 'more') return renderWelcome();
  if (state.tab === 'log') renderLog(v);
  else if (state.tab === 'stats') renderStats(v);
  else if (state.tab === 'costs') renderCosts(v);
  else if (state.tab === 'lease') renderLease(v);
  else renderMore();
  window.scrollTo(0, 0);
}

function renderWelcome() {
  view.innerHTML = `
    <div class="empty">
      <div class="big">🚗</div>
      <p><b>Witaj w Pit Stopie</b></p>
      <p>Zacznij od dodania pojazdu albo zaimportuj dane z Fuelio.</p>
    </div>
    <div class="actions" style="flex-direction:column">
      <button class="btn" id="wAdd">Dodaj pojazd</button>
      <button class="btn secondary" id="wImport">Import z Fuelio (CSV) lub z kopii</button>
    </div>`;
  $('#wAdd').onclick = () => openVehicleForm();
  $('#wImport').onclick = () => $('#fileInput').click();
}

function renderLog(v) {
  const fs = vehicleFuelings(v.id);
  if (!fs.length) {
    view.innerHTML = `<div class="empty"><div class="big">⛽</div><p>Brak tankowań.<br>Dodaj pierwsze przyciskiem ＋</p></div>`;
    return;
  }
  const segByEnd = new Map(segments(fs).map(s => [s.endId, s]));
  const rows = [];
  let lastMonth = null;
  for (let i = fs.length - 1; i >= 0; i--) {
    const f = fs[i], prev = fs[i - 1];
    const ym = f.date.slice(0, 7);
    if (ym !== lastMonth) { rows.push(`<div class="month-head">${monthLabel(ym)}</div>`); lastMonth = ym; }
    const seg = segByEnd.get(f.id);
    const dist = prev ? f.odo - prev.odo : null;
    const tags = (f.full ? '<span class="tag full">do pełna</span>' : '') + (f.missed ? '<span class="tag warn">pominięte wcześniej</span>' : '');
    rows.push(`
      <div class="card entry" data-id="${f.id}">
        <div class="date">${fmtDate(f.date)}${tags}</div>
        <div class="amount">${fmt(f.total)} zł</div>
        <div class="sub">${fmtKm(f.odo)} km${dist != null ? ` · +${fmtKm(dist)} km` : ''}</div>
        <div class="sub right">${fmt(f.liters)} l × ${fmt(f.price, 2)} zł</div>
        ${seg ? `<div class="sub">Spalanie: <b style="color:var(--text)">${fmt(seg.cons)} l/100 km</b></div>` : ''}
      </div>`);
  }
  view.innerHTML = rows.join('');
  view.querySelectorAll('.entry').forEach(el => el.onclick = () => openFuelingForm(db.fuelings.find(f => f.id === el.dataset.id)));
}

const PERIODS = [['years', 'Lata'], ['all', 'Całość'], ['12m', '12 mies.'], ['year', 'Ten rok']];
const periodSeg = () => `<div class="seg">${PERIODS.map(([k, l]) => `<button data-p="${k}" class="${state.period === k ? 'active' : ''}">${l}</button>`).join('')}</div>`;

function renderStats(v) {
  if (state.period === 'years') return renderYears(v);
  const s = computeStats(v.id, state.period);
  view.innerHTML = `
    ${periodSeg()}
    <div class="kpis">
      ${kpi('Średnie spalanie', fmt(s.avgCons), 'l/100 km')}
      ${kpi('Ostatnie spalanie', fmt(s.lastCons), 'l/100 km')}
      ${kpi('Koszt paliwa na km', fmt(s.costPerKm), 'zł/km')}
      ${kpi('Wszystkie koszty na km', fmt(s.totalPerKm), 'zł/km')}
      ${kpi('Wydane na paliwo', fmt(s.fuelCost, 0), 'zł')}
      ${kpi('Inne koszty', fmt(s.otherCost, 0), 'zł')}
      ${kpi('Przejechane', fmtKm(s.km), 'km')}
      ${kpi('Średnia cena litra', fmt(s.avgPrice), 'zł')}
      ${kpi('Zatankowano', fmt(s.liters, 0), 'l')}
      ${kpi('Tankowań', String(s.count), '')}
    </div>
    <div class="card chart"><div class="chart-title">Spalanie (l/100 km)</div>${lineChart(s.segs.map(x => ({ x: x.date, y: x.cons })), 'var(--chart1)')}</div>
    <div class="card chart"><div class="chart-title">Wydatki miesięcznie (zł)</div>${monthlyChart(s.fs, s.costs)}</div>
    <div class="card chart"><div class="chart-title">Cena litra (zł)</div>${lineChart(s.fs.map(f => ({ x: f.date, y: f.price })), 'var(--chart2)')}</div>
    <p class="note">Spalanie liczę od jednego tankowania do pełna do następnego. Tankowania niepełne doliczam do najbliższego pełnego. Odcinki z zaznaczonym „pominiętym tankowaniem” pomijam.</p>`;
  view.querySelectorAll('.seg button').forEach(b => b.onclick = () => { state.period = b.dataset.p; render(); });
}
/* ---- Podsumowanie roczne ---- */

const DAY = 864e5;
const dms = (iso) => Date.parse(iso + 'T00:00:00');

// Przebieg w danym dniu: interpolacja liniowa między tankowaniami.
function odoAt(fs, iso) {
  const t = dms(iso);
  let before = null, after = null;
  for (const f of fs) {
    if (dms(f.date) <= t) { if (!before || dms(f.date) >= dms(before.date)) before = f; }
    if (dms(f.date) >= t) { if (!after || dms(f.date) < dms(after.date)) after = f; }
  }
  if (!before || !after) return null;
  const t1 = dms(before.date), t2 = dms(after.date);
  if (t2 === t1) return before.odo;
  return before.odo + (after.odo - before.odo) * (t - t1) / (t2 - t1);
}

// Odczyty licznika: tankowania + koszty z przebiegiem. Koszt, którego przebieg nie mieści się
// między sąsiednimi tankowaniami (literówka), jest pomijany.
function odoReads(fs, cs) {
  const byDate = [...fs].sort((a, b) => a.date.localeCompare(b.date) || a.odo - b.odo);
  const extra = cs.filter(c => c.odo > 0).filter(c => {
    let before = null, after = null;
    // Ten sam dzień nie rozstrzyga kolejności (brak godziny), więc porównujemy z dniami sąsiednimi.
    for (const f of byDate) { if (f.date < c.date) before = f; else if (f.date > c.date) { after = f; break; } }
    return (!before || c.odo >= before.odo) && (!after || c.odo <= after.odo);
  }).map(c => ({ date: c.date, odo: c.odo }));
  return [...byDate.map(f => ({ date: f.date, odo: f.odo })), ...extra]
    .sort((a, b) => a.date.localeCompare(b.date) || a.odo - b.odo);
}

// Czy przebieg pasuje do tankowań przed i po tej dacie. Zwraca treść ostrzeżenia albo null.
// sameDay: tankowanie z tego samego dnia też liczy się jako „przed” (kolejne tankowanie tego dnia).
function odoConflict(vid, date, odo, excludeId, sameDay) {
  const fs = vehicleFuelings(vid).filter(x => x.id !== excludeId);
  const before = fs.filter(x => sameDay ? x.date <= date : x.date < date).reduce((m, x) => (!m || x.odo > m.odo ? x : m), null);
  const after = fs.filter(x => x.date > date).reduce((m, x) => (!m || x.odo < m.odo ? x : m), null);
  if (before && odo < before.odo) return `Przebieg ${fmtKm(odo)} km jest mniejszy niż przy tankowaniu ${fmtDate(before.date)} (${fmtKm(before.odo)} km). Zapisać mimo to?`;
  if (after && odo > after.odo) return `Przebieg ${fmtKm(odo)} km jest większy niż przy tankowaniu ${fmtDate(after.date)} (${fmtKm(after.odo)} km). Zapisać mimo to?`;
  return null;
}

function yearSummaries(vid) {
  const fs = vehicleFuelings(vid);
  const cs = vehicleCosts(vid);
  if (!fs.length) return [];
  const reads = odoReads(fs, cs);
  const segs = segments(fs);
  const firstY = +fs.map(f => f.date).sort()[0].slice(0, 4);
  const lastY = new Date().getFullYear();
  const out = [];
  for (let y = lastY; y >= firstY; y--) {
    const start = `${y}-01-01`, end = `${y + 1}-01-01`;
    const inY = fs.filter(f => f.date >= start && f.date < end).sort((a, b) => a.date.localeCompare(b.date) || a.odo - b.odo);
    const costsY = cs.filter(c => c.date >= start && c.date < end);
    const rY = reads.filter(r => r.date >= start && r.date < end);
    let odoStart = odoAt(reads, start), odoEnd = odoAt(reads, end);
    let fromDate = start, toDate = end, partial = false;
    if (odoStart == null && rY.length) { odoStart = rY[0].odo; fromDate = rY[0].date; partial = true; }
    if (odoEnd == null && rY.length) { odoEnd = rY[rY.length - 1].odo; toDate = rY[rY.length - 1].date; partial = true; }
    const km = (odoStart != null && odoEnd != null) ? Math.max(0, odoEnd - odoStart) : null;
    const sy = segs.filter(s => s.date >= start && s.date < end);
    const sL = sy.reduce((a, s) => a + s.liters, 0), sD = sy.reduce((a, s) => a + s.dist, 0);
    const fuelCost = inY.reduce((a, f) => a + f.total, 0);
    const otherCost = costsY.reduce((a, c) => a + c.amount, 0);
    // Prognoza dla bieżącego roku: tempo z okresu, dla którego znamy przebieg.
    let forecast = null;
    const covered = (dms(toDate) - dms(fromDate)) / DAY;
    if (y === lastY && km != null && covered >= 30) {
      const daysInYear = (dms(end) - dms(start)) / DAY;
      forecast = km / covered * daysInYear;
    }
    if (!inY.length && !costsY.length && km == null) continue;
    out.push({
      year: y, km, partial, fromDate, toDate, forecast,
      liters: inY.reduce((a, f) => a + f.liters, 0),
      fuelCost, otherCost, count: inY.length,
      avgCons: sD > 0 ? sL / sD * 100 : null,
      costPerKm: km > 0 ? (fuelCost + otherCost) / km : null,
    });
  }
  return out;
}

function renderYears(v) {
  const ys = yearSummaries(v.id);
  if (!ys.length) {
    view.innerHTML = periodSeg() + `<div class="empty"><div class="big">📅</div><p>Dodaj kilka tankowań, a pokażę przebieg rok po roku.</p></div>`;
    view.querySelectorAll('.seg button').forEach(b => b.onclick = () => { state.period = b.dataset.p; render(); });
    return;
  }
  const cur = ys[0];
  const full = ys.filter(y => !y.partial && y.km != null && y.year !== new Date().getFullYear());
  const avgKm = full.length ? full.reduce((a, y) => a + y.km, 0) / full.length : null;
  const chartYs = ys.slice(0, 8).reverse();
  view.innerHTML = `
    ${periodSeg()}
    ${cur.year === new Date().getFullYear() ? `
    <div class="kpis">
      ${kpi(`Przejechane w ${cur.year}`, fmtKm(cur.km), 'km')}
      ${kpi('Prognoza na cały rok', cur.forecast != null ? '≈ ' + fmtKm(Math.round(cur.forecast / 100) * 100) : '—', 'km')}
      ${kpi(`Wydane w ${cur.year}`, fmt(cur.fuelCost + cur.otherCost, 0), 'zł')}
      ${kpi('Średnio rocznie', fmtKm(avgKm), avgKm != null ? 'km' : '')}
    </div>` : ''}
    <div class="card chart"><div class="chart-title">Przebieg roczny (km)</div>${yearBars(chartYs)}</div>
    ${ys.map(y => `
      <div class="card">
        <div class="year-head"><b>${y.year}</b><span class="year-km">${fmtKm(y.km)} km</span></div>
        ${y.partial ? `<div class="hint">Dane od ${fmtDate(y.fromDate)} do ${y.toDate.endsWith('-01-01') ? '31.12.' + y.year : fmtDate(y.toDate)}, nie za cały rok</div>` : ''}
        <div class="year-grid">
          <span>Paliwo</span><b>${fmt(y.fuelCost, 0)} zł</b>
          <span>Inne koszty</span><b>${fmt(y.otherCost, 0)} zł</b>
          <span>Razem</span><b>${fmt(y.fuelCost + y.otherCost, 0)} zł</b>
          <span>Koszt na km</span><b>${fmt(y.costPerKm)} zł</b>
          <span>Średnie spalanie</span><b>${fmt(y.avgCons)} l/100 km</b>
          <span>Tankowań / litrów</span><b>${y.count} / ${fmt(y.liters, 0)} l</b>
        </div>
      </div>`).join('')}
    <p class="note">Przebieg na 1 stycznia wyliczam z tankowań przed i po tej dacie. Prognozę na bieżący rok liczę z dotychczasowego tempa jazdy.</p>`;
  view.querySelectorAll('.seg button').forEach(b => b.onclick = () => { state.period = b.dataset.p; render(); });
}

function yearBars(ys) {
  const W = 340, H = 170, L = 40, R = 4, T = 16, B = 22;
  const vals = ys.map(y => y.km || 0);
  const fc = ys.map(y => y.forecast || 0);
  const max = Math.max(...vals, ...fc, 1);
  const bw = (W - L - R) / ys.length;
  const Y = v => T + (H - T - B) * (1 - v / max);
  return `<svg viewBox="0 0 ${W} ${H}" role="img">
    ${[max / 2, max].map(t => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${L - 4}" y="${Y(t) + 4}" text-anchor="end">${fmtKm(Math.round(t / 1000))} tys.</text>`).join('')}
    ${ys.map((y, i) => {
      const x = L + i * bw + bw * 0.18, w = bw * 0.64, v = y.km || 0;
      const f = y.forecast && y.forecast > v ? `<rect x="${x}" y="${Y(y.forecast)}" width="${w}" height="${Y(v) - Y(y.forecast)}" rx="2" fill="none" stroke="var(--chart1)" stroke-dasharray="3 3"/>` : '';
      return `${f}<rect x="${x}" y="${Y(v)}" width="${w}" height="${H - B - Y(v)}" rx="2" fill="var(--chart1)" opacity="${y.partial && !y.forecast ? .5 : 1}"/>
        <text x="${x + w / 2}" y="${Y(Math.max(v, y.forecast || 0)) - 4}" text-anchor="middle">${fmtKm(Math.round(v / 100) / 10)}k</text>
        <text x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${y.year}</text>`;
    }).join('')}
  </svg>
  <div class="note" style="margin:6px 0 0">Przerywana ramka: prognoza na koniec roku.</div>`;
}

/* ---- Limit kilometrów (wynajem / leasing) ---- */

function addMonths(iso, m) {
  const [y, mo, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, mo - 1 + m, d));
  return dt.toISOString().slice(0, 10);
}

function leaseStatus(v) {
  const L = v && v.lease;
  if (!L) return null;
  const end = addMonths(L.start, L.months);
  const totalDays = (dms(end) - dms(L.start)) / DAY;
  // Ostatni znany odczyt licznika (tankowanie albo koszt z przebiegiem) od początku umowy.
  const reads = [
    ...db.fuelings.filter(f => f.vid === v.id).map(f => ({ date: f.date, odo: f.odo })),
    ...db.costs.filter(c => c.vid === v.id && c.odo > 0).map(c => ({ date: c.date, odo: c.odo })),
  ].filter(r => r.date >= L.start).sort((a, b) => a.date.localeCompare(b.date) || a.odo - b.odo);
  const last = reads[reads.length - 1];
  const asOf = last ? last.date : L.start;
  const driven = last ? Math.max(0, last.odo - L.startOdo) : 0;
  const elapsed = Math.min(totalDays, Math.max(0, (dms(asOf) - dms(L.start)) / DAY));
  const allowed = L.limit * elapsed / totalDays;          // ile "wolno" było przejechać do dnia odczytu
  const forecast = elapsed >= 14 ? driven / elapsed * totalDays : null;
  const daysLeft = Math.max(0, (dms(end) - dms(today())) / DAY);
  const remaining = L.limit - driven;
  return {
    ...L, end, totalDays, asOf, driven, allowed, forecast, daysLeft, remaining,
    margin: allowed - driven,                               // >0: zapas, <0: nad tempem
    perMonth: daysLeft > 0 ? remaining / (daysLeft / 30.44) : null,
    limitPerMonth: L.limit / L.months,
    overCost: forecast != null && forecast > L.limit && L.overRate ? (forecast - L.limit) * L.overRate : null,
    ended: dms(today()) >= dms(end),
  };
}

function leaseCard(v) {
  const s = leaseStatus(v);
  if (!s) return '';
  const pct = Math.min(100, s.driven / s.limit * 100);
  const mark = Math.min(100, s.allowed / s.limit * 100);
  const ok = s.margin >= 0;
  const fcOver = s.forecast != null && s.forecast > s.limit;
  return `
    <div class="card lease ${ok ? '' : 'over'}">
      <div class="year-head"><b>Limit kilometrów</b><span class="year-km">${fmtKm(s.driven)} <span class="unit">/ ${fmtKm(s.limit)} km</span></span></div>
      <div class="bar"><div class="fill" style="width:${pct}%"></div><div class="mark" style="left:${mark}%" title="Gdzie powinieneś być"></div></div>
      <div class="lease-status">${s.driven === 0 && s.asOf === s.start
        ? 'Brak odczytów licznika od początku umowy.'
        : ok ? `✅ Zapas <b>${fmtKm(s.margin)} km</b> względem równego tempa`
             : `⚠️ <b>${fmtKm(-s.margin)} km ponad</b> równe tempo`}</div>
      <div class="year-grid">
        <span>Prognoza na koniec umowy</span><b style="${fcOver ? 'color:var(--danger)' : ''}">${s.forecast != null ? '≈ ' + fmtKm(Math.round(s.forecast / 100) * 100) + ' km' : '—'}</b>
        ${s.overCost ? `<span>Szacowana dopłata</span><b style="color:var(--danger)">≈ ${fmt(s.overCost, 0)} zł</b>` : ''}
        <span>Zostało do limitu</span><b>${fmtKm(s.remaining)} km</b>
        ${s.ended ? '' : `<span>Możesz jeździć</span><b>${s.perMonth != null ? fmtKm(Math.max(0, s.perMonth)) + ' km/mies.' : '—'}</b>`}
        <span>Limit to średnio</span><b>${fmtKm(s.limitPerMonth)} km/mies.</b>
        <span>Koniec umowy</span><b>${fmtDate(s.end)}${s.ended ? '' : ` (${Math.ceil(s.daysLeft)} dni)`}</b>
      </div>
      <div class="hint" style="margin-top:6px">Stan na ${fmtDate(s.asOf)} (ostatni odczyt licznika). Kreska na pasku: ile km wypadało przejechać do tego dnia przy równym tempie.</div>
    </div>`;
}

/* ---- Zakładka Limit ---- */

function leaseReads(v) {
  const L = v.lease;
  return [
    { date: L.start, odo: L.startOdo },
    ...db.fuelings.filter(f => f.vid === v.id).map(f => ({ date: f.date, odo: f.odo })),
    ...db.costs.filter(c => c.vid === v.id && c.odo > 0).map(c => ({ date: c.date, odo: c.odo })),
  ].filter(r => r.date >= L.start).sort((a, b) => a.date.localeCompare(b.date) || a.odo - b.odo);
}

// Km w każdym miesiącu umowy (licznik na granicy miesięcy wyliczany z sąsiednich odczytów).
function leaseMonths(v, s) {
  const reads = leaseReads(v);
  const out = [];
  for (let i = 0; i < v.lease.months; i++) {
    const from = addMonths(s.start, i), to = addMonths(s.start, i + 1);
    if (from > s.asOf) break;
    const a = odoAt(reads, from);
    const b = to <= s.asOf ? odoAt(reads, to) : reads[reads.length - 1].odo;
    out.push({ from, km: a != null && b != null ? Math.max(0, b - a) : 0, partial: to > s.asOf });
  }
  return out;
}

function renderLease(v) {
  const s = leaseStatus(v);
  const months = leaseMonths(v, s);
  const daysFromRead = Math.max(0, (dms(s.end) - dms(s.asOf)) / DAY);
  const elapsed = (dms(s.asOf) - dms(s.start)) / DAY;

  // Scenariusze: różne tempo jazdy od ostatniego odczytu do końca umowy.
  const scen = [];
  if (elapsed >= 14) scen.push(['Dotychczasowe tempo', s.driven / elapsed]);
  const full = months.filter(m => !m.partial).slice(-3);
  if (full.length === 3) scen.push(['Ostatnie 3 miesiące', full.reduce((a, m) => a + m.km, 0) / ((dms(addMonths(full[2].from, 1)) - dms(full[0].from)) / DAY)]);
  scen.push(['Średnia z limitu', s.limit / s.totalDays]);
  [1500, 2000, 2500].forEach(km => scen.push([`Gdybym jeździł`, km / 30.44]));
  const scenRows = scen.map(([label, perDay]) => {
    const endKm = s.driven + perDay * daysFromRead;
    const over = endKm - s.limit;
    return `<span>${label}<br><small>${fmtKm(perDay * 30.44)} km/mies.</small></span>
      <b>≈ ${fmtKm(Math.round(endKm / 100) * 100)} km</b>
      <b style="color:${over > 0 ? 'var(--danger)' : 'var(--ok)'}">${over > 0 ? '+' + fmtKm(over) + ' km' + (s.overRate ? `<br><small>≈ ${fmt(over * s.overRate, 0)} zł</small>` : '') : 'w limicie'}</b>`;
  }).join('');

  view.innerHTML = `
    ${leaseCard(v)}
    <div class="card chart"><div class="chart-title">Przebieg od początku umowy</div>${leaseCumChart(v, s)}</div>
    <div class="card chart"><div class="chart-title">Kilometry w kolejnych miesiącach</div>${leaseMonthChart(months, s.limitPerMonth)}</div>
    <div class="card">
      <div class="chart-title">Co jeśli… (koniec umowy ${fmtDate(s.end)})</div>
      <div class="scen">
        <span class="h">Tempo</span><span class="h r">Na koniec</span><span class="h r">Ponad limit</span>
        ${scenRows}
      </div>
      ${s.overRate ? '' : '<div class="hint" style="margin-top:8px">Wpisz opłatę za km ponad limit w ustawieniach pojazdu (Więcej), a policzę też dopłatę w złotych.</div>'}
    </div>`;
}

function leaseCumChart(v, s) {
  const reads = leaseReads(v);
  const W = 340, H = 180, L = 40, R = 8, T = 10, B = 22;
  const max = Math.max(s.limit, s.forecast || 0, s.driven) * 1.05;
  const X = iso => L + (W - L - R) * Math.min(1, (dms(iso) - dms(s.start)) / DAY / s.totalDays);
  const Y = km => T + (H - T - B) * (1 - km / max);
  const path = reads.map((r, i) => `${i ? 'L' : 'M'}${X(r.date).toFixed(1)},${Y(Math.max(0, r.odo - s.startOdo)).toFixed(1)}`).join('');
  const lx = X(s.asOf), ly = Y(s.driven);
  return `<svg viewBox="0 0 ${W} ${H}" role="img">
    ${[s.limit / 2, s.limit].map(t => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${L - 4}" y="${Y(t) + 4}" text-anchor="end">${fmtKm(t / 1000)} tys.</text>`).join('')}
    <line x1="${L}" y1="${Y(0)}" x2="${W - R}" y2="${Y(s.limit)}" stroke="var(--muted)" stroke-dasharray="4 3"/>
    ${s.forecast != null ? `<line x1="${lx}" y1="${ly}" x2="${W - R}" y2="${Y(s.forecast)}" stroke="${s.forecast > s.limit ? 'var(--danger)' : 'var(--ok)'}" stroke-dasharray="2 3" stroke-width="2"/>` : ''}
    <path d="${path}" fill="none" stroke="var(--chart1)" stroke-width="2.5" stroke-linejoin="round"/>
    <circle cx="${lx}" cy="${ly}" r="3.5" fill="var(--chart1)"/>
    <text x="${L}" y="${H - 5}">${fmtDate(s.start)}</text>
    <text x="${W - R}" y="${H - 5}" text-anchor="end">${fmtDate(s.end)}</text>
  </svg>
  <div class="note" style="margin:6px 0 0"><span style="color:var(--chart1)">━</span> Twój przebieg &nbsp; <span style="color:var(--muted)">┅</span> równe tempo do limitu &nbsp; <span style="color:var(--chart1)">┄</span> prognoza</div>`;
}

function leaseMonthChart(months, perMonth) {
  if (!months.length || months.every(m => !m.km)) return `<p class="note">Wykres pojawi się po pierwszych tankowaniach.</p>`;
  const shown = months.slice(-12);
  const W = 340, H = 170, L = 40, R = 4, T = 14, B = 22;
  const max = Math.max(perMonth * 1.3, ...shown.map(m => m.km));
  const bw = (W - L - R) / Math.max(shown.length, 6);
  const Y = v => T + (H - T - B) * (1 - v / max);
  return `<svg viewBox="0 0 ${W} ${H}" role="img">
    ${shown.map((m, i) => {
      const x = L + i * bw + bw * 0.18, w = bw * 0.64;
      const over = m.km > perMonth;
      return `<rect x="${x}" y="${Y(m.km)}" width="${w}" height="${H - B - Y(m.km)}" rx="2" fill="${over ? 'var(--danger)' : 'var(--ok)'}" opacity="${m.partial ? .45 : 1}"/>
        <text x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${MONTHS_SHORT[+m.from.slice(5, 7) - 1]}</text>`;
    }).join('')}
    <line x1="${L}" x2="${W - R}" y1="${Y(perMonth)}" y2="${Y(perMonth)}" stroke="var(--text)" stroke-dasharray="4 3"/>
    <text x="${L - 4}" y="${Y(perMonth) + 4}" text-anchor="end" style="fill:var(--text)">${fmtKm(perMonth)}</text>
  </svg>
  <div class="note" style="margin:6px 0 0">Linia przerywana to średni limit na miesiąc. Czerwony słupek oznacza miesiąc ponad limit. Bieżący miesiąc jest bledszy, bo jeszcze trwa.</div>`;
}

const kpi = (label, value, unit) => `<div class="kpi"><div class="label">${label}</div><div class="value">${value}<span class="unit">${unit}</span></div></div>`;

function lineChart(points, color) {
  if (points.length < 2) return `<p class="note">Za mało danych na wykres.</p>`;
  const W = 340, H = 160, L = 34, R = 8, T = 10, B = 22;
  const ys = points.map(p => p.y);
  let min = Math.min(...ys), max = Math.max(...ys);
  if (max - min < 0.5) { min -= 0.5; max += 0.5; }
  const padY = (max - min) * 0.1; min -= padY; max += padY;
  const X = i => L + (W - L - R) * (points.length === 1 ? 0.5 : i / (points.length - 1));
  const Y = y => T + (H - T - B) * (1 - (y - min) / (max - min));
  const ticks = [min + (max - min) * 0.1, (min + max) / 2, max - (max - min) * 0.1];
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(p.y).toFixed(1)}`).join('');
  const first = points[0].x, last = points[points.length - 1].x;
  const avg = ys.reduce((a, b) => a + b, 0) / ys.length;
  return `<svg viewBox="0 0 ${W} ${H}" role="img">
    ${ticks.map(t => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${L - 4}" y="${Y(t) + 4}" text-anchor="end">${fmt(t, 1)}</text>`).join('')}
    <line x1="${L}" x2="${W - R}" y1="${Y(avg)}" y2="${Y(avg)}" stroke="${color}" stroke-dasharray="3 3" opacity=".5"/>
    <path d="${path}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>
    ${points.length <= 40 ? points.map((p, i) => `<circle cx="${X(i)}" cy="${Y(p.y)}" r="2.5" fill="${color}"/>`).join('') : ''}
    <text x="${L}" y="${H - 5}">${fmtDate(first)}</text>
    <text x="${W - R}" y="${H - 5}" text-anchor="end">${fmtDate(last)}</text>
  </svg>`;
}

function monthlyChart(fs, costs) {
  const m = new Map();
  const add = (ym, k, v) => { if (!m.has(ym)) m.set(ym, { fuel: 0, other: 0 }); m.get(ym)[k] += v; };
  fs.forEach(f => add(f.date.slice(0, 7), 'fuel', f.total));
  costs.forEach(c => add(c.date.slice(0, 7), 'other', c.amount));
  if (!m.size) return `<p class="note">Brak danych.</p>`;
  // Uzupełnij brakujące miesiące, pokaż maks. 12 ostatnich.
  const keys = [...m.keys()].sort();
  const months = [];
  let [y, mo] = keys[0].split('-').map(Number);
  const [ly, lm] = keys[keys.length - 1].split('-').map(Number);
  while (y < ly || (y === ly && mo <= lm)) { months.push(`${y}-${pad(mo)}`); mo++; if (mo > 12) { mo = 1; y++; } }
  const shown = months.slice(-12);
  const data = shown.map(k => m.get(k) || { fuel: 0, other: 0 });
  const W = 340, H = 170, L = 34, R = 4, T = 10, B = 22;
  const max = Math.max(...data.map(d => d.fuel + d.other), 1);
  const bw = (W - L - R) / shown.length;
  const Y = v => T + (H - T - B) * (1 - v / max);
  const ticks = [max / 2, max];
  return `<svg viewBox="0 0 ${W} ${H}" role="img">
    ${ticks.map(t => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${L - 4}" y="${Y(t) + 4}" text-anchor="end">${fmt(t, 0)}</text>`).join('')}
    ${data.map((d, i) => {
      const x = L + i * bw + bw * 0.15, w = bw * 0.7;
      const yf = Y(d.fuel), yo = Y(d.fuel + d.other);
      return `<rect x="${x}" y="${yf}" width="${w}" height="${H - B - yf}" rx="2" fill="var(--chart1)"/>
              ${d.other ? `<rect x="${x}" y="${yo}" width="${w}" height="${yf - yo}" rx="2" fill="var(--chart2)"/>` : ''}
              <text x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${MONTHS_SHORT[+shown[i].slice(5) - 1]}</text>`;
    }).join('')}
  </svg>
  <div class="note" style="margin:6px 0 0"><span style="color:var(--chart1)">■</span> paliwo &nbsp; <span style="color:var(--chart2)">■</span> inne koszty</div>`;
}

function renderCosts(v) {
  const cs = vehicleCosts(v.id);
  if (!cs.length) {
    view.innerHTML = `<div class="empty"><div class="big">🔧</div><p>Brak kosztów.<br>Serwis, opony, naprawy… dodaj przyciskiem ＋</p></div>`;
    return;
  }
  const rows = [];
  let lastMonth = null;
  for (const c of cs) {
    const ym = c.date.slice(0, 7);
    if (ym !== lastMonth) { rows.push(`<div class="month-head">${monthLabel(ym)}</div>`); lastMonth = ym; }
    rows.push(`
      <div class="card entry" data-id="${c.id}">
        <div class="date">${esc(costLabel(c))}</div>
        <div class="amount">${c.amount ? fmt(c.amount) + ' zł' : '<span class="sub">bez kosztu</span>'}</div>
        <div class="sub">${fmtDate(c.date)}${c.odo ? ` · ${fmtKm(c.odo)} km` : ''}</div>
        <div class="sub right"></div>
        ${c.note ? `<div class="sub cnote">${esc(c.note)}</div>` : ''}
      </div>`);
  }
  view.innerHTML = rows.join('');
  view.querySelectorAll('.entry').forEach(el => el.onclick = () => openCostForm(db.costs.find(c => c.id === el.dataset.id)));
}

function renderMore() {
  const last = db.lastBackup ? fmtDate(db.lastBackup.slice(0, 10)) : 'nigdy';
  view.innerHTML = `
    <div class="section-title">Pojazdy</div>
    ${db.vehicles.map(v => `<button class="list-btn" data-vid="${v.id}"><span>${esc(v.name)}<span class="sub">${esc(v.fuel || '')}${v.plate ? ' · ' + esc(v.plate) : ''}</span></span><span>›</span></button>`).join('')}
    <button class="list-btn" id="addVehicle"><span>＋ Dodaj pojazd</span></button>

    <div class="section-title">Kopia zapasowa</div>
    <button class="list-btn" id="doBackup"><span>Zrób kopię (np. na Dysk Google)<span class="sub">Ostatnia kopia: ${last}</span></span><span>⤴</span></button>
    <button class="list-btn" id="doRestore"><span>Przywróć z kopii / import z Fuelio<span class="sub">Plik kopii Pit Stopa (.txt/.json) albo .csv z Fuelio</span></span><span>⤵</span></button>
    <p class="note">Dane są zapisane tylko w tym telefonie. „Zrób kopię” otwiera okno udostępniania: wybierz Dysk Google. Aby przywrócić dane, wybierz ten plik z Dysku w oknie wyboru plików.</p>

    <div class="section-title">Inne</div>
    <button class="list-btn" id="wipe"><span style="color:var(--danger)">Usuń wszystkie dane</span></button>
    <p class="note">Pit Stop · wersja 1.4.14</p>`;
  view.querySelectorAll('[data-vid]').forEach(b => b.onclick = () => openVehicleForm(db.vehicles.find(v => v.id === b.dataset.vid)));
  $('#addVehicle').onclick = () => openVehicleForm();
  $('#doBackup').onclick = doBackup;
  $('#doRestore').onclick = () => $('#fileInput').click();
  $('#wipe').onclick = () => {
    if (!confirm('Na pewno usunąć wszystkie dane z tego telefonu? Tego nie da się cofnąć.')) return;
    if (!confirm('Ostatnie potwierdzenie: usunąć wszystko?')) return;
    db = emptyDb(); save(); render(); toast('Usunięto dane');
  };
}

function renderBackupBanner() {
  const has = db.fuelings.length + db.costs.length > 0;
  const days = db.lastBackup ? (Date.now() - new Date(db.lastBackup)) / 864e5 : Infinity;
  const changes = db.changesSinceBackup || 0;
  const show = has && (days > BACKUP_REMIND_DAYS || changes >= BACKUP_REMIND_CHANGES);
  $('#backupBanner').classList.toggle('hidden', !show);
  if (show) $('#backupBannerText').textContent = !db.lastBackup ? 'Nie masz jeszcze kopii zapasowej.'
    : changes >= BACKUP_REMIND_CHANGES ? `${changes} zmian od ostatniej kopii.`
    : `Ostatnia kopia ${Math.floor(days)} dni temu.`;
}

/* ================= Formularze ================= */

// Otwarte okno dodaje wpis do historii, żeby systemowe „Wstecz” zamykało okno, a nie aplikację.
let sheetInHistory = false;
function openSheet(html, onMount) {
  $('#sheetBody').innerHTML = html;
  $('#sheet').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  if (!sheetInHistory) { history.pushState({ sheet: true }, ''); sheetInHistory = true; }
  onMount && onMount($('#sheetBody'));
}
function hideSheet() {
  $('#sheet').classList.add('hidden');
  document.body.style.overflow = '';
}
function closeSheet() {
  hideSheet();
  if (sheetInHistory) { sheetInHistory = false; history.back(); }
}
window.addEventListener('popstate', () => { if (sheetInHistory) { sheetInHistory = false; hideSheet(); } });
$('.sheet-backdrop').onclick = closeSheet;

/* ---- Zgadywanie "do pełna" ----
   Sprawdzone na historii z Fuelio (~92% trafności):
   1) kwota "okrągła" (blisko wielokrotności 50 zł) => raczej tankowanie za kwotę, nie do pełna,
   2) litry muszą wypełnić co najmniej ~80% szacowanego wolnego miejsca w baku
      (spalone od ostatniego pełnego minus dolane w międzyczasie). */
function guessFull(vid, odo, liters, total, excludeId) {
  if (!(liters > 0) || !(total > 0)) return null;
  const r = total % 50;
  const round = Math.min(r, 50 - r) <= 0.7;
  const prev = vehicleFuelings(vid).filter(x => x.id !== excludeId && x.odo < odo);
  let lastFull = null;
  for (let i = prev.length - 1; i >= 0; i--) if (prev[i].full) { lastFull = prev[i]; break; }
  if (!lastFull || !(odo > lastFull.odo)) return !round;
  const segs = segments(prev).slice(-10);
  const sl = segs.reduce((a, x) => a + x.liters, 0), sd = segs.reduce((a, x) => a + x.dist, 0);
  const cons = sd > 0 ? sl / sd * 100 : 6.5;
  const added = prev.filter(x => x.odo > lastFull.odo).reduce((a, x) => a + x.liters, 0);
  const need = (odo - lastFull.odo) * cons / 100 - added;
  // Okrągła kwota zwykle znaczy „nie do pełna” — chyba że litry prawie dokładnie wypełniły bak.
  if (round) return need > 20 && liters >= 0.9 * need;
  return need <= 3 || liters >= 0.8 * need;
}

function openFuelingForm(f) {
  const v = activeVehicle();
  if (!v) return openVehicleForm();
  const fs = vehicleFuelings(v.id);
  const last = fs[fs.length - 1];
  const isNew = !f;
  f = f || { date: today(), full: false, missed: false };
  // Podpowiedzi dla nowego tankowania: początek przewidywanego przebiegu i złotówki ostatniej ceny.
  let odoHint = '', priceHint = '';
  if (isNew && last) {
    const dists = fs.slice(-7).map((x, i, a) => i ? x.odo - a[i - 1].odo : null).filter(d => d > 0).sort((a, b) => a - b);
    const typical = dists.length ? dists[Math.floor(dists.length / 2)] : 0;
    // Przebieg z kosztu wpisanego po ostatnim tankowaniu (np. dolewka oleju tego samego dnia) też się liczy.
    const costOdo = Math.max(0, ...db.costs.filter(c => c.vid === v.id && c.odo > last.odo && c.date >= last.date).map(c => c.odo));
    const predicted = Math.max(last.odo + typical, costOdo);
    if (predicted >= 1000) odoHint = String(Math.floor(predicted / 1000));
    if (last.price > 0) priceHint = Math.floor(last.price) + ',';
  }
  openSheet(`
    <h2>${isNew ? 'Nowe tankowanie' : 'Edytuj tankowanie'}</h2>
    <div class="row">
      <div class="field"><label>Data</label><input type="date" id="fDate" value="${f.date}"></div>
      <div class="field"><label>Przebieg (km)</label><input inputmode="numeric" id="fOdo" value="${f.odo ?? odoHint}" placeholder="${last ? 'ost. ' + fmtKm(last.odo) : ''}"></div>
    </div>
    <div class="row3">
      <div class="field"><label>Litry</label><input inputmode="decimal" id="fLiters" value="${f.liters != null ? fmt(f.liters) : ''}"></div>
      <div class="field"><label>Cena / l</label><input inputmode="decimal" id="fPrice" value="${f.price != null ? fmt(f.price, 2) : priceHint}"></div>
      <div class="field"><label>Kwota (zł)</label><input inputmode="decimal" id="fTotal" value="${f.total != null ? fmt(f.total) : ''}"></div>
    </div>
    <div class="hint" style="margin:-6px 0 8px">Wpisz dwie z trzech wartości, trzecią policzę sam.</div>
    <label class="check"><input type="checkbox" id="fFull" ${f.full ? 'checked' : ''}><span>Do pełna <span id="fFullHint" class="hint" style="display:inline"></span></span></label>
    ${f.missed ? `<label class="check"><input type="checkbox" id="fMissed" checked><span>Pominięte wcześniejsze tankowanie<span class="hint" style="display:block">Odcinek nie wchodzi do spalania</span></span></label>` : ''}
    <div class="field"><label>Notatka</label><input id="fNote" value="${esc(f.note || '')}"></div>
    <div class="actions">
      ${isNew ? '' : '<button class="btn danger" id="fDel">Usuń</button>'}
      <button class="btn secondary" id="fCancel">Anuluj</button>
      <button class="btn" id="fSave">Zapisz</button>
    </div>`, (el) => {
    // Auto-liczenie trzeciej wartości z dwóch ostatnio edytowanych.
    const ids = ['fLiters', 'fPrice', 'fTotal'];
    let order = ids.filter(id => $('#' + id).value !== '');
    const recalc = () => {
      const L = num($('#fLiters').value), P = num($('#fPrice').value), T = num($('#fTotal').value);
      const target = ids.find(id => !order.slice(-2).includes(id));
      if (order.slice(-2).length < 2) return;
      if (target === 'fTotal' && L > 0 && P > 0) $('#fTotal').value = fmt(L * P);
      if (target === 'fLiters' && T > 0 && P > 0) $('#fLiters').value = fmt(T / P);
      if (target === 'fPrice' && T > 0 && L > 0) $('#fPrice').value = fmt(T / L, 2);
    };
    // Zgadywanie "do pełna" przy nowym tankowaniu, dopóki użytkownik sam nie kliknie pola.
    let fullTouched = !isNew;
    const updateFullGuess = () => {
      if (fullTouched) return;
      const g = guessFull(v.id, num($('#fOdo').value), num($('#fLiters').value), num($('#fTotal').value));
      $('#fFull').checked = !!g;
      $('#fFullHint').textContent = g == null ? '' : '· zgadnięte';
    };
    $('#fFull').addEventListener('change', () => { fullTouched = true; $('#fFullHint').textContent = ''; });
    ids.forEach(id => $('#' + id).addEventListener('input', () => {
      order = order.filter(x => x !== id); if ($('#' + id).value !== '') order.push(id); recalc(); updateFullGuess();
    }));
    $('#fOdo').addEventListener('input', updateFullGuess);
    // Kursor zawsze na końcu podpowiedzi; przy nowym tankowaniu od razu w przebiegu.
    const toEnd = (inp) => setTimeout(() => { const n = inp.value.length; try { inp.setSelectionRange(n, n); } catch (e) {} }, 0);
    ['fOdo', 'fPrice'].forEach(id => $('#' + id).addEventListener('focus', (e) => toEnd(e.target)));
    if (isNew) { const o = $('#fOdo'); o.focus(); toEnd(o); }
    $('#fCancel').onclick = closeSheet;
    if (!isNew) $('#fDel').onclick = () => {
      if (!confirm('Usunąć to tankowanie?')) return;
      db.fuelings = db.fuelings.filter(x => x.id !== f.id); markChanged(); save(); closeSheet(); render(); toast('Usunięto');
    };
    $('#fSave').onclick = () => {
      const rec = {
        id: f.id || uid(), vid: f.vid || v.id,
        date: $('#fDate').value || today(),
        odo: num($('#fOdo').value),
        liters: num($('#fLiters').value),
        price: num($('#fPrice').value),
        total: num($('#fTotal').value),
        full: $('#fFull').checked, missed: $('#fMissed') ? $('#fMissed').checked : false,
        station: f.station || '', note: $('#fNote').value.trim(),
      };
      if (!(rec.liters > 0) && rec.total > 0 && rec.price > 0) rec.liters = rec.total / rec.price;
      if (!(rec.total > 0) && rec.liters > 0 && rec.price > 0) rec.total = rec.liters * rec.price;
      if (!(rec.price > 0) && rec.liters > 0 && rec.total > 0) rec.price = rec.total / rec.liters;
      if (!(rec.odo >= 0)) return toast('Podaj przebieg');
      if (isNew && last && $('#fOdo').value.trim() === odoHint) return toast('Dokończ przebieg');
      if (/[,.]\s*$/.test($('#fPrice').value)) return toast('Dokończ cenę za litr');
      if (!(rec.liters > 0) || !(rec.total > 0)) return toast('Podaj litry i cenę albo kwotę');
      const bad = odoConflict(rec.vid, rec.date, rec.odo, rec.id, true);
      if (bad && !confirm(bad)) return;
      rec.liters = Math.round(rec.liters * 100) / 100;
      rec.total = Math.round(rec.total * 100) / 100;
      rec.price = Math.round(rec.price * 1000) / 1000;
      const i = db.fuelings.findIndex(x => x.id === rec.id);
      if (i >= 0) db.fuelings[i] = rec; else db.fuelings.push(rec);
      markChanged();
      save(); closeSheet(); state.tab = 'log'; render();
      const seg = segments(vehicleFuelings(rec.vid)).find(s => s.endId === rec.id);
      toast(seg ? `Zapisano · spalanie ${fmt(seg.cons)} l/100 km` : 'Zapisano');
    };
  });
}

function openCostForm(c) {
  const v = activeVehicle();
  if (!v) return openVehicleForm();
  const isNew = !c;
  const isNewCost = !c;
  c = c || { date: today(), tags: [] };
  const sel = new Set(c.tags || []);
  // Podpowiedź przebiegu: tysiące szacowanego dzisiejszego stanu licznika.
  let cOdoHint = '';
  if (isNewCost) {
    const reads = [...db.fuelings.filter(f => f.vid === v.id).map(f => ({ date: f.date, odo: f.odo })),
                   ...db.costs.filter(x => x.vid === v.id && x.odo > 0).map(x => ({ date: x.date, odo: x.odo }))]
      .sort((a, b) => a.date.localeCompare(b.date) || a.odo - b.odo);
    const last = reads[reads.length - 1];
    if (last) {
      const from = reads.find(r => dms(r.date) >= dms(last.date) - 90 * DAY) || reads[0];
      const span = (dms(last.date) - dms(from.date)) / DAY;
      const perDay = span > 0 ? (last.odo - from.odo) / span : 0;
      const est = last.odo + perDay * Math.max(0, (dms(today()) - dms(last.date)) / DAY);
      if (est >= 1000) cOdoHint = String(Math.floor(est / 1000));
    }
  }
  openSheet(`
    <h2>${isNew ? 'Nowy koszt' : 'Edytuj koszt'}</h2>
    <div class="field"><label>Co zrobione</label><div class="chips" id="cTags">${[...new Set([...COST_TAGS, ...sel])].map(k => `<button type="button" class="chip${sel.has(k) ? ' on' : ''}" data-tag="${esc(k)}">${esc(k)}</button>`).join('')}</div></div>
    <div class="row">
      <div class="field"><label>Data</label><input type="date" id="cDate" value="${c.date}"></div>
      <div class="field"><label>Kwota (zł, opcjonalnie)</label><input inputmode="decimal" id="cAmount" value="${c.amount ? fmt(c.amount) : ''}" placeholder="0"></div>
    </div>
    <div class="field"><label>Przebieg (km, opcjonalnie)</label><input inputmode="numeric" id="cOdo" value="${c.odo ?? cOdoHint}"></div>
    <div class="field"><label>Notatka</label><input id="cNote" value="${esc(c.note || '')}" placeholder="np. co naprawione, gdzie"></div>
    <div class="actions">
      ${isNew ? '' : '<button class="btn danger" id="cDel">Usuń</button>'}
      <button class="btn secondary" id="cCancel">Anuluj</button>
      <button class="btn" id="cSave">Zapisz</button>
    </div>`, () => {
    $('#cOdo').addEventListener('focus', (e) => setTimeout(() => { const n = e.target.value.length; try { e.target.setSelectionRange(n, n); } catch (er) {} }, 0));
    document.querySelectorAll('#cTags .chip').forEach(b => b.onclick = () => {
      const k = b.dataset.tag;
      if (sel.has(k)) sel.delete(k); else sel.add(k);
      b.classList.toggle('on', sel.has(k));
    });
    $('#cCancel').onclick = closeSheet;
    if (!isNew) $('#cDel').onclick = () => {
      if (!confirm('Usunąć ten koszt?')) return;
      db.costs = db.costs.filter(x => x.id !== c.id); markChanged(); save(); closeSheet(); render(); toast('Usunięto');
    };
    $('#cSave').onclick = () => {
      const amount = num($('#cAmount').value);
      if ($('#cAmount').value.trim() !== '' && !(amount >= 0)) return toast('Niepoprawna kwota');
      if (!sel.size && !(amount > 0) && !$('#cNote').value.trim()) return toast('Wybierz tag albo podaj kwotę');
      // Sama podpowiedź (np. "147") = przebieg nie podany.
      const odo = cOdoHint && $('#cOdo').value.trim() === cOdoHint ? NaN : num($('#cOdo').value);
      const rec = {
        id: c.id || uid(), vid: c.vid || v.id, tags: COST_TAGS.filter(k => sel.has(k)).concat([...sel].filter(k => !COST_TAGS.includes(k))),
        date: $('#cDate').value || today(),
        amount: amount > 0 ? Math.round(amount * 100) / 100 : 0, odo: odo >= 0 ? odo : null, note: $('#cNote').value.trim(),
      };
      const bad = rec.odo != null && odoConflict(rec.vid, rec.date, rec.odo, null, false);
      if (bad && !confirm(bad)) return;
      const i = db.costs.findIndex(x => x.id === rec.id);
      if (i >= 0) db.costs[i] = rec; else db.costs.push(rec);
      markChanged();
      save(); closeSheet(); state.tab = 'costs'; render(); toast('Zapisano');
    };
  });
}

function openVehicleForm(v) {
  const isNew = !v;
  v = v || { fuel: 'Benzyna' };
  openSheet(`
    <h2>${isNew ? 'Nowy pojazd' : 'Edytuj pojazd'}</h2>
    <div class="field"><label>Nazwa</label><input id="vName" value="${esc(v.name || '')}" placeholder="np. Octavia"></div>
    <div class="row">
      <div class="field"><label>Paliwo</label><select id="vFuel">${[...new Set([...FUEL_TYPES, v.fuel])].map(k => `<option ${k === v.fuel ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></div>
      <div class="field"><label>Rejestracja</label><input id="vPlate" value="${esc(v.plate || '')}"></div>
    </div>
    <label class="check"><input type="checkbox" id="vLease" ${v.lease ? 'checked' : ''}><span>Wynajem / leasing z limitem kilometrów</span></label>
    <div id="leaseFields" class="${v.lease ? '' : 'hidden'}">
      <div class="row">
        <div class="field"><label>Początek umowy</label><input type="date" id="lStart" value="${v.lease?.start || today()}"></div>
        <div class="field"><label>Okres (miesiące)</label><input inputmode="numeric" id="lMonths" value="${v.lease?.months ?? 24}"></div>
      </div>
      <div class="row">
        <div class="field"><label>Limit km (cała umowa)</label><input inputmode="numeric" id="lLimit" value="${v.lease?.limit ?? 50000}"></div>
        <div class="field"><label>Przebieg na starcie</label><input inputmode="numeric" id="lStartOdo" value="${v.lease?.startOdo ?? 0}"></div>
      </div>
      <div class="field"><label>Opłata za km ponad limit (zł, opcjonalnie)</label><input inputmode="decimal" id="lRate" value="${v.lease?.overRate ? fmt(v.lease.overRate) : ''}" placeholder="z umowy, np. 0,30"></div>
    </div>
    <div class="actions">
      ${isNew || db.vehicles.length < 2 ? '' : '<button class="btn danger" id="vDel">Usuń</button>'}
      <button class="btn secondary" id="vCancel">Anuluj</button>
      <button class="btn" id="vSave">Zapisz</button>
    </div>`, () => {
    $('#vCancel').onclick = closeSheet;
    $('#vLease').onchange = (e) => $('#leaseFields').classList.toggle('hidden', !e.target.checked);
    const del = $('#vDel');
    if (del) del.onclick = () => {
      const n = db.fuelings.filter(f => f.vid === v.id).length + db.costs.filter(c => c.vid === v.id).length;
      if (!confirm(`Usunąć pojazd „${v.name}” razem z ${n} wpisami?`)) return;
      db.vehicles = db.vehicles.filter(x => x.id !== v.id);
      db.fuelings = db.fuelings.filter(f => f.vid !== v.id);
      db.costs = db.costs.filter(c => c.vid !== v.id);
      if (db.activeVehicle === v.id) db.activeVehicle = db.vehicles[0]?.id || null;
      save(); closeSheet(); render();
    };
    $('#vSave').onclick = () => {
      const name = $('#vName').value.trim();
      if (!name) return toast('Podaj nazwę');
      const rec = { id: v.id || uid(), name, fuel: $('#vFuel').value, plate: $('#vPlate').value.trim() };
      if ($('#vLease').checked) {
        const lease = {
          start: $('#lStart').value, months: num($('#lMonths').value), limit: num($('#lLimit').value),
          startOdo: num($('#lStartOdo').value), overRate: num($('#lRate').value),
        };
        if (!lease.start || !(lease.months > 0) || !(lease.limit > 0)) return toast('Uzupełnij początek, okres i limit');
        if (!(lease.startOdo >= 0)) lease.startOdo = 0;
        if (!(lease.overRate > 0)) delete lease.overRate;
        rec.lease = lease;
      }
      const i = db.vehicles.findIndex(x => x.id === rec.id);
      if (i >= 0) db.vehicles[i] = rec; else { db.vehicles.push(rec); db.activeVehicle = rec.id; }
      save(); closeSheet(); render(); toast('Zapisano');
    };
  });
}

function openVehiclePicker() {
  if (!db.vehicles.length) return openVehicleForm();
  openSheet(`
    <h2>Wybierz pojazd</h2>
    ${db.vehicles.map(v => `<button class="pick ${v.id === db.activeVehicle ? 'active' : ''}" data-vid="${v.id}">${esc(v.name)}</button>`).join('')}
    <button class="pick" id="pAdd">＋ Dodaj pojazd</button>`, (el) => {
    el.querySelectorAll('[data-vid]').forEach(b => b.onclick = () => { db.activeVehicle = b.dataset.vid; save(); closeSheet(); render(); });
    $('#pAdd').onclick = () => openVehicleForm();
  });
}

/* ================= Kopia zapasowa ================= */

async function doBackup() {
  const data = JSON.stringify(Object.assign({}, db, { exported: new Date().toISOString(), app: 'pitstop', changesSinceBackup: 0 }), null, 1);
  // Chrome na Androidzie udostępnia tylko wybrane typy plików (.json odrzuca z "Permission denied"),
  // dlatego kopia ma rozszerzenie .txt; w środku jest zwykły JSON, import rozpoznaje go po treści.
  const shareFile = new File([data], `pitstop-kopia-${today()}.txt`, { type: 'text/plain' });
  const download = () => {
    const f = new File([data], `pitstop-kopia-${today()}.json`, { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f); a.download = f.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  const done = (msg) => { db.lastBackup = new Date().toISOString(); db.changesSinceBackup = 0; save(); render(); toast(msg); };
  if (navigator.canShare && navigator.canShare({ files: [shareFile] })) {
    try {
      await navigator.share({ files: [shareFile], title: 'Kopia Pit Stopa' });
      return done('Kopia gotowa');
    } catch (e) {
      if (e.name === 'AbortError') return;
      console.warn('share failed, falling back to download', e);
    }
  }
  try { download(); done('Kopia zapisana w Pobranych'); }
  catch (e) { toast('Nie udało się: ' + e.message); }
}

$('#fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const text = await file.text();
  try {
    if (text.trim().startsWith('{')) importBackup(text);
    else importFuelio(text, file.name);
  } catch (err) {
    console.error(err);
    alert('Nie udało się wczytać pliku: ' + err.message);
  }
});

function importBackup(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data.vehicles) || !Array.isArray(data.fuelings)) throw new Error('to nie jest kopia Pit Stopa');
  const msg = `Kopia z ${data.exported ? fmtDate(data.exported.slice(0, 10)) : '?'}: ${data.vehicles.length} pojazdów, ${data.fuelings.length} tankowań, ${(data.costs || []).length} kosztów.\n\nZastąpić obecne dane w telefonie danymi z kopii?`;
  if (!confirm(msg)) return;
  const keepBackupDate = new Date().toISOString();
  db = Object.assign(emptyDb(), data);
  delete db.exported; delete db.app;
  migrateCosts(db.costs);
  db.lastBackup = keepBackupDate;
  db.changesSinceBackup = 0;
  save(); state.tab = 'log'; render(); toast('Przywrócono dane');
}

/* ---- Import CSV z Fuelio ---- */

function parseCSV(text) {
  const rows = []; let row = [], cell = '', q = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
}

function fuelioSections(rows) {
  const sec = {}; let cur = null;
  for (const r of rows) {
    const first = r[0].trim();
    if (first.startsWith('##')) { cur = first.replace(/^#+\s*/, '').toLowerCase(); sec[cur] = { header: null, rows: [] }; continue; }
    if (!cur) continue;
    if (!sec[cur].header) sec[cur].header = r.map(h => h.trim().toLowerCase());
    else sec[cur].rows.push(r);
  }
  return sec;
}
function col(header, ...tests) {
  for (const t of tests) {
    const i = header.findIndex(h => typeof t === 'string' ? h === t : t.test(h));
    if (i >= 0) return i;
  }
  return -1;
}
function parseAnyDate(s) {
  s = (s || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);
  if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  return null;
}

function importFuelio(text, fileName) {
  const sec = fuelioSections(parseCSV(text));
  const log = sec['log'];
  if (!log || !log.header) throw new Error('nie znalazłem sekcji „## Log” — czy to eksport CSV z Fuelio?');

  // Pojazd
  let vName = (fileName || 'Pojazd z Fuelio').replace(/\.csv$/i, '');
  const vs = sec['vehicle'];
  if (vs && vs.header && vs.rows[0]) {
    const h = vs.header, r = vs.rows[0];
    const name = r[col(h, 'name')] || '';
    const make = r[col(h, 'make')] || '', model = r[col(h, 'model')] || '';
    vName = name.trim() || `${make} ${model}`.trim() || vName;
  }

  // Tankowania
  const h = log.header;
  const iDate = col(h, /^data/, /^date/);
  const iOdo = col(h, /^odo/);
  const iFuel = col(h, /^fuel \(/, 'fuel', /^litr/, /^volume \(/);
  const iFull = col(h, 'full');
  const iPrice = col(h, /^price/);
  const iVolPrice = col(h, 'volumeprice', /^volume price/);
  const iCity = col(h, /^city/);
  const iNotes = col(h, /^notes/);
  const iMissed = col(h, 'missed');
  if (iDate < 0 || iOdo < 0 || iFuel < 0) throw new Error('brak kolumn data / przebieg / litry w sekcji Log');

  const vid = uid();
  const fuelings = [];
  for (const r of log.rows) {
    const date = parseAnyDate(r[iDate]);
    const odo = num(r[iOdo]), liters = num(r[iFuel]);
    if (!date || !(odo >= 0) || !(liters > 0)) continue;
    let total = iPrice >= 0 ? num(r[iPrice]) : NaN;
    let price = iVolPrice >= 0 ? num(r[iVolPrice]) : NaN;
    if (!(total > 0) && price > 0) total = price * liters;
    if (!(price > 0) && total > 0) price = total / liters;
    fuelings.push({
      id: uid(), vid, date, odo,
      liters: Math.round(liters * 100) / 100,
      total: Math.round((total || 0) * 100) / 100,
      price: Math.round((price || 0) * 1000) / 1000,
      full: iFull < 0 ? true : String(r[iFull]).trim() === '1',
      missed: iMissed >= 0 && String(r[iMissed]).trim() === '1',
      station: iCity >= 0 ? (r[iCity] || '').trim() : '',
      note: iNotes >= 0 ? (r[iNotes] || '').trim() : '',
    });
  }

  // Koszty
  const costs = [];
  const catNames = {};
  const cc = sec['costcategories'];
  if (cc && cc.header) {
    const ci = col(cc.header, 'costtypeid', /id$/), cn = col(cc.header, 'name');
    cc.rows.forEach(r => { if (ci >= 0 && cn >= 0) catNames[r[ci].trim()] = r[cn].trim(); });
  }
  const cs = sec['costs'];
  if (cs && cs.header) {
    const ch = cs.header;
    const cTitle = col(ch, 'costtitle', 'title'), cDate = col(ch, 'date', /^data/), cOdo = col(ch, 'odo', /^odo/);
    const cType = col(ch, 'costtypeid'), cNotes = col(ch, 'notes'), cCost = col(ch, 'cost');
    const cTemplate = col(ch, 'istemplate'), cIncome = col(ch, 'isincome');
    for (const r of cs.rows) {
      if (cTemplate >= 0 && String(r[cTemplate]).trim() === '1') continue;
      if (cIncome >= 0 && String(r[cIncome]).trim() === '1') continue;
      const date = parseAnyDate(r[cDate]), amount = num(r[cCost]);
      if (!date || !(amount >= 0)) continue;
      const odo = cOdo >= 0 ? num(r[cOdo]) : NaN;
      costs.push({
        id: uid(), vid, date, amount: Math.round(amount * 100) / 100,
        cat: catNames[(r[cType] || '').trim()] || 'Inne',
        title: cTitle >= 0 ? (r[cTitle] || '').trim() : '',
        odo: odo > 0 ? odo : null,
        note: cNotes >= 0 ? (r[cNotes] || '').trim() : '',
      });
    }
  }

  migrateCosts(costs);
  if (!fuelings.length && !costs.length) throw new Error('nie znalazłem żadnych tankowań ani kosztów');
  const found = `${fuelings.length} tankowań, ${costs.length} kosztów`;
  const existing = db.vehicles.find(v => v.name.trim().toLowerCase() === vName.trim().toLowerCase());
  let target = vid;
  if (existing && confirm(`Znaleziono w pliku: pojazd „${vName}”, ${found}.\n\nPojazd „${existing.name}” już jest w aplikacji. Zastąpić jego tankowania i koszty danymi z pliku?\n\n(Ręczne poprawki w tym pojeździe zostaną nadpisane.)`)) {
    target = existing.id;
    db.fuelings = db.fuelings.filter(f => f.vid !== target);
    db.costs = db.costs.filter(c => c.vid !== target);
  } else {
    if (!confirm(`Znaleziono w pliku: pojazd „${vName}”, ${found}.\n\nZaimportować jako nowy pojazd?`)) return;
    db.vehicles.push({ id: vid, name: vName, fuel: 'Benzyna', plate: '' });
  }
  fuelings.forEach(f => f.vid = target);
  costs.forEach(c => c.vid = target);
  db.fuelings.push(...fuelings);
  db.costs.push(...costs);
  markChanged(fuelings.length + costs.length);
  db.activeVehicle = target;
  save(); state.tab = 'stats'; render();
  toast(`Zaimportowano ${fuelings.length} tankowań i ${costs.length} kosztów`);
}

/* ================= Reszta ================= */

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2600);
}

document.querySelectorAll('.tabbar button').forEach(b => b.onclick = () => { state.tab = b.dataset.tab; render(); });
$('#vehicleBtn').onclick = openVehiclePicker;
$('#fab').onclick = () => state.tab === 'costs' ? openCostForm() : openFuelingForm();
$('#backupBannerBtn').onclick = doBackup;

// Poproś przeglądarkę, żeby nie czyściła danych przy braku miejsca.
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => r.update()).catch(() => {});

render();
