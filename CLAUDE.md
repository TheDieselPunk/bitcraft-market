# Bitcraft Effort — Claude Notes

## Fetching from the BitJita API

The bitjita.com site returns HTML for browser URLs. Always use the `/api/items/<id>` endpoint and include these headers:

```python
headers = {'User-Agent': 'BitJita (Billard)', 'Accept': 'application/json'}
```

- Item page URL: `https://bitjita.com/items/<id>` → returns HTML (useless)
- API endpoint: `https://bitjita.com/api/items/<id>` → returns JSON with `item`, `equipmentStats`, `craftingRecipes`, etc.
- Market search: `https://bitjita.com/api/market?q=<name>&limit=100` → returns `data.items[]` with id, name, rarityStr, etc.

When a user provides a bitjita.com URL, extract the item ID and hit `/api/items/<id>` with the headers above.

## Live game DB (relay) — CI build scripts only

`scripts/_relay.py` (`RegionRelay`) reads the live region databases over SpacetimeDB's JSON
websocket protocol. Used by `build_live_nodes.py`, `build_sailing_cargo.py` and `build_market_snapshot.py`
(`sell_order_state` / `buy_order_state`: whole order books in two queries per region; `item_type` 0 = item, 1 = cargo); the Vercel API
stays on BitJita REST (no websockets per request).

- **bitcraftsync first:** `wss://relay.bitcraftsync.app:{3000+region}/v1/database/idc-{region}/subscribe`.
  Rows come as JSON objects; `_light()` turns them into BitJita's light lists (column order is the same).
  Bad queries come back as a `TransactionUpdate` with `status.Failed`, not `SubscriptionError`.
- **BitJita fallback:** `wss://relay.bitjita.com/v1/database/idc-{region}/subscribe` when bitcraftsync
  fails; after a 429 the rest of the run uses BitJita only.
- DB names are `idc-{region}` since the launch world (2026-11-14); `bitcraft-live-{region}` is 404.
  Mainland regions: 7, 8, 9, 12, 13, 14, 17, 18, 19 (`/health` lists them).
- bitcraftsync's rules (`relay.bitcraftsync.app/llms.txt`): read-only, subscriptions only, cache ≥ 1 min,
  no polling loops. Keep it to one connection per region (re-`Subscribe` on it for each query) and a
  pause between connections.
- Keep result sets small: counting every node of a common type is millions of rows (the mirror dropped
  the connection after 659k). `build_live_nodes.py` samples map rows first
  (`location_state.chunk_index` = z·1000 + x + 1; region bounds from `world_region_state`).
- `resource_count` exists but is private (not readable).
