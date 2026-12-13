// roll_lp.js — cheapest expected hex to roll a tool or armor piece up to a target tier and quality,
// when rerolls may only use scrap from pieces you scrapped yourself. Used by tool_rolling_rerolling.html,
// tool_upgrades.html and armor_upgrades.html.
//
// Holding a piece (tier, quality), you can upgrade it (one craft, quality may step up), reroll it at its
// tier (scrap + solvents; a miss gives it back, same odds as an upgrade), or scrap it and start a new
// chain from T1. Scrap is tier-specific and never bought, so each tier's rerolls are limited to the scrap
// its discards give: a linear program. Plans may mix moves (reroll some T2 Commons, scrap others).
// Variables count how often each move is made per finished piece. Armor slots scale both the scrap a
// reroll uses and the scrap a piece gives by the same factor (×1, ×3, ×5). Armor scrap is one pool per
// tier for every armor piece, so other pieces can be crafted just to scrap them ("factories"). Tool scrap
// is shared by all tool types too, but they all cost the same to craft, so tools need no factories.

const ROLL_QUALITIES = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythic'];
const ROLL_STEP_UP = { Common: 0.30, Uncommon: 0.15, Rare: 0.075, Epic: 0.0375, Legendary: 0.01875 };
const ROLL_SCRAP_YIELD = { Common: 1, Uncommon: 3, Rare: 15, Epic: 50, Legendary: 150, Mythic: 500 };
const ROLL_REROLL = {  // input quality → scrap, solvents, lowest tier the recipe exists at
  Common:    { scrap: 3,  solv: 1, minTier: 2 },
  Uncommon:  { scrap: 5,  solv: 1, minTier: 3 },
  Rare:      { scrap: 15, solv: 1, minTier: 4 },
  Epic:      { scrap: 30, solv: 1, minTier: 5 },
  Legendary: { scrap: 50, solv: 2, minTier: 6 },
};

/** Qualities a tier can hold: T1 Common only, each tier one more, T6+ all six. */
const rollTierQs = t => ROLL_QUALITIES.slice(0, Math.min(t, 6));
const rollNextQ = q => ROLL_QUALITIES[ROLL_QUALITIES.indexOf(q) + 1];

const ROLL_HIGHS_URL = 'https://cdn.jsdelivr.net/npm/highs@1.16.0/build/';
let rollSolver = null, rollSolverLoad = null;

/** Loads the HiGHS solver once (from jsDelivr, like Chart.js); resolves true when ready, false on failure. */
function loadRollSolver() {
  rollSolverLoad ??= import(ROLL_HIGHS_URL + 'highs.mjs')
    .then(m => m.default({ locateFile: f => ROLL_HIGHS_URL + f }))
    .then(h => { rollSolver = h; return true; })
    .catch(() => false);
  return rollSolverLoad;
}

/**
 * Cheapest plan per finished piece of tier E at quality ≥ target. Needs loadRollSolver() to have resolved.
 *   craft(t)   hex for one craft at tier t (null: can't be priced → no plan)
 *   solvent(t) hex for one Reforging Solvent at tier t (null: no rerolls at that tier)
 *   start      [tier, quality] held at the outset; default a fresh T1 craft, whose cost is included
 *   sell(t, q) optional hex a discarded piece sells for, or { price, p }: listed, it sells with chance p and is
 *              scrapped if it doesn't; at most one of each listed per finished piece
 *   rerolls    false to roll only
 *   scale      scrap factor of the piece rolled (armor slot: 1, 3 or 5)
 *   factories  [{ craft(t), scale }]: other pieces that may be crafted up and scrapped into the same pool
 *   scrapStock {tier: n} scrap already on hand, usable on top of what discards make
 *   fresh      the start piece is yet to be crafted (its T1 craft is paid); default: start is a T1
 *   keep       the start piece is worn or equipped: it is only upgraded or rerolled, never scrapped or sold, so the
 *              plan follows that one piece (rerolls run on scrapStock and factories)
 * Returns { cost, moves, x, tiers } or null. tiers[t] = { made, used, factory, worth }: scrap per finished piece
 * (factory = made by factory chains),
 * and what one more scrap at that tier would save (0 when there's spare).
 */
