// Checks roll_lp.js against answers worked out by hand. Needs the `highs` npm package:
//   npm install --no-save highs && node scripts/check_roll_lp.cjs
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');

(async () => {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'roll_lp.js'), 'utf8') +
    '\n;globalThis.useSolver = h => { rollSolver = h; };', ctx);
  ctx.useSolver(await require('highs')());
  const roll = opts => ctx.cheapestRoll({ craft: t => ({ 1: 100, 2: 200 })[t], solvent: () => 0, ...opts });
  const near = (got, want, what) => assert(Math.abs(got - want) < 1e-6, `${what}: got ${got}, want ${want}`);

  // T2 Uncommon, rolling only: each chain costs 100 + 200 and lands Uncommon 30% of the time.
  near(roll({ E: 2, target: 'Uncommon', rerolls: false }).cost, 300 / 0.3, 'roll only');

  // With free solvent: a T2 Common reroll needs 3 scrap at 30%, so 10 scrap per success, and a scrapped
  // T2 Common gives 1. Rerolling a share f of the Commons needs 1 - f >= 10f, so f = 1/11 at best and
  // a finished tool costs 300 / (0.3 + 0.7/11) = 300 * 11/4.
  const plan = roll({ E: 2, target: 'Uncommon' });
  near(plan.cost, 300 * 11 / 4, 'rerolls with own scrap');
  near(plan.tiers[2].used, plan.tiers[2].made, 'scrap used = scrap made');

  // A tool already at the target costs nothing more; one whose quality its tier can't hold is refused.
  near(roll({ E: 2, target: 'Uncommon', start: [2, 'Uncommon'] }).cost, 0, 'already done');
  assert.strictEqual(roll({ E: 2, target: 'Uncommon', start: [1, 'Uncommon'] }), null, 'invalid start');

  // 10 T2 scrap on hand covers one T2 Common reroll stream: from a held T2 Common, rerolling until Uncommon
  // uses 10 scrap on average and no crafts, so it costs nothing (free solvent here).
  near(roll({ E: 2, target: 'Uncommon', start: [2, 'Common'], scrapStock: { 2: 10 } }).cost, 0, 'scrap on hand');
  // A held T1 isn't crafted again: 200 for the upgrade, then the plan above costs 300 * 11/4 per later chain.
  near(roll({ E: 2, target: 'Uncommon', start: [1, 'Common'], fresh: false }).cost, plan.cost - 100, 'held T1');

  // Selling: a T2 Common sold for 50 offsets a scrapped chain's restart. Rolling only, a chain costs 300 and the
  // 0.7 that land Common are sold once per finished tool: 300/0.3 - 50 (cap of one sale per finished tool).
  near(roll({ E: 2, target: 'Uncommon', rerolls: false, sell: () => 50 }).cost, 300 / 0.3 - 50, 'sure sale');
  // Listed with a 50% chance: worth 25 on average, and the unsold half is scrapped (no rerolls, so scrap is idle).
  near(roll({ E: 2, target: 'Uncommon', rerolls: false, sell: () => ({ price: 50, p: 0.5 }) }).cost, 300 / 0.3 - 25, 'maybe sale');

  // A kept piece is never scrapped: with no scrap on hand it can't be rerolled, so there's no plan; with 10 it's free.
  assert.strictEqual(roll({ E: 2, target: 'Uncommon', start: [2, 'Common'], keep: true }), null, 'keep, no scrap');
  near(roll({ E: 2, target: 'Uncommon', start: [2, 'Common'], keep: true, scrapStock: { 2: 10 } }).cost, 0, 'keep, scrap on hand');

  console.log('roll_lp.js: all checks pass');
})().catch(e => { console.error(e.message); process.exit(1); });
