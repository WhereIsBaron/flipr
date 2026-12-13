# Architecture summary: flipr-public (FLIPR userscript)

## Shape
- One file, `flipr.user.js` (11,776 lines), one async IIFE. No imports, no build step, no tests in this repository. 57 significant functions and ~353 declarations total.
- Runs in Torn's page context on desktop (Tampermonkey/Greasemonkey) and in the Torn PDA webview. Read-only inside Torn: it never clicks, submits or fills a Torn field.

## Entry points
- The IIFE itself at script load; init runs near the end of the file (panel build, event wiring, observers, poll loop).
- DOM observers on purchasable/item pages (purchase confirmation text capture, price-field binding, trade page watcher).
- `pollLog` on an interval (rolling lookback window over the Torn v2 API log), plus first-run backfill.
- Storage events (GM storage change listener) for multi-tab/cross-device updates.
- Optional cloud sync pull/push and debug upload.
- On-page helpers: Item Market price poll (600 ms while a listing dialog is bound), trade poll (700 ms on trade.php), Market Quality overlay fetch hook.

## Trust boundaries
- **Torn page DOM (untrusted-ish):** item names, prices, quantities, trade columns are parsed from text; a malicious or odd page could feed surprising strings. Data is normally inserted with `textContent`, not `innerHTML`.
- **Torn API log JSON (semi-trusted):** field shapes are probed, not assumed; entries drive lots, sales, trades, museum exchanges, mugs, item uses.
- **Item catalog (api.torn.com items + yata.yt):** names and market values, cached locally.
- **Firestore cloud sync (own account data):** snapshot is applied into local storage; chunking and partial-snapshot refusal exist.
- **Debug upload (opt-in):** debug export must never contain the API key.

## Data stores
- GM storage / localStorage, keys prefixed `flipr_` (`flipr_lots_v1`, `flipr_sales_v1`, `flipr_processed_log_ids_v1`, `flipr_settings_v1`, `flipr_pending_tickets_v2`, `flipr_disposals_v1`, `flipr_sell_bench_v1`, `flipr_backfill_v1`, `flipr_log_state_v1`, ...).
- Optional IndexedDB (`flipr_idb`, opt-in on PDA) as a write-behind cache in front of localStorage.
- Firestore REST document(s) for cloud sync; one debug document.

## External calls
- `api.torn.com` (user basic/log, torn items, inventory when checking).
- `yata.yt` (item catalog extension).
- Firebase Firestore REST + Google OAuth token refresh (opt-in cloud sync), debug upload endpoint.

## Auth model
- Torn API key: entered by the user, stored locally, never uploaded (cloud sync signs in separately).
- Cloud sync: Google refresh token stored locally, exchanged for short-lived id tokens.
- No server of the project's own.

## Test layout
- None in this repository. The private workshop repo holds `flipr/public/test-flipr.js` (a node self-check harness).

## Threat model (brief - no SECURITY_MODEL.md exists)
1. XSS / markup injection into the Torn page from item names or log fields.
2. API key or cloud token exfiltration (debug export, logs, cloud documents).
3. Cloud data exposure through wrong Firestore rules or wrong uid handling.
4. Data loss: storage quota failures, write-behind IndexedDB, multi-tab lost updates.
5. Parser confusion: a page or log shape that makes FLIPR book a wrong item, price or quantity.
6. Untrusted cross-tab input through shared storage keys.