function cheapestRoll({ E, target, craft, solvent, start = [1, 'Common'], sell = null, rerolls = true, scale = 1, factories = [], scrapStock = {}, fresh = start[0] === 1, keep = false }) {
  const gi = ROLL_QUALITIES.indexOf(target);
  const isDone = (t, q) => t === E && ROLL_QUALITIES.indexOf(q) >= gi;
  if (!rollTierQs(start[0]).includes(start[1]) || start[0] > E) return null;
  if (isDone(...start)) return { cost: 0, moves: [], x: {}, tiers: {} };
  const crafts = {};
  for (let t = 1; t <= E; t++) if ((crafts[t] = craft(t)) == null) return null;
  const sid = (t, q) => `s_${t}_${q}`;
  const moves = [];
  for (let t = 1; t <= E; t++) for (const q of rollTierQs(t)) {
    if (isDone(t, q)) continue;
    const add = (a, cost, to, extra = {}) => {
      const inflow = {};
      for (const [tt, qq, p] of to) if (p > 0 && !isDone(tt, qq)) inflow[sid(tt, qq)] = (inflow[sid(tt, qq)] || 0) + p;
      moves.push({ name: `x_${t}_${q}_${a}`, t, q, a, cost, inflow, ...extra });
    };
    if (!keep) add('scrap', crafts[1], [[1, 'Common', 1]]);  // starts the next chain
    const s = t > 1 && sell && !keep ? sell(t, q) : null, sold = typeof s === 'number' ? { price: s, p: 1 } : s;
    if (sold?.price > 0 && sold.p > 0) add('sell', crafts[1] - sold.p * sold.price, [[1, 'Common', 1]], { upper: 1, unsold: 1 - sold.p });
    if (t < E) {
      const p = ROLL_STEP_UP[q] ?? 0;
      add('upgrade', crafts[t + 1], [[t + 1, q, 1 - p], [t + 1, rollNextQ(q), p]]);
    }
    const r = ROLL_REROLL[q], sv = rerolls && r && t >= r.minTier && q !== rollTierQs(t).at(-1) ? solvent(t) : null;
    if (sv != null) {
      const p = ROLL_STEP_UP[q];
      add('reroll', r.solv * sv, [[t, q, 1 - p], [t, rollNextQ(q), p]], { rr: { ...r, p } });
    }
  }
  const rows = {};
  const term = (row, v, c) => { rows[row] ??= {}; rows[row][v] = (rows[row][v] || 0) + c; };
  for (const m of moves) {
    term(sid(m.t, m.q), m.name, 1);
    for (const [row, p] of Object.entries(m.inflow)) term(row, m.name, -p);
    if (m.a === 'scrap' && m.t > 1) term(`scrap_${m.t}`, m.name, -ROLL_SCRAP_YIELD[m.q] * scale);
    if (m.a === 'sell' && m.unsold > 0) term(`scrap_${m.t}`, m.name, -ROLL_SCRAP_YIELD[m.q] * scale * m.unsold);
    if (m.a === 'reroll') term(`scrap_${m.t}`, m.name, m.rr.scrap * scale);
  }
  // Factory chains: start any number at T1, upgrade, scrap into the pool; they never finish or reroll.
  factories.forEach((f, k) => {
    const fc = {};
    for (let t = 1; t <= E; t++) if ((fc[t] = f.craft(t)) == null) return;
    const fid = (t, q) => `f${k}_${t}_${q}`;
    moves.push({ name: `y${k}_start`, cost: fc[1] });
    term(fid(1, 'Common'), `y${k}_start`, -1);
    for (let t = 1; t <= E; t++) for (const q of rollTierQs(t)) {
      const sc = `y${k}_${t}_${q}_scrap`;
      moves.push({ name: sc, cost: 0, t, q, a: 'fscrap', factory: k });
      term(fid(t, q), sc, 1);
      if (t > 1) term(`scrap_${t}`, sc, -ROLL_SCRAP_YIELD[q] * f.scale);
      if (t < E) {
        const up = `y${k}_${t}_${q}_upgrade`, p = ROLL_STEP_UP[q] ?? 0;
        moves.push({ name: up, cost: fc[t + 1] });
        term(fid(t, q), up, 1);
        term(fid(t + 1, q), up, -(1 - p));
        if (p > 0) term(fid(t + 1, rollNextQ(q)), up, -p);
      }
    }
  });
  const lin = r => Object.entries(r).map(([v, c]) => `${c >= 0 ? '+' : '-'} ${Math.abs(c)} ${v}`).join(' ');
  const startRow = sid(...start);
  const lp = [
    'Minimize', ' obj: ' + lin(Object.fromEntries(moves.map(m => [m.name, m.cost]))),
    'Subject To',
    ...Object.entries(rows).map(([r, c]) => ` ${r}: ${lin(c)} ${r.startsWith('scrap') ? '<=' : '='} ${r.startsWith('scrap') ? scrapStock[r.slice(6)] || 0 : r === startRow ? 1 : 0}`),
    'Bounds', ...moves.filter(m => m.upper != null).map(m => ` 0 <= ${m.name} <= ${m.upper}`),
    'End'];
  let res;
  try { res = rollSolver.solve(lp.join('\n'), { output_flag: false }); } catch { return null; }
  if (res.Status !== 'Optimal') return null;
  const x = Object.fromEntries(moves.map(m => [m.name, res.Columns[m.name]?.Primal ?? 0]));
  const tiers = {};
  for (const m of moves) {
    const n = x[m.name];
    if (!(m.t > 1) || n < 1e-9 || !['scrap', 'fscrap', 'reroll'].includes(m.a)) continue;
    const s = tiers[m.t] ??= { made: 0, used: 0, factory: 0 };
    if (m.a === 'scrap') s.made += n * ROLL_SCRAP_YIELD[m.q] * scale;
    else if (m.a === 'fscrap') { const v = n * ROLL_SCRAP_YIELD[m.q] * factories[m.factory].scale; s.made += v; s.factory += v; }
    else s.used += n * m.rr.scrap * scale;
  }
  for (const t of Object.keys(tiers)) tiers[t].worth = Math.abs(res.Rows.find(r => r.Name === `scrap_${t}`)?.Dual ?? 0);
  const first = fresh ? crafts[1] : 0;  // a fresh chain pays its T1 craft
  return { cost: first + res.ObjectiveValue, moves, x, tiers };
}

