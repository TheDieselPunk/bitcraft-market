"""
GET /api/best_items?username=<name>
    The player's gear for ranking: {name, gear, total}. gear = tool powers (crits
    from owned rings/trinkets included), tool levels, skill levels and sailing.

GET /api/best_items?gear=<json>&offset=0&limit=250[&hours=8&share=0.25&window=7
                    &gather_speed=1&craft_speed=1&move_speed=1&node_min=0]
    Ranks items [offset, offset+limit) of the chain-calc item list (the page asks for
    every slice in parallel to stay inside the function time limit). Each item the
    gear can make is sized to `hours` of work and priced from data/market_snapshot.json:
      gph_real    — listings only sell `share` of what buyers took in the last `window`
                    days; the rest goes into lower buy orders (see _market.sell_capped)
      gph_instant — everything into today's buy orders
      gph_listed  — everything listed at the lowest ask and assumed sold
    External ingredients are bought at the ask. One row per item: its best method.
"""

import json
import os
import sys
from http.server import BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

sys.path.insert(0, os.path.dirname(__file__))
from _lib import (api_get, cors_headers, get_player_id, get_toolbelt, load_game_data,
                  load_recipes_cache, load_sailing_data)
from _market import sell_capped, sell_instant, sell_listed
from chain_calc import TOOL_PARAM_MAP, item_name, resolve_all_methods
from skill_planner import get_player_xp, load_levels, xp_to_level

DATA_DIR = os.path.join(os.path.dirname(__file__), '..', 'data')
BASE_CRIT_MULT = 0.5  # same as chain_calc.html
SKILL_OF_TOOL = {1: 'Forestry', 2: 'Carpentry', 3: 'Masonry', 4: 'Mining', 5: 'Smithing',
                 6: 'Leatherworking', 7: 'Hunting', 8: 'Tailoring', 9: 'Farming', 10: 'Fishing',
                 11: 'Cooking', 12: 'Foraging', 13: 'Scholar', 14: 'Construction'}
SOURCE_TABLES = ('extraction_by_item', 'cargo_by_item', 'item_chain_by_item', 'item_to_item_crafting')
EMPTY_BOOK = {'ask': None, 'bid': None, 'bids': [], 'name': None}


def _crit(entry):
    chance, mult = {}, {}
    for s in entry.get('stats', []):
        if s['id'].endswith('CritChance'):
            chance[s['id'][:-len('CritChance')]] = s['value']
        if s['id'].endswith('CritMultiplier'):
            mult[s['id'][:-len('CritMultiplier')]] = s['value']
    return chance, mult


def crit_multiplier(skill, rings, trinkets):
    """Expected power factor from crits: best owned ring × trinket pair (as critMultiplier() in chain_calc.html)."""
    best = 1.0
    for rc, rm in [({}, {})] + rings:
        for tc, tm in [({}, {})] + trinkets:
            chance = rc.get(skill, 0) + tc.get(skill, 0)
            best = max(best, 1 + chance * (BASE_CRIT_MULT + rm.get(skill, 0) + tm.get(skill, 0)))
    return best


def player_gear(username):
    pid, name = get_player_id(username)
    if not pid:
        return None, None
    tools = get_toolbelt(pid)
    table = load_levels()
    skills = {sid: xp_to_level(xp, table) for sid, xp in get_player_xp(pid).items()}

    inv = api_get(f'/api/players/{pid}/inventories')
    worn = api_get(f'/api/players/{pid}/equipment').get('equipment', [])
    owned = set(inv.get('items', {})) | {str(e['item']['id']) for e in worn if e.get('item')}
    with open(os.path.join(DATA_DIR, 'equipment_data.json')) as f:
        catalog = json.load(f).get('equipment', {})
    rings    = [_crit(e) for e in catalog.get('jewelry', []) if str(e['id']) in owned]
    trinkets = [_crit(e) for e in catalog.get('trinket', []) if str(e['id']) in owned]

    powers = {tt: max(tools[tt]['power'], 1) * crit_multiplier(SKILL_OF_TOOL[tt], rings, trinkets)
              if tt in tools else 1 for tt in TOOL_PARAM_MAP}

    vault = {str(c['id']) for c in api_get(f'/api/players/{pid}/vault').get('collectibles', [])}
    ship = next((s for s in (load_sailing_data() or {}).get('ships', []) if s['collectible_id'] in vault), None)
    return name, {
        'powers':      powers,
        'tool_levels': {tt: t['level'] for tt, t in tools.items()},
        'skills':      skills,
        'sailing':     {'level': skills.get(21, 0), 'ship_speed': ship['ocean_speed'] if ship else 0,
                        'ship': ship['name'] if ship else None, 'region': ''},
    }


def chain_items(game_data):
    """Every item the chain calc has a route for, in a fixed order the page can slice."""
    return sorted(set().union(*(game_data.get(t, {}) for t in SOURCE_TABLES)))


def can_make(iid, game_data, tool_levels, skills):
    """Player meets the tool and skill level of at least one way to make the item."""
    # shortcut: checks only the item's own last step, not every intermediate; inputs are normally same-or-lower tier
    def ok(e):
        return (all(tool_levels.get(r['tool_type'], 0) >= r.get('level', 0) for r in e.get('tool_requirements', []))
                and all(skills.get(r['skill_id'], 0) >= r['level'] for r in e.get('level_requirements', [])))
    return any(isinstance(e, dict) and ok(e)
               for t in SOURCE_TABLES for e in game_data.get(t, {}).get(iid, []))


def load_snapshot():
    with open(os.path.join(DATA_DIR, 'market_snapshot.json')) as f:
        snap = json.load(f)
    for s in snap['sales'].values():  # JSON turned the day windows into strings
        s['units'] = {int(d): u for d, u in s['units'].items()}
    return snap


