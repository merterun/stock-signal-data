// Reads new company reports and serious filings from the SEC and stores them in data/ for the Google Sheet.
// Public SEC data only: nothing from your portfolio is stored here.
const fs = require('fs');
const UA = 'Stock Signal Tracker ' + (process.env.CONTACT || '');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function sec(url) {
  for (let i = 0; i < 5; i++) {
    await wait(200);                          // well under the SEC limit of 10 requests a second
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA } });
      if (r.status < 500 && r.status !== 429) return { code: r.status, text: r.status === 200 ? await r.text() : '' };
    } catch (e) {}
    await wait(2000 * (i + 1));
  }
  return { code: 0, text: '' };
}
const iso = d => d.toISOString().slice(0, 10);
const plus = (s, n) => iso(new Date(Date.parse(s) + n * 86400000));
// companies that moved to a new registration number: also read the history under the old one
const OLD = { 2115436: 34088, 2134688: 96021, 1770450: 108772, 1652044: 1288776, 1744489: 1001039 };

var SERIOUS = { '1.03': 'bankruptcy', '4.02': 'past accounts withdrawn' };
var REVIEW = { '1.05': 'cyber incident', '2.04': 'debt accelerated', '2.06': 'write-down', '3.01': 'listing notice' };

function classify_(form, items) {
  if (/^NT/.test(form)) return ['Serious', 'report filed late'];
  var s = items.filter(function (i) { return SERIOUS[i]; }), v = items.filter(function (i) { return REVIEW[i]; });
  if (s.length) return ['Serious', s.map(function (i) { return SERIOUS[i]; }).join(', ')];
  return v.length ? ['Review', v.map(function (i) { return REVIEW[i]; }).join(', ')] : null;
}
function indexUrl_(day) {
  var y = day.slice(0, 4), q = Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1;
  return 'https://www.sec.gov/Archives/edgar/daily-index/' + y + '/QTR' + q + '/form.' + day.replace(/-/g, '') + '.idx';
}

