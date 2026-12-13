"""
Build data/market_snapshot.json: order books and recent sales for every item a
chain-calc route yields or buys, so the Best Items page can rank thousands of
items per request without live calls.

  books: {item_id: {'ask', 'bid', 'bids': [(price, units)] best first}}
         from the live sell/buy order tables (relay: two queries per region,
         summed over all regions like BitJita's order books). Package buy orders
         count per unit, as in _market.order_book.
  sales: {item_id: _market.recent_sales()} from BitJita, only for products that
         have an order now (BitJita has no bulk trade history).
Keeps the previous snapshot if the relay can't be read.
"""

import json
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent / 'api'))
from _lib import load_game_data, load_recipes_cache
from _market import all_recent_sales
from _relay import RegionRelay, short_error
from build_sailing_cargo import REGIONS
from chain_calc import TOOL_PARAM_MAP, resolve_all_methods

OUT_FILE = Path(__file__).parent.parent / 'data' / 'market_snapshot.json'
MAX_BIDS = 20
ITEM, CARGO = 0, 1   # order rows' item_type
# sell/buy_order_state columns: entity_id, owner, claim, item_id, item_type, price_threshold, quantity, timestamp, stored_coins
COL_ID, COL_TYPE, COL_PRICE, COL_QTY = 3, 4, 5, 6


def chain_items(game_data):
    """Every item the chain calc has a route for."""
    return sorted(set().union(*(game_data.get(t, {}) for t in
                                ('extraction_by_item', 'cargo_by_item', 'item_chain_by_item', 'item_to_item_crafting'))))


def route_items(game_data, recipes):
    """(products, bought ingredients) over every route, with generous gear and max Sailing so all show up."""
    powers  = {tt: 20 for tt in TOOL_PARAM_MAP}
    sailing = {'level': 200, 'ship_speed': 30, 'region': ''}
    products, ingredients = set(), set()
    for iid in chain_items(game_data):
        try:
            methods = resolve_all_methods(iid, 100, powers, 1.0, 1.0, game_data, recipes, sailing, 1.0)
        except Exception:
            continue
        for m in methods:
            products |= {str(p) for p in m.get('products', {})}
            ingredients |= {str(x['item_id']) for x in m.get('external_ingredients', []) if x.get('item_id')}
    return products, ingredients


def package_ratios(game_data):
    """{package cargo id: (item id, items per package)} from the Unpack recipes."""
    out = {}
    for sid, recipes in game_data.get('item_to_item_crafting', {}).items():
        for r in recipes:
            if 'Unpack' not in r.get('recipe_name', ''):
                continue
            for c in r.get('consumed', []):
                if c.get('item_type') == 'Cargo' and c.get('quantity'):
                    out[str(c['item_id'])] = (sid, r.get('output_quantity', 1) / c['quantity'])
    return out


def relay_books(packages):
    """Order books summed over every region, or None if fewer than half the regions answered."""
    asks, bids, read = defaultdict(list), defaultdict(list), 0
    for region in REGIONS:
        try:
            with RegionRelay(region) as relay:
                tables = relay.snapshot(['SELECT * FROM sell_order_state', 'SELECT * FROM buy_order_state'])
        except Exception as e:
            print(f'  R{region}: {short_error(e)}')
            continue
        read += 1
        for row in tables.get('sell_order_state', []):
            if row[COL_TYPE] == ITEM:
                asks[str(row[COL_ID])].append(row[COL_PRICE])
        for row in tables.get('buy_order_state', []):
            iid, price, qty = str(row[COL_ID]), float(row[COL_PRICE]), int(row[COL_QTY])
            if row[COL_TYPE] == ITEM:
                bids[iid].append((price, qty))
            elif row[COL_TYPE] == CARGO and iid in packages:
                item, ratio = packages[iid]
                bids[item].append((price / ratio, qty * ratio))
    print(f'Read {read}/{len(REGIONS)} regions')
    if read < len(REGIONS) / 2:
        return None
    books = {}
    for iid in asks.keys() | bids.keys():
        b = sorted(bids[iid], reverse=True)
        books[iid] = {'ask': min(asks[iid]) if asks[iid] else None,
                      'bid': b[0][0] if b else None, 'bids': b[:MAX_BIDS]}
    return books


def main():
    game_data, recipes = load_game_data(), load_recipes_cache()
    products, ingredients = route_items(game_data, recipes)
    books = relay_books(package_ratios(game_data))
    if books is None:
        sys.exit('Relay unreadable: keeping the previous snapshot')
    wanted = products | ingredients
    books = {k: v for k, v in books.items() if k in wanted}
    traded = products & books.keys()
    print(f'{len(products)} products, {len(books)} with orders; fetching sales for {len(traded)}', flush=True)
    sales = all_recent_sales(traded)
    print(f'{sum(s is not None for s in sales.values())}/{len(traded)} sales histories')
    OUT_FILE.write_text(json.dumps({
        'generated': datetime.now(timezone.utc).isoformat(timespec='seconds'),
        'books': books,
        'sales': {k: v for k, v in sales.items() if v},
    }, separators=(',', ':')))


if __name__ == '__main__':
    main()
