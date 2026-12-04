"""
GET /api/armor_upgrades?username=<name>

For each clothing set (Leather: gathering, Woven: crafting) and slot, finds the player's best
piece (worn or in their inventories, ranked by the set's speed stat) and the market listings of
the same set and slot that beat it.

Returns:
  {
    player: {id, username}, fetched_at, truncated,
    groups: [{set, stat, slot,
              current: {item_id, name, tier, rarity, value} | null,
              candidates: [{item_id, name, tier, rarity, value,
                            orders: [{price, qty, regionId, regionName, claimName, seller}]}]}]
  }

Verdicts are worked out in the page (armor_upgrades.html).
"""

import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

sys.path.insert(0, os.path.dirname(__file__))
from _lib import api_get, get_player_id, cors_headers
from tool_upgrades import fetch_orders

EQUIP_PATH = os.path.join(os.path.dirname(__file__), '..', 'data', 'equipment_data.json')
SETS = {'Leather': 'GatheringSpeed', 'Woven': 'CraftingSpeed'}
SLOTS = ['head', 'torso', 'hands', 'belt', 'legs', 'feet']
MAX_CANDIDATES = 150

_PIECES = None


def load_pieces():
    """{item_id: {name, set, slot, tier, rarity, value}} for every leather and woven piece."""
    global _PIECES
    if _PIECES is None:
        with open(EQUIP_PATH, encoding='utf-8') as f:
            equipment = json.load(f)['equipment']
        _PIECES = {}
        for slot in SLOTS:
            for e in equipment.get(slot, []):
                kind = next((s for s in SETS if f' {s} ' in e['name']), None)
                value = next((s['value'] for s in e['stats'] if kind and s['id'] == SETS[kind]), None)
                if value is None:
                    continue
                _PIECES[e['id']] = {'name': e['name'], 'set': kind, 'slot': slot, 'tier': e['tier'],
                                    'rarity': e['rarity_str'], 'value': value}
    return _PIECES


def owned_item_ids(inv, equip):
    ids = [str(s['item']['id']) for s in equip.get('equipment', []) if s.get('item')]
    for bag in inv.get('inventories', []):
        for pocket in bag.get('pockets', []):
            if pocket.get('contents'):
                ids.append(str(pocket['contents']['itemId']))
    return ids


def summary(iid, p):
    return {'item_id': iid, 'name': p['name'], 'tier': p['tier'], 'rarity': p['rarity'], 'value': p['value']}


def build(username):
    pieces = load_pieces()
    player_id, found = get_player_id(username)
    if not player_id:
        return 404, {'error': f'Player "{username}" not found'}
    username = found

    with ThreadPoolExecutor(max_workers=3) as ex:
        f_inv = ex.submit(api_get, f'/api/players/{player_id}/inventories')
        f_eq = ex.submit(api_get, f'/api/players/{player_id}/equipment')
        f_market = ex.submit(api_get, '/api/market', {'hasSellOrders': 'true', 'limit': 5000})
        inv, equip, market = f_inv.result(), f_eq.result(), f_market.result()

    listed = {str(it['id']) for it in market.get('data', {}).get('items', [])} & set(pieces)

    current = {}  # (set, slot) -> best owned item id
    for iid in owned_item_ids(inv, equip):
        p = pieces.get(iid)
        key = p and (p['set'], p['slot'])
        if p and (key not in current or p['value'] > pieces[current[key]]['value']):
            current[key] = iid

    groups, wanted = [], []
    for kind, stat in SETS.items():
        for slot in SLOTS:
            cur = current.get((kind, slot))
            cur_value = pieces[cur]['value'] if cur else 0
            cands = [iid for iid in listed if pieces[iid]['set'] == kind and pieces[iid]['slot'] == slot
                     and pieces[iid]['value'] > cur_value]
            wanted.extend(cands)
            groups.append({'set': kind, 'stat': stat, 'slot': slot,
                           'current': summary(cur, pieces[cur]) if cur else None, 'candidates': cands})

    wanted.sort(key=lambda iid: pieces[iid]['value'])
    truncated = len(wanted) > MAX_CANDIDATES
    with ThreadPoolExecutor(max_workers=16) as ex:
        orders = dict(ex.map(fetch_orders, wanted[:MAX_CANDIDATES]))

    for g in groups:
        g['candidates'] = sorted(
            ({**summary(iid, pieces[iid]), 'orders': orders[iid]} for iid in g['candidates'] if orders.get(iid)),
            key=lambda c: (c['value'], c['orders'][0]['price']))

    return 200, {
        'player': {'id': player_id, 'username': username},
        'fetched_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'truncated': truncated,
        'groups': groups,
    }


class handler(BaseHTTPRequestHandler):
    def do_OPTIONS(self):
        self._send(200, {})

    def do_GET(self):
        username = parse_qs(urlparse(self.path).query).get('username', [''])[0].strip()
        if not username:
            self._send(400, {'error': 'username parameter is required'})
            return
        try:
            self._send(*build(username))
        except Exception as e:
            self._send(500, {'error': str(e)})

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