function parseIndex_(txt) {
  var out = [];
  txt.split('\n').forEach(function (l) {
    if (/^10-[KQ](T|\/A)?\s/.test(l)) { var m = l.match(/edgar\/data\/(\d+)\//); if (m) out.push(Number(m[1])); }
  });
  return out;
}


async function facts(cik) {
  const r = await sec('https://data.sec.gov/api/xbrl/companyfacts/CIK' + String(cik).padStart(10, '0') + '.json');
  return r.code === 200 ? JSON.parse(r.text) : null;
}
async function main() {
  if (!/@/.test(process.env.CONTACT || '')) throw new Error('Add your email as a repository secret named CONTACT_EMAIL (the SEC asks for a contact)');
  if (/github/i.test(process.env.CONTACT)) throw new Error('The SEC refuses contacts containing "github". Use another email address in CONTACT_EMAIL');
  const read = (f, d) => fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : d;
  const who = {}; read('companies.json', []).forEach(c => { who[c[0]] = who[c[0]] || c; });
  const db = read('data/tracker.json', { reportsThrough: '2026-12-22', filingsThrough: '2026-12-23', queue: [], reports: {}, alerts: [] });
  const today = iso(new Date());
  if ((await sec('https://data.sec.gov/api/xbrl/companyconcept/CIK0000320193/us-gaap/Assets.json')).code !== 200) throw new Error('The SEC refused the connection');
  // 1. who filed a new 10-Q or 10-K (daily lists appear in the evening, so stop at yesterday)
  for (let day = plus(db.reportsThrough, 1); day < today; day = plus(day, 1)) {
    const wd = new Date(day).getUTCDay();
    if (wd !== 0 && wd !== 6) {
      const r = await sec(indexUrl_(day));
      if (r.code === 200) parseIndex_(r.text).forEach(c => { if (who[c] && !db.queue.includes(c)) db.queue.push(c); });
      else if (r.code !== 403 && r.code !== 404) break;
      else continue;                          // holiday or not published yet: only counted as done once a later list is there
    }
    if (wd !== 0 && wd !== 6) db.reportsThrough = day;
  }
  // 2. read the figures of those companies
  const left = [];
  for (const cik of db.queue) {
    const j = await facts(cik); if (!j) { left.push(cik); continue; }
    if (OLD[cik]) {
      const o = await facts(OLD[cik]);
      if (o) for (const ns of Object.keys(o.facts)) for (const tag of Object.keys(o.facts[ns])) {
        const a = ((j.facts[ns] = j.facts[ns] || {})[tag] = j.facts[ns][tag] || { units: {} }).units, b = o.facts[ns][tag].units;
        for (const u of Object.keys(b)) a[u] = (a[u] || []).concat(b[u]);
      }
    }
    const s = snapshot(flatten(j), today);
    if (s && who[cik][3]) {                   // fourth value in companies.json: the SEC share count cannot be used as it is
      ['Shares (m)', 'Diluted shares (m)', 'Diluted shares, year earlier (m)'].forEach(k => delete s.fields[k]);   // the sheet keeps its own count
      if (who[cik][3] === 'x' && s.status === 'Scored') s.status = 'Not scored: share count needs checking';
    }
    if (s) db.reports[cik] = { ticker: who[cik][1], updated: today, status: s.status, fields: s.fields };
  }
  db.queue = left;
  // 3. serious filings, today included
  const seen = new Set(db.alerts.map(a => a[7]));
  for (let day = db.filingsThrough; day <= today; day = plus(day, 1)) {
    let ok = true;
    for (const f of ['8-K', 'NT%2010-K,NT%2010-Q']) for (let from = 0, total = 1; from < total && ok; from += 100) {
      const r = await sec('https://efts.sec.gov/LATEST/search-index?q=&forms=' + f + '&dateRange=custom&startdt=' + day + '&enddt=' + day + '&from=' + from);
      const h = r.code === 200 ? JSON.parse(r.text).hits : null; if (!h) { ok = false; break; }
      total = h.total.value;
      for (const x of h.hits) {
        const s = x._source, cik = (s.ciks || []).map(Number).find(k => who[k]), a = cik && !seen.has(s.adsh) ? classify_(s.form, s.items || []) : null;
        if (a) { seen.add(s.adsh); db.alerts.push([who[cik][1], who[cik][2], s.file_date, s.form, a[1], a[0], 'https://www.sec.gov/Archives/edgar/data/' + cik + '/' + s.adsh.replace(/-/g, '') + '/', s.adsh]); }
      }
    }
    if (!ok) break;
    db.filingsThrough = day;
  }
  fs.writeFileSync('data/tracker.json', JSON.stringify(db, null, 1));
  console.log('reports through', db.reportsThrough, '| companies updated today', Object.values(db.reports).filter(r => r.updated === today).length, '| waiting', left.length, '| filings through', db.filingsThrough, '| alerts', db.alerts.length);
}

/* ---------------------------------------------------------------- reading the figures out of SEC filings
 * Every figure is the trailing twelve months: last full year + this year to date - same period last year. */

var TAG = {
  rev: ['Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'SalesRevenueNet', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'RegulatedAndUnregulatedOperatingRevenue', 'SalesRevenueGoodsNet', 'HealthCareOrganizationRevenue'],
  cogs: ['CostOfRevenue', 'CostOfGoodsAndServicesSold', 'CostOfGoodsSold', 'CostOfGoodsAndServiceExcludingDepreciationDepletionAndAmortization', 'CostOfServices'],
  pre: ['IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest', 'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments'],
  ni: ['NetIncomeLoss', 'NetIncomeLossAvailableToCommonStockholdersBasic', 'ProfitLoss'],
  cfo: ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations'],
  capex: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets', 'PaymentsForCapitalImprovements', 'PaymentsToAcquireOilAndGasPropertyAndEquipment', 'PaymentsToExploreAndDevelopOilAndGasProperties', 'PaymentsToAcquireOtherPropertyPlantAndEquipment'],
  capexParts: ['PaymentsToAcquireOtherProductiveAssets', 'PaymentsForFlightEquipment', 'PaymentsToAcquireMachineryAndEquipment', 'PaymentsForConstructionInProcess', 'PaymentsToAcquireBuildings', 'PaymentsToAcquireFurnitureAndFixtures'],
  software: ['PaymentsToDevelopSoftware', 'PaymentsForSoftware', 'PaymentsToAcquireSoftware'],
  da: ['DepreciationDepletionAndAmortization', 'DepreciationAmortizationAndAccretionNet', 'DepreciationAndAmortization'],
  int: ['InterestExpense', 'InterestExpenseNonoperating', 'InterestExpenseDebt', 'InterestAndDebtExpense', 'InterestPaidNet'],
  div: ['PaymentsOfDividends', 'PaymentsOfDividendsCommonStock', 'PaymentsOfOrdinaryDividends'],
  eq: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'],
  dil: ['WeightedAverageNumberOfDilutedSharesOutstanding', 'WeightedAverageNumberOfShareOutstandingBasicAndDiluted', 'WeightedAverageNumberOfSharesOutstandingBasic'],
  ltd: ['LongTermDebtNoncurrent', 'LongTermDebtAndCapitalLeaseObligations', 'SeniorLongTermNotes', 'LongTermNotesPayable', 'ConvertibleDebtNoncurrent', 'ConvertibleNotesPayable', 'OtherLongTermDebtNoncurrent', 'UnsecuredDebt'],
  ltdTotal: ['LongTermDebt', 'LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities', 'SeniorNotes', 'NotesPayable'],
  ltdCur: ['LongTermDebtCurrent', 'LongTermDebtAndCapitalLeaseObligationsCurrent'],
  stb: ['ShortTermBorrowings', 'CommercialPaper'],
  cash: ['CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents'],
  sti: ['ShortTermInvestments', 'MarketableSecuritiesCurrent', 'AvailableForSaleSecuritiesDebtSecuritiesCurrent', 'AvailableForSaleSecuritiesCurrent']
};
var DAY = 86400000;
function ord_(s) { return Math.round(Date.parse(s) / DAY); }
function iso_(n) { return new Date(n * DAY).toISOString().slice(0, 10); }

/** SEC companyfacts JSON -> { dur: {tag: {"start|end": value}}, ins: {tag: {end: value}}, filed } keeping the latest filed value */
function flatten(j) {
  var o = { dur: {}, ins: {}, filed: 0 };
  ['us-gaap', 'dei'].forEach(function (ns) {
    var g = (j.facts || {})[ns] || {};
    Object.keys(g).forEach(function (tag) {
      ['USD', 'shares'].forEach(function (u) {
        (g[tag].units[u] || []).slice().sort(function (a, b) { return a.filed < b.filed ? -1 : a.filed > b.filed ? 1 : 0; }).forEach(function (x) {
          if (x.val === null) return;
          var e = ord_(x.end);
          if (x.start) (o.dur[tag] = o.dur[tag] || {})[ord_(x.start) + '|' + e] = x.val; else (o.ins[tag] = o.ins[tag] || {})[e] = x.val;
          if (/^(10-[KQ]|20-F|40-F)/.test(x.form)) o.filed = Math.max(o.filed, ord_(x.filed));
        });
      });
    });
  });
  return o;
}

function inst_(F, tag, E) {
  var d = F.ins[tag]; if (!d) return null;
  for (var k = 0; k <= 6; k++) { if (d[E - k] !== undefined) return d[E - k]; if (d[E + k] !== undefined) return d[E + k]; }
  return null;
}
function first_(F, tags, E) { for (var i = 0; i < tags.length; i++) { var v = inst_(F, tags[i], E); if (v !== null) return v; } return null; }

function periods_(d) { return Object.keys(d).map(function (k) { var p = k.split('|'); return { a: +p[0], b: +p[1], n: p[1] - p[0] + 1, v: d[k] }; }); }
function ttmOf_(d, E) {
  if (!d) return null;
  var all = periods_(d), here = all.filter(function (x) { return Math.abs(x.b - E) <= 6; });
  if (!here.length) return null;
  var yr = here.filter(function (x) { return x.n >= 350 && x.n <= 379; });
  if (yr.length) return yr[0].v;
  here = here.filter(function (x) { return x.n < 350; }).sort(function (x, y) { return y.n - x.n || y.a - x.a || y.b - x.b; });
  for (var i = 0; i < here.length; i++) {
    var h = here[i];
    var A = all.filter(function (x) { return x.n >= 350 && x.n <= 379 && Math.abs(x.b - (h.a - 1)) <= 7; });
    var P = all.filter(function (x) { return Math.abs(x.n - h.n) <= 12 && Math.abs(x.b - (h.b - 364)) <= 12; });
    if (A.length && P.length) return A[0].v + h.v - P[0].v;
  }
  var q = all.filter(function (x) { return x.n >= 80 && x.n <= 100 && x.b <= E + 6; }).sort(function (x, y) { return y.b - x.b || y.a - x.a; });
  if (q.length && Math.abs(q[0].b - E) <= 6) {
    var tot = q[0].v, last = q[0].a, n = 1;
    for (var m = 1; m < q.length; m++) if (Math.abs(q[m].b - (last - 1)) <= 7) { tot += q[m].v; last = q[m].a; if (++n === 4) return tot; }
  }
  return null;
}
function ttm_(F, tags, E, useMax) {
  var r = [], i;
  for (i = 0; i < tags.length; i++) { var v = ttmOf_(F.dur[tags[i]], E); if (v !== null) { if (!useMax) return v; r.push(v); } }
  if (r.length) return Math.max.apply(null, r);
  if (tags.length > 1) {           // companies sometimes switch tags mid-year: join the family
    var d = {}; for (i = tags.length - 1; i >= 0; i--) Object.assign(d, F.dur[tags[i]] || {});
    if (Object.keys(d).length) return ttmOf_(d, E);
  }
  return null;
}

function income_(F, E) {
  var r = { rev: ttm_(F, TAG.rev, E, true), ni: ttm_(F, TAG.ni, E), pre: ttm_(F, TAG.pre, E), int: ttm_(F, TAG.int, E), tax: ttm_(F, ['IncomeTaxExpenseBenefit'], E) };
  var gp = ttm_(F, ['GrossProfit'], E), cg = ttm_(F, TAG.cogs, E), I = r.int ? Math.abs(r.int) : 0;
  r.gp = gp !== null ? gp : (r.rev !== null && cg !== null ? r.rev - cg : null);
  r.ebit = ttm_(F, ['OperatingIncomeLoss'], E);
  if (r.ebit === null && r.pre !== null) r.ebit = r.pre + I;
  if (r.ebit === null && r.ni !== null && r.tax !== null) r.ebit = r.ni + r.tax + I;
  r.cfo = ttm_(F, TAG.cfo, E); r.capex = capex_(F, E); r.sbc = ttm_(F, ['ShareBasedCompensation'], E);
  r.da = ttm_(F, TAG.da, E);
  if (r.da === null) { var x = ttm_(F, ['Depreciation'], E), y = ttm_(F, ['AmortizationOfIntangibleAssets'], E); r.da = x === null && y === null ? null : (x || 0) + (y || 0); }
  r.div = ttm_(F, TAG.div, E); r.bb = ttm_(F, ['PaymentsForRepurchaseOfCommonStock'], E); r.iss = ttm_(F, ['ProceedsFromIssuanceOfCommonStock'], E);
  return r;
}
function capex_(F, E) {
  var c = ttm_(F, TAG.capex, E, true);
  if (c === null) TAG.capexParts.forEach(function (t) { var v = ttmOf_(F.dur[t], E); if (v !== null) c = (c || 0) + v; });   // airlines, truckers, utilities
  if (ttmOf_(F.dur.PaymentsToAcquireProductiveAssets, E) === null) {                                                       // software reported on its own line
    var s = ttm_(F, TAG.software, E); if (s !== null && (c !== null || s > 0)) c = (c || 0) + s;
  }
  return c;
}
/** A missing cost or debt figure would make a company look better than it is, so such companies are not scored */
function status_(F, E, p, debt, ta, eq) {
  var I = p.int ? Math.abs(p.int) : 0, dep = (p.da || 0) - (ttm_(F, ['AmortizationOfIntangibleAssets'], E) || 0), cl = inst_(F, 'LiabilitiesCurrent', E), tl = inst_(F, 'Liabilities', E);
  if (tl === null && ta && eq !== null) tl = ta - eq;
  var bad = '';
  if (p.capex === null || (p.rev && dep / p.rev > 0.12 && p.capex < 0.35 * dep)) bad = 'capital spending';
  if (debt === null) { if (I > 2e7 || (tl && cl && ta && (tl - cl) / ta > 0.30)) bad = 'debt'; } else if (I > 2e7 && I > 0.15 * debt) bad = 'debt';
  if (bad) return 'Not scored: ' + bad + ' not reported in a standard form';
  if (p.cfo === null || p.ebit === null || p.ni === null || eq === null || !ta) return 'Not scored: key figures missing from filings';
  return 'Scored';
}
function debt_(F, E) {
  var nc = first_(F, TAG.ltd, E), st = first_(F, TAG.stb, E) || 0, lc = first_(F, TAG.ltdCur, E), dc = inst_(F, 'DebtCurrent', E);
  var cur = Math.max(dc || 0, (lc || 0) + st), o = [];
  if (nc !== null) o.push(nc + cur);
  var l = first_(F, TAG.ltdTotal, E); if (l !== null) o.push(l + st);
  var x = inst_(F, 'DebtLongtermAndShorttermCombinedAmount', E); if (x !== null) o.push(x);
  if (!o.length && (dc !== null || lc !== null || st)) o.push(cur);
  return o.length ? Math.max.apply(null, o) : null;
}
function cash_(F, E) {
  var a = inst_(F, 'CashCashEquivalentsAndShortTermInvestments', E), c = first_(F, TAG.cash, E);
  if (c === null) return a;
  return Math.max(c + (first_(F, TAG.sti, E) || 0), a || 0);
}
function diluted_(F, E) {
  for (var i = 0; i < TAG.dil.length; i++) {
    if (!F.dur[TAG.dil[i]]) continue;
    var c = periods_(F.dur[TAG.dil[i]]).filter(function (x) { return Math.abs(x.b - E) <= 6; }).sort(function (x, y) { return x.n - y.n || x.v - y.v; });
    if (c.length) return c[0].v;
  }
  return null;
}
function nearest_(F, t, tol) {
  var best = null; Object.keys(F.ins.Assets || {}).forEach(function (k) { k = +k; if (Math.abs(k - t) <= tol && (best === null || Math.abs(k - t) < Math.abs(best - t))) best = k; });
  return best === null ? t : best;
}

/** One company's latest figures, keyed by the column headers of "Market data" ($ millions) */
function snapshot(F, today) {
  var ends = []; ['Assets', 'StockholdersEquity', 'LiabilitiesCurrent'].forEach(function (t) { if (F.ins[t]) ends.push(Math.max.apply(null, Object.keys(F.ins[t]).map(Number))); });
  if (!ends.length) return null;
  var E = Math.max.apply(null, ends); if (ord_(today) - E > 400) return null;
  var E1 = nearest_(F, E - 365, 12), p = income_(F, E), b = income_(F, E1);
  var conv = [[p.cfo, p.capex, p.ni], [b.cfo, b.capex, b.ni]], p2 = income_(F, nearest_(F, E - Math.round(730.5), 12));
  conv.push([p2.cfo, p2.capex, p2.ni]);
  conv = conv.filter(function (x) { return x[0] !== null && x[2] !== null; });
  var fs = 0, ns = 0; conv.forEach(function (x) { fs += x[0] - (x[1] || 0); ns += x[2]; });
  var ta = inst_(F, 'Assets', E), eq = first_(F, TAG.eq, E), debt = debt_(F, E), cash = cash_(F, E), dil = diluted_(F, E), dil1 = diluted_(F, E1);
  var cv = F.ins.EntityCommonStockSharesOutstanding, cover = null;
  if (cv) cover = cv[Math.max.apply(null, Object.keys(cv).map(Number))];
  var sh = cover && dil && cover / dil >= 0.93 && cover / dil <= 1.10 ? cover : (dil || cover);
  var gp = p.gp; if (gp !== null && p.rev && p.ebit !== null && gp / p.rev > 0.8 && p.ebit / p.rev < 0.15) gp = null;
  var M = function (v) { return v === null || v === undefined ? null : Math.round(v / 1e5) / 10; };
  var other = (inst_(F, 'MinorityInterest', E) || 0) + (inst_(F, 'PreferredStockValue', E) || 0);
  return { end: E, status: status_(F, E, p, debt, ta, eq), fields: {
    'Period end': iso_(E), 'Report filed': iso_(F.filed), 'Revenue': M(p.rev), 'Revenue, year earlier': M(b.rev), 'Operating income': M(p.ebit), 'Net income': M(p.ni),
    'Operating cash flow': M(p.cfo), 'Capital spending': M(p.capex), 'Stock compensation': M(p.sbc), 'Depreciation': M(p.da), 'Interest expense': p.int === null ? null : M(Math.abs(p.int)),
    'Dividends paid': M(p.div || 0), 'Net buybacks': M((p.bb || 0) - (p.iss || 0)), 'Total assets': M(ta), 'Total assets, year earlier': M(inst_(F, 'Assets', E1)), 'Equity': M(eq),
    'Debt': M(debt), 'Cash and investments': M(cash), 'Other claims': M(other), 'Gross profit': M(gp), 'Shares (m)': M(sh), 'Diluted shares (m)': M(dil), 'Diluted shares, year earlier (m)': M(dil1),
    '3-yr cash conversion': conv.length >= 2 && ns > 0 ? Math.round(1000 * fs / ns) / 1000 : null
  } };
}

main().catch(e => { console.error(e); process.exit(1); });