/** Hex for one Reforging Solvent at tier t: listed, or crafted (catalyst listed, or 2 fish oil + 10 of the
 *  cheapest seed, plus a 75-hex NPC stabilizer); null when neither can be priced. ids: { solv, cat, oil, seeds } */
function rollSolventCost(ids, price) {
  const min = xs => { const v = xs.filter(x => x != null); return v.length ? Math.min(...v) : null; };
  const seed = min(ids.seeds.map(price)), oil = price(ids.oil);
  const catalyst = min([price(ids.cat), oil != null && seed != null ? 2 * oil + 10 * seed : null]);
  return min([price(ids.solv), catalyst != null ? catalyst + 75 : null]);
}

// Per tier: Reforging Solvent, Chemical Catalyst, Fish Oil, seeds (Embergrain, Starbulb, Wispweave)
const ROLL_SOLVENT_IDS = {
  2:  { solv: '782755200',  cat: '283591176',  oil: '2110010',    seeds: ['2100005', '2100008', '2100015'] },
  3:  { solv: '1014472344', cat: '1020188259', oil: '3110010',    seeds: ['3100005', '3100008', '3100015'] },
  4:  { solv: '1866006436', cat: '98643046',   oil: '4110010',    seeds: ['4100005', '4100008', '4100015'] },
  5:  { solv: '1336640512', cat: '1030159712', oil: '5110010',    seeds: ['5100005', '5100008', '5100015'] },
  6:  { solv: '479733233',  cat: '389773215',  oil: '6110010',    seeds: ['6100005', '6100008', '6100015'] },
  7:  { solv: '1639666736', cat: '1569513170', oil: '793439431',  seeds: ['1008417993', '2115422084', '53729166'] },
  8:  { solv: '2081179538', cat: '1359102754', oil: '9679815',    seeds: ['1024977657', '757946117', '2129960803'] },
  9:  { solv: '1047477197', cat: '1527038072', oil: '1491156124', seeds: ['2120609742', '1537113956', '1530487215'] },
  10: { solv: '214980690',  cat: '391105297',  oil: '1096168904', seeds: ['1239830729', '21938971', '1181587439'] },
};

/** The move a plan makes first with a piece held at (t, q), and how the plan splits such pieces between moves
 *  (a sale is capped at one per finished piece, so it rarely leads). Returns { move, split: [{ a, share }] } or null.
 *  keep: the piece is worn or equipped, so only moves that never make it worse count (upgrade: a tier up, same
 *  quality or better; reroll: a miss gives it back); null when the plan would scrap or sell it. */
function rollFirstMove(plan, t, q, keep = false) {
  const at = plan.moves.filter(m => m.t === t && m.q === q && m.a !== 'fscrap' && plan.x[m.name] > 1e-6 &&
                                    (!keep || m.a === 'upgrade' || m.a === 'reroll'));
  if (!at.length) return null;
  const total = at.reduce((n, m) => n + plan.x[m.name], 0);
  return { move: at.reduce((a, b) => plan.x[b.name] > plan.x[a.name] ? b : a),
           split: at.map(m => ({ a: m.a, share: plan.x[m.name] / total })) };
}

/** What a spare piece fetches, for cheapestRoll's sell(): a buy order (sure) when it beats listing; else listed at
 *  the 30-day average, selling within a week with chance last week's sales / (competing listings + 1).
 *  v: { avg, week, listings, bid } or null. Returns { price, p, bid? } or null. */
function rollSaleOdds(v) {
  if (!v) return null;
  const p = Math.min(1, v.week / (v.listings + 1));
  if (v.bid && v.bid >= p * v.avg) return { price: v.bid, p: 1, bid: true };
  return p > 0 && v.avg > 0 ? { price: v.avg, p } : null;
}