def run_hours(m, qty, node_min):
    """Hours a method takes, plus walking between nodes (as methodEconomics() in chain_calc.html)."""
    sails = any(s.get('type') in ('sail', 'prospect') for s in m.get('steps', []))
    ipn = m.get('items_per_full_node')
    nodes = qty / ipn if ipn and not sails else 0
    return (m['total_time_seconds'] + nodes * node_min * 60) / 3600


def price(m, books, sales, share, window):
    """(gold real, gold instant, gold listed, external cost, unpriced, units buyers took of the target)."""
    real = instant = listed = 0.0
    for iid, qty in m.get('products', {}).items():
        book = books.get(str(iid), EMPTY_BOOK)
        gold, _ = sell_instant(book, qty)
        instant += gold
        listed += sell_listed(book, qty)
        recent = sales.get(str(iid))
        list_price = book['ask'] or (recent or {}).get('avg_30d')
        real += (sell_capped(book, qty, share * recent['units'][window], list_price)[0]
                 if recent and list_price else gold)
    cost, unpriced = 0.0, []
    for x in m.get('external_ingredients', []):
        ask = books.get(str(x.get('item_id')), EMPTY_BOOK)['ask']
        if ask:
            cost += ask * x['quantity']
        else:
            unpriced.append(x['item_name'])
    return real, instant, listed, cost, unpriced


def rank(ids, gear, hours, share, window, gather_speed, craft_speed, move_speed, node_min):
    game_data, recipes = load_game_data(), load_recipes_cache()
    snap = load_snapshot()
    books, sales = snap['books'], snap['sales']
    powers      = {int(k): float(v) for k, v in gear['powers'].items()}
    tool_levels = {int(k): v for k, v in gear['tool_levels'].items()}
    skills      = {int(k): v for k, v in gear['skills'].items()}
    sailing     = gear['sailing']

    def resolve(iid, qty):
        return resolve_all_methods(iid, qty, powers, gather_speed, craft_speed, game_data, recipes,
                                   sailing, move_speed)

    rows = []
    for iid in ids:
        if not can_make(iid, game_data, tool_levels, skills):
            continue
        try:
            probes = resolve(iid, 100)
        except Exception:
            continue
        best = None
        for probe in probes:
            per_unit = run_hours(probe, 100, node_min) / 100
            if per_unit <= 0:
                continue
            qty = max(1, round(hours / per_unit))
            # Re-resolve at the run's size: node counts, bait and co-products don't scale exactly
            try:
                m = next((x for x in resolve(iid, qty) if x['method_name'] == probe['method_name']
                          and x['node_label'] == probe['node_label']), None)
            except Exception:
                m = None
            h = m and run_hours(m, qty, node_min)
            if not h:
                continue
            real, instant, listed, cost, unpriced = price(m, books, sales, share, window)
            row = {
                'item_id': iid, 'item': item_name(iid, recipes, game_data),
                'method': m['method_name'], 'node': m['node_label'],
                'qty': qty, 'hours': h,
                'gph_real': (real - cost) / h, 'gph_instant': (instant - cost) / h,
                'gph_listed': (listed - cost) / h,
                'sold': (sales.get(iid) or {}).get('units', {}).get(window),
                'ask': books.get(iid, EMPTY_BOOK)['ask'], 'bid': books.get(iid, EMPTY_BOOK)['bid'],
                'unpriced': unpriced,
                # Same node and yields = same run (a wreck route is listed under every item it drops)
                'route': m['node_label'] + '|' + ','.join(sorted(map(str, m.get('products', {})))),
            }
            if not best or row['gph_real'] > best['gph_real']:
                best = row
        if best:
            rows.append(best)
    return rows, snap['generated']


class handler(BaseHTTPRequestHandler):
    def do_OPTIONS(self):
        self._send(200, {})

    def do_GET(self):
        params = parse_qs(urlparse(self.path).query)

        def _p(name, default=None):
            return params.get(name, [default])[0]

        username = (_p('username') or '').strip()
        if username:
            try:
                name, gear = player_gear(username)
            except Exception as exc:
                self._send(502, {'error': f'BitJita lookup failed: {exc}'})
                return
            if not gear:
                self._send(404, {'error': f'Player {username!r} not found'})
                return
            self._send(200, {'name': name, 'gear': gear, 'total': len(chain_items(load_game_data()))})
            return

        try:
            gear = json.loads(_p('gear') or '')
            assert {'powers', 'tool_levels', 'skills', 'sailing'} <= gear.keys()
            offset, limit = int(_p('offset', '0')), min(int(_p('limit', '250')), 1000)
            hours  = float(_p('hours', '8'))
            share  = float(_p('share', '0.25'))
            window = int(_p('window', '7'))
            speeds = [float(_p(k, '1')) for k in ('gather_speed', 'craft_speed', 'move_speed')]
            node_min = float(_p('node_min', '0'))
            assert hours > 0 and 0 < share <= 1 and window in (1, 7, 30) and min(speeds) > 0 and node_min >= 0
        except (ValueError, AssertionError, AttributeError, TypeError):
            self._send(400, {'error': 'Pass username=, or gear= (from the username call) with valid numbers'})
            return

        try:
            ids = chain_items(load_game_data())[offset:offset + limit]
            rows, generated = rank(ids, gear, hours, share, window, *speeds, node_min)
        except FileNotFoundError:
            self._send(503, {'error': 'No market snapshot yet (data/market_snapshot.json)'})
            return
        self._send(200, {'items': rows, 'snapshot': generated})

    def _send(self, status, body):
        payload = json.dumps(body).encode()
        self.send_response(status)
        for k, v in cors_headers().items():
            self.send_header(k, v)
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format, *args):
        pass
