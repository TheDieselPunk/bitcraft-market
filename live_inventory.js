// live_inventory.js — a player's live item counts from the game's relay (borrowed from BitcraftTasks' app.js).
// The relays stream the game's tables over SpacetimeDB's v1 JSON protocol, one database per region.
// bitcraftsync first (BitJita's relay reads through it), BitJita's as backup; a dropped feed retries with backoff.
// Only containers in the player's current region are seen: banks in other regions are not.
//
//   const feed = liveInventory(playerId, regionId, (counts, equipped, worn) => ..., status => ...);   feed.stop();
//   counts: {item_id: qty} over pockets, toolbelt and every bank/stash the player owns there (items only, no cargo)
//   equipped: {item_id: qty} on the toolbelt alone (also in counts)
//   worn: {item_id: qty} of gear the player wears (equipment_state; not in counts)
//   status: 'connecting' | 'live' | 'retrying'

const LIVE_RELAYS = [{ host: 'relay.bitcraftsync.app', portBase: 3000 }, { host: 'relay.bitjita.com' }];
const LIVE_INV_COLS = ['entity_id', 'pockets', 'inventory_index', 'cargo_index', 'owner_entity_id', 'player_owner_entity_id'];
const LIVE_EQUIP_COLS = ['entity_id', 'equipment_slots'];

function liveInventory(playerId, regionId, onCounts, onStatus = () => {}) {
  const bags = new Map();   // entity_id → {items: {item_id: qty}, belt}
  let worn = {};
  let ws = null, fails = 0, stopped = false, timer = null;

  const url = i => {
    const r = LIVE_RELAYS[i], port = r.portBase ? `:${r.portBase + Number(regionId)}` : '';
    return `wss://${r.host}${port}/v1/database/idc-${regionId}/subscribe?compression=None&light=true`;
  };

  function connect(i) {
    if (stopped) return;
    onStatus(fails ? 'retrying' : 'connecting');
    let sock;
    try { sock = new WebSocket(url(i), ['v1.json.spacetimedb']); } catch { next(i); return; }
    ws = sock;
    sock.onopen = () => sock.send(JSON.stringify({ Subscribe: { request_id: 1, query_strings: [
      `SELECT * FROM inventory_state WHERE owner_entity_id = ${playerId}`,          // pockets, toolbelt, wallet
      `SELECT * FROM inventory_state WHERE player_owner_entity_id = ${playerId}`,   // banks and stashes
      `SELECT * FROM equipment_state WHERE entity_id = ${playerId}`,               // worn gear
    ] } }));
    sock.onmessage = e => message(sock, e.data);
    sock.onclose = () => {
      if (ws !== sock || stopped) return;
      if (sock.gotData) retry(); else next(i);   // never answered: try the next relay now
    };
  }
  function next(i) { if (i + 1 < LIVE_RELAYS.length) connect(i + 1); else retry(); }
  function retry() {
    ws = null; fails++;
    onStatus('retrying');
    clearTimeout(timer);
    timer = setTimeout(() => connect(0), Math.min(30000, 1000 * 2 ** Math.min(fails, 5)));
  }

  function message(sock, raw) {
    if (ws !== sock) return;
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.SubscriptionError) { sock.close(); return; }
    const initial = msg.InitialSubscription?.database_update;
    const update  = msg.TransactionUpdateLight?.update ?? msg.TransactionUpdate?.status?.Committed;
    if (!initial && !update) return;
    if (initial) { bags.clear(); worn = {}; sock.gotData = true; fails = 0; onStatus('live'); }
    let changed = !!initial;
    for (const table of (initial || update).tables || []) {
      if (table.table_name === 'equipment_state') {
        // a slot is [contents, slot type]: shaped like a pocket, contents first
        for (const u of table.updates || []) for (const r of u.inserts || []) {
          const v = liveRow(r, LIVE_EQUIP_COLS);
          if (v) worn = liveBagItems((Array.isArray(v[1]) ? v[1] : Object.values(v[1] || {})).map(sl => [0, (Array.isArray(sl) ? sl : Object.values(sl))[0]]));
          changed = true;
        }
        continue;
      }
      if (table.table_name !== 'inventory_state') continue;
      for (const u of table.updates || []) {
        for (const r of u.deletes || []) { const v = liveRow(r); if (v) bags.delete(String(v[0])); }
        for (const r of u.inserts || []) { const v = liveRow(r); if (v) bags.set(String(v[0]), { items: liveBagItems(v[1]), belt: v[2] === 1 && String(v[4]) === String(playerId) }); }
        changed = true;
      }
    }
    if (!changed) return;
    const counts = {}, equipped = {};
    for (const { items, belt } of bags.values()) for (const [id, n] of Object.entries(items)) {
      counts[id] = (counts[id] || 0) + n;
      if (belt) equipped[id] = (equipped[id] || 0) + n;   // the toolbelt is the player's inventory_index 1
    }
    onCounts(counts, equipped, worn);
  }

  connect(0);
  return { stop() { stopped = true; clearTimeout(timer); if (ws) { ws.onclose = null; ws.close(); } ws = null; } };
}

// A row as an array in column order: BitJita's relay sends arrays, bitcraftsync's objects. Entity ids are too
// big for JS numbers, so they are read as strings.
function liveRow(r, cols = LIVE_INV_COLS) {
  let v = r;
  if (typeof r === 'string') {
    try { v = JSON.parse(r.replace(/([:[,])(-?\d{16,})(?=[,}\]])/g, '$1"$2"')); } catch { return null; }
  }
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object' && cols.every(c => c in v)) return cols.map(c => v[c]);
  return null;
}

// {item_id: qty} in one container. A pocket is [volume, contents, locked]; contents is an option,
// [0, [item_id, quantity, item_type, durability]] when filled; item_type [0, []] is an item, [1, []] cargo.
// bitcraftsync may nest objects instead ({some: …}, {Cargo: {}}): read by value order either way.
function liveBagItems(pockets) {
  const items = {};
  const arr = v => Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : null;
  for (const p of arr(pockets) || []) {
    const c = arr(p)?.[1];
    const some = Array.isArray(c) ? (c[0] === 0 ? c[1] : null) : c?.some;
    const it = arr(some);
    if (!it) continue;
    const [id, qty, type] = it;
    if (Array.isArray(type) ? type[0] !== 0 : type && typeof type === 'object' && 'Cargo' in type) continue;   // cargo ids can collide with item ids
    items[String(id)] = (items[String(id)] || 0) + (Number(qty) || 0);
  }
  return items;
}
