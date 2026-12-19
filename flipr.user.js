// ==UserScript==
// @name         FLIPR: Flip Profit Tracker
// @namespace    http://torn.city.com.dot.com.com
// @version      2.64.3
// @description  Automatically logs what you paid for bazaar/item market purchases (via your own Torn API key) and warns you before you list them for less than a real profit, accounting for Torn's item market sales tax
// @updateURL    https://raw.githubusercontent.com/WhereIsBaron/flipr/main/flipr.user.js
// @downloadURL  https://raw.githubusercontent.com/WhereIsBaron/flipr/main/flipr.user.js
// @author       The_Baron [1467784]
// @match        https://www.torn.com/*
// @run-at       document-end
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      api.torn.com
// @connect      yata.yt
// @connect      weav3r.dev
// @connect      flipr-auth.netlify.app
// @connect      identitytoolkit.googleapis.com
// @connect      securetoken.googleapis.com
// @connect      firestore.googleapis.com
// @antifeature  tracking The Item Market "Bazaar Prices" panel (Settings tick, on by default) sends only the item id you are viewing to weav3r.dev. Pricing a multi-item trade from a weav3r pricelist (asks first) sends only that pricelist owner's player ID to weav3r.dev. Opt-in Cloud sync (off by default) backs up your own FLIPR data, and opt-in debug uploads send diagnostics (holdings and sales only if you tick it), to the maintainer's database; your key is sent once to confirm your Torn ID and is not stored
// @license      MIT
// ==/UserScript==

// ---------------------------------------------------------------------------
// COMPLIANCE NOTE (read this before adding anything new):
// This script is a read-only assistant to Torn. It never clicks, submits, or
// fills any form field on the user's behalf - it only reads text/data Torn (or
// the user's own Torn API key) already produced, and writes its own numbers
// into its own floating panel. Purchase data enters storage either because
// the user typed it into FLIPR's own panel, or because FLIPR polled the
// user's own activity log via Torn's official API using a key the user
// entered themselves. It never performs a game action and never calls any
// Torn endpoint other than the official read-only Torn API, using the user's
// own key, for the user's own account. Keep it that way.
//
// BAZAAR PRICES (Settings tick, on by default): on the Item Market only, it asks
// weav3r.dev (a community site, not Torn) for the cheapest bazaar listings of the
// item you are viewing. It sends ONLY that item id - never your Torn key, name or
// any of your data - and the Torn key is only ever sent to api.torn.com. Off = no
// requests at all.
// TRADE PRICELIST (asks before the first use): to value a trade with several item
// types, FLIPR can read ONE player's public weav3r pricelist (yours or your trade
// partner's, your choice). Only that player's ID goes to weav3r.dev, cached 1 hour.
//
// CLOUD SYNC (opt-in, OFF by default): together with the opt-in debug upload
// below, the only data FLIPR ever sends off the
// user's machine. When - and only when - the user explicitly turns on cloud
// sync (Settings > Cloud sync, with a consent prompt), FLIPR mirrors the
// user's OWN tracked data (holdings, sales, points, dedup ledgers, settings)
// to a private per-account document in the maintainer's Firebase, so their
// desktop and the Torn PDA stay in sync. It is still never a game action, and
// it is not sent to Torn. The user's API key is NEVER stored off-device: it
// goes once to the FLIPR sign-in function (flipr-auth) (which verifies it with Torn
// and discards it) and the UI must keep saying so (API ToS). Access is
// scoped to the user's own verified Torn id (server-mints a token for only
// their own row), and the whole document is deleted when sync is turned off.
// Nothing uploads until the user opts in. Keep it that way.
//
// DEBUG UPLOAD (opt-in): the same database, a SEPARATE flipr_debug/<id>
// document, written only when the user taps "Send debug" (or ticks auto-send,
// which is diagnostics-only and at most once an hour). The default payload is
// the Diag record plus storage sizes - no holdings, no sale rows, no seller ids,
// and never the API key; the Diag trace can include the user's own recent trade
// ids, and the document records the Torn player id so the maintainer can reach
// them. The full export goes up only on a manual send with a second, explicit
// checkbox. One document, overwritten each time, deleted with the user's cloud
// data and by its own delete button.
// ---------------------------------------------------------------------------
// See the FLIPR forum post changelog for version history.
//
// The listing-page price-field detection is still a best-effort DOM
// heuristic (Torn's sell form wasn't available live while writing this).
// If it doesn't pick up a listing page's price field, the manual
// "Sell Check" panel always works standalone. Flip DEBUG to true and
// report the console output if it needs tightening.

// ===========================================================================
// weav3r.dev transport (Bazaar Prices panel). Sits ABOVE the main IIFE so the panel
// can never hit it in its TDZ. Sends ONLY the item id: no Torn key, no player data.
// weav3r allows 60 listing calls/min per IP at limit=10; a 429 sets ONE cooldown in
// storage shared by every open tab. Callers get { error } on any failure and MUST NOT
// treat that as "no listings" (an error read as empty hides real deals).
// ===========================================================================
const FLIPR_W3 = (() => {
  const PDA_TOKEN = '###PDA-APIKEY###';
  const isPDA = !/^(###).+(###)$/.test(PDA_TOKEN);
  const useGM = typeof GM_getValue === 'function' && !isPDA;
  const get = (k, d) => {
    try {
      if (useGM) return GM_getValue(k, d);
      const v = localStorage.getItem('flipr_' + k);
      return v === null ? d : v;
    } catch (e) { return d; }
  };
  const set = (k, v) => {
    try { if (useGM) GM_setValue(k, v); else localStorage.setItem('flipr_' + k, String(v)); } catch (e) { /* ignore */ }
  };
  const COOL_NAME = 'flipr_w3_cooldown_until';
  const COOLDOWN_MS = 65 * 1000; // a per-minute window, plus a little slack
  function cooldownLeftMs() {
    return Math.max(0, (Number(get(COOL_NAME, 0)) || 0) - Date.now());
  }
  function raw(url) {
    return new Promise((resolve) => {
      if (typeof GM_xmlhttpRequest !== 'function') { resolve({ status: 0, err: 'no GM_xmlhttpRequest' }); return; }
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: 12000,
        onload: (r) => resolve({ status: r.status, text: r.responseText, headers: r.responseHeaders || '' }),
        onerror: () => resolve({ status: 0, err: 'network error' }),
        ontimeout: () => resolve({ status: 0, err: 'timed out' }),
      });
    });
  }
  // -> { listings: [...] } (possibly empty = weav3r really has none) | { error, cooldownMs? }
  async function listings(itemId) {
    const left = cooldownLeftMs();
    if (left > 0) return { error: 'rate limited', cooldownMs: left };
    const r = await raw('https://weav3r.dev/api/marketplace/' + encodeURIComponent(itemId) + '?limit=10');
    if (r.status === 429) {
      const m = /retry-after:\s*(\d+)/i.exec(r.headers || '');
      const wait = m ? Math.min(180, Math.max(5, Number(m[1]))) * 1000 : COOLDOWN_MS;
      set(COOL_NAME, Date.now() + wait);
      return { error: 'rate limited', cooldownMs: wait };
    }
    if (!r.status) return { error: r.err || 'network error' };
    if (r.status < 200 || r.status >= 300) return { error: 'HTTP ' + r.status };
    try {
      const d = JSON.parse(r.text);
      return { listings: Array.isArray(d.listings) ? d.listings : [] };
    } catch (e) { return { error: 'unexpected response' }; }
  }
  // A player's weav3r pricelist (documented GET /api/pricelist/{id}, public, JSON array
  // of { itemId, name, buyPrice, bulkThreshold, bulkBuyPrice }). Cached an hour per id
  // so a trade page never costs more than one call. -> { items } | { error, missing? }
  // 404 = that player has no pricelist. Like listings(), an error is NEVER "empty".
  const PL_TTL_MS = 60 * 60 * 1000;
  async function pricelist(playerId) {
    const id = String(playerId || '').trim();
    if (!/^\d{1,10}$/.test(id)) return { error: 'bad player id' };
    const ck = 'flipr_w3pl_' + id;
    try {
      const c = JSON.parse(get(ck, '') || 'null');
      if (c && Array.isArray(c.items) && Date.now() - Number(c.at) < PL_TTL_MS) return { items: c.items };
    } catch (e) { /* refetch */ }
    const left = cooldownLeftMs();
    if (left > 0) return { error: 'rate limited', cooldownMs: left };
    const r = await raw('https://weav3r.dev/api/pricelist/' + id);
    if (r.status === 429) { set(COOL_NAME, Date.now() + COOLDOWN_MS); return { error: 'rate limited', cooldownMs: COOLDOWN_MS }; }
    if (r.status === 404) return { error: 'no pricelist', missing: true };
    if (!r.status) return { error: r.err || 'network error' };
    if (r.status < 200 || r.status >= 300) return { error: 'HTTP ' + r.status };
    try {
      const d = JSON.parse(r.text);
      if (!Array.isArray(d)) return { error: 'unexpected response' };
      const items = d
        .filter((x) => x && typeof x.name === 'string' && Number(x.buyPrice) > 0)
        .map((x) => ({ name: x.name, buyPrice: Number(x.buyPrice), bulkThreshold: Number(x.bulkThreshold) || 0, bulkBuyPrice: Number(x.bulkBuyPrice) || 0 }));
      try { set(ck, JSON.stringify({ at: Date.now(), items })); } catch (e) { /* cache is optional */ }
      return { items };
    } catch (e) { return { error: 'unexpected response' }; }
  }
  return { listings, pricelist, cooldownLeftMs };
})();

(async () => {
  'use strict';

  ////////////////////////////////////////////////////////////////////////////
  ////  CONFIG / CONSTANTS
  ////////////////////////////////////////////////////////////////////////////

  const DEBUG = false;
  const SCRIPT_VERSION = '2.64.3';

  const STORAGE_KEY = 'flipr_lots_v1';
  const SETTINGS_KEY = 'flipr_settings_v1';
  const API_KEY_NAME = 'flipr_api_key';
  const ITEM_CATALOG_KEY = 'flipr_item_catalog_v1';
  const LOG_STATE_KEY = 'flipr_log_state_v1';
  const POINTS_STATS_KEY = 'flipr_points_stats_v1';
  // Durable dedup ledgers (see the AUTO-DETECT dedup section for the model): every
  // API log-entry id ever turned into a lot, plus the bidirectional DOM<->API
  // reconciliation tickets - both persisted so a purchase can never be stored twice
  // across reloads, overlapping polls, or multiple open tabs.
  const PROCESSED_LOG_IDS_KEY = 'flipr_processed_log_ids_v1';
  const PROCESSED_TRADES_KEY = 'flipr_processed_trades_v1';
  // Off-market disposals ledger: items bought then traded in for points
  // or used (never sold on a market), moved out of Holdings so they stop showing as
  // never-sold. Its own key; NEVER touches the frozen sales totals. Each record
  // snapshots the exact lots it removed so an undo re-adds them byte-for-byte.
  const DISPOSALS_KEY = 'flipr_disposals_v1';
  // One-time first-run import of the days before FLIPR was installed (see
  // runFirstRunBackfill). Holds { done, at, pages, capped, imported, attempts }.
  const BACKFILL_KEY = 'flipr_backfill_v1';
  const PENDING_TICKETS_KEY = 'flipr_pending_tickets_v2';
  // Realized-profit ledger (see the SALES TRACKER section). Forward-only from the
  // build that introduced it: a detected sale is matched FIFO against open lots at
  // that moment, and its proceeds/profit are frozen into running totals - the same
  // "log it on the action once, ignore what happens after" rule the buy path uses.
  const SALES_KEY = 'flipr_sales_v1';
  // BREAK-EVEN GUARD. Per-item record of what you have ACTUALLY been able to sell
  // something for, so a purchase can be judged against your own realized exit
  // rather than against the asking prices around it.
  //
  // Why this exists: a real ledger showed 21 Erotic DVDs bought at $4,590,999 and
  // sold at ~$4,296,000 - a locked-in loss of $292,999/unit, decided at the moment
  // of purchase, that no market move could undo. That single buy price was
  // ~84% of every loss recorded. Nothing in the panel compared the ask against the
  // user's own exit price, so nothing could have flagged it.
  //
  // Deliberately its own uncapped store rather than a read over salesData.recent:
  // `recent` is trimmed to RECENT_SALES_MAX, so the evidence for a slow-moving item
  // silently disappears exactly when a long history is most useful.
  const SELL_BENCH_KEY = 'flipr_sell_bench_v1';
  // Below this many units sold, an average is noise, not a benchmark. Shown as
  // "thin" rather than hidden, because a single real sale still beats a guess.
  const SELL_BENCH_MIN_QTY = 2;
  // Declared early (filled in the BREAK-EVEN GUARD section) so a cloud snapshot applied
  // during init can reload it without a TDZ error.
  let sellBench = { seeded: false, items: {} };
  const RECENT_SALES_MAX = 200; // cap on the per-sale detail list; the running totals are uncapped
  const SALES_PAGE_SIZE = 50; // Recent Sales rows drawn per page (perf; totals cover all, "show more" pages the rest)
  // Recent Sales filter state (ephemeral, resets on reload). Declared up here, before
  // anything can call renderProfits, so an init-time render never hits a TDZ error.
  let salesQuery = '';
  let salesMarket = 'all'; // all | item | bazaar | shop | trade | points
  let salesResult = 'all'; // all | profit | loss | nobasis
  let salesSort = 'newest'; // newest | oldest | profit | loss
  let salesExportRows = []; // the current filtered+sorted view, snapshotted for the Export button
  let salesShown = SALES_PAGE_SIZE;
  const DAILY_ROWS_SHOWN = 30; // how many recent days the "Profit by day" list draws
  const ITEM_ROWS_SHOWN = 25; // how many items the "Profit by item" list draws

  // Durable diagnostics (see the DIAGNOSTICS section). Persisted to its own key and
  // synced, so a "nothing is being recorded" bug shows its failing gate in the
  // user's own cloud doc WITHOUT a debug export. Diagnostics only - cumulative
  // counters, the last few caught errors, the persisted trade trace, the runtime
  // environment. No page HTML, no money figures, no API key (same bar as the export).
  const DIAG_KEY = 'flipr_diag_v1';
  const DIAG_MAX_ERRORS = 15; // ring-buffer size for caught exceptions
  const DIAG_MAX_TRADES = 10; // persisted per-trade-id trace depth

  // CLOUD SYNC (opt-in, OFF by default). See the CLOUD SYNC section below and the
  // COMPLIANCE NOTE at the top. Reuses BUSTR's already-deployed Firebase project +
  // auth function; all three values below are public by design - the function
  // verifies the user's Torn key server-side and mints a token scoped to the
  // user's OWN verified Torn id, so these cannot be used to read or write anyone
  // else's data (Firestore rules lock /flipr_users/<id> to that id).
  const CLOUD_FUNCTION_URL = 'https://flipr-auth.netlify.app/.netlify/functions/flipr-auth';
  const CLOUD_FIREBASE_API_KEY = 'AIzaSyBRZMz6YzYsWo5uJQ6Hv-o-KOQ83g7a1D8';
  const CLOUD_PROJECT_ID = 'flipr-ea83c';
  const CLOUD_TIMEOUT_MS = 20000;
  const CLOUD_PUSH_DEBOUNCE_MS = 4000;
  // Device-local cloud keys - NEVER uploaded (not in CLOUD_SYNC_KEYS) and never in
  // the debug export. The enabled flag is deliberately per-device and OUTSIDE the
  // synced settings blob, so adopting another device's snapshot can never silently
  // switch sync on for a device that never consented.
  const CLOUD_ENABLED_KEY = 'flipr_cloud_enabled_v1';
  const CLOUD_AUTH_KEY = 'flipr_cloud_auth_v1';
  const CLOUD_META_KEY = 'flipr_cloud_meta_v1';
  // Opt-in DEBUG UPLOAD consent, device-local like the cloud flags above: { auto,
  // full, lastAutoAt }. Kept out of `settings`/CLOUD_SYNC_KEYS so adopting another
  // device's snapshot can never switch uploads on for a device that never
  // consented. `full` only widens MANUAL sends; auto sends are always Diag-only.
  const DEBUG_UPLOAD_KEY = 'flipr_debug_upload_v1';
  const DEBUG_UPLOAD_COLLECTION = 'flipr_debug';
  const DEBUG_UPLOAD_AUTO_MIN_GAP_MS = 60 * 60 * 1000; // auto sends at most once an hour
  const DEBUG_UPLOAD_MAX_CHARS = 900 * 1024; // Firestore caps one document at 1 MiB
  // A full debug send carries whole holdings/sales ledgers, which for a big account
  // are megabytes - far past the one-document cap. Only row-level data from the last
  // day goes out; the small aggregate ledgers stay complete.
  const DEBUG_FULL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  // ...and a row cap on top, newest kept, so even a huge single day stays one document.
  const DEBUG_FULL_MAX_ROWS = 1000;
  // The user data that syncs across devices (full-snapshot, newest-device-wins).
  // Deliberately EXCLUDES the API key (flipr_api_key) and the regenerating daily
  // item-name cache (flipr_item_catalog_v1).
  const CLOUD_SYNC_KEYS = [
    STORAGE_KEY, SALES_KEY, POINTS_STATS_KEY, LOG_STATE_KEY,
    PROCESSED_LOG_IDS_KEY, PROCESSED_TRADES_KEY, PENDING_TICKETS_KEY, SETTINGS_KEY, BACKFILL_KEY,
    DISPOSALS_KEY, // Traded for Points / Used - its lots leave Holdings, so it must travel with them
    SELL_BENCH_KEY, // break-even guard's realized sell prices - derived from sales, so it travels with them
    // Diagnostics ride along so a maintainer can read WHY a device records nothing
    // straight from that device's own cloud doc. Pure diagnostics (see DIAG_KEY).
    DIAG_KEY,
  ];
  // Settings fields that belong to ONE device and are never adopted from
  // another device's cloud copy (see cloudApplySnapshot). manualScan is the one that
  // mattered: the PDA default (on) leaking to desktop switched desktop's API poll off.
  const CLOUD_DEVICE_LOCAL_SETTINGS = ['manualScan', 'collapsed', 'panelPos', 'collapsedPos', 'panelSize', 'launcherMode', 'dockIndex', 'activeTab', 'profitsOrder', 'closedSections', 'publicLook', 'showToasts'];

  // Torn's Custom Key Builder, pre-filled for FLIPR. The three selections below are
  // genuinely all this script calls:
  //   user  > basic  the player's id/name - used only so cloud sync can confirm the
  //                  key belongs to the signed-in player before minting their token
  //   user  > log    the user's own activity log - where buys and sells are read from
  //   torn  > items  the public item list, used only to turn an item id into a name
  // Nothing else is ever requested (see the COMPLIANCE NOTE at the top of the file).
  //
  // FORMAT, easy to get wrong: the separator after `tab=api` is a QUESTION MARK, not
  // an ampersand. `#tab=api` picks the tab, then `?` opens a parameter string that the
  // API tab itself parses. Written as `#tab=api&step=...` the whole thing reads as
  // more tab parameters, so the page opens on the right tab with nothing filled in and
  // no error - it just silently does nothing. Verified against TornW3b's working link:
  //   ...preferences.php#tab=api?step=addNewKey&title=TornW3B&user=basic,bazaar,log,...
  const CUSTOM_KEY_URL =
    'https://www.torn.com/preferences.php#tab=api?step=addNewKey&title=FLIPR&user=basic,log,inventory&torn=items';

  const FETCH_TIMEOUT_MS = 10000;
  const API_KEY_REGEX = /^[A-Za-z0-9]{16,}$/;
  // One log-poll = one API call. Torn's standard key rate limit is ~100
  // calls/min, so even 5s (12 calls/min) leaves huge headroom for other
  // tools sharing the same key (TornTools, YATA, etc.) - the item catalog
  // only refreshes once a day on top of this, nothing else calls the API.
  // 10s felt noticeably laggy for points-market purchases specifically,
  // since (unlike bazaar/item market) they may have no instant on-page
  // confirmation to fall back on, making this poll the only detection path.
  const LOG_POLL_INTERVAL_MS = 5000;
  const ITEM_CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  // The poll always re-fetches this whole recent window (deduped by the processed
  // log-id ledger) instead of only fetching past a high-water timestamp. A
  // watermark silently LOSES purchases on a busy account: Torn publishes log
  // entries late (a points entry was observed arriving ~26s after the purchase),
  // so a newer non-purchase entry (race, nerve, bust...) fetched in between
  // advances the watermark past the purchase's timestamp before it ever becomes
  // visible, and no later fetch can see it (confirmed via debug export:
  // fetchedCount 0 on every poll while real purchases sat in the visible log).
  const LOG_POLL_LOOKBACK_SECONDS = 15 * 60;
  const BACKFILL_DAYS = 7; // first-run import window, ending just before FLIPR's first record
  const BACKFILL_MAX_PAGES = 40; // x100 log entries; a heavy week can exceed it (state.capped)
  const BACKFILL_PAGE_GAP_MS = 2000; // ~30 calls/min, well under Torn's 100/min per user
  const PROCESSED_LOG_IDS_MAX = 3000; // FIFO cap on remembered API log-entry ids (plenty of headroom over any single session)

  // Torn's standard Item Market sales tax (live since 2025-06-22). Anonymous
  // listings pay an additional 10% on top (0% with the 5* Car
  // Dealership/Property Broker specials) - the 15% option below assumes no
  // such special is active. Selling via Bazaar instead of Item Market has no
  // sales tax at all, so FLIPR's math only applies to Item Market listings.
  const FEE_STANDARD = 0.05;
  const FEE_ANONYMOUS = 0.15;
  const FEE_BAZAAR = 0; // selling via your own Bazaar instead of the Item Market has no sales tax at all

  const log = (...args) => { if (DEBUG) console.log('[FLIPR]', ...args); };

  ////////////////////////////////////////////////////////////////////////////
  ////  ENVIRONMENT DETECTION
  ////////////////////////////////////////////////////////////////////////////
  // The Torn PDA substitutes a real API key for the literal token below when it
  // injects the script, so an intact ###...### wrapper means we are NOT on the PDA.
  // This is the PDA's own documented mechanism and the only reliable way to tell
  // the two environments apart (user-agent sniffing does not work - the PDA is a
  // stock webview). Same detection BUSTR uses, which is confirmed working on PDA.
  const PDA_API_KEY = '###PDA-APIKEY###';
  function isPDA() {
    return !/^(###).+(###)$/.test(PDA_API_KEY);
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  STORAGE
  ////////////////////////////////////////////////////////////////////////////
  // Everything persists through this one shim rather than calling GM_* directly.
  // The GM_* functions DO exist on the PDA, but only as a shim that does not
  // persist reliably between page loads - so a plain `typeof GM_getValue ===
  // "function"` test picks the broken path there and holdings/settings silently
  // reset on every page load. Testing isPDA() instead of feature-detecting is
  // deliberate for exactly that reason: the feature is present, it just does not
  // work. Desktop is unchanged (GM_* stays the isolated, page-unreadable store, so
  // existing Tampermonkey data keeps loading from where it already lives); the PDA
  // is forced onto localStorage, which its webview does implement properly.
  // Keys are namespaced on the localStorage side to avoid colliding with Torn's own
  // localStorage entries. NOTE: values must stay strings on both paths (GM_* would
  // happily store objects) - every caller already JSON.stringify/parses.
  const HAS_GM_STORAGE =
    typeof GM_getValue === 'function' && typeof GM_setValue === 'function' && typeof GM_deleteValue === 'function';
  const USE_GM_STORAGE = HAS_GM_STORAGE && !isPDA();
  const LS_PREFIX = 'flipr_';
  const Store = {
    get(key, fallback) {
      if (USE_GM_STORAGE) return GM_getValue(key, fallback);
      if (idbReads(key)) return idbMap.has(key) ? idbMap.get(key) : fallback;
      const v = localStorage.getItem(LS_PREFIX + key);
      return v === null ? fallback : v;
    },
    set(key, value) {
      if (USE_GM_STORAGE) return GM_setValue(key, value);
      const s = String(value);
      if (idbWrites(key)) { idbMap.set(key, s); idbPut(key, s); return; }
      localStorage.setItem(LS_PREFIX + key, s);
      // After a failed IndexedDB write, saves fall back here but the Map is still
      // what Store.get reads - mirror the write or every later read is stale.
      if (idbActive && idbMap) idbMap.set(key, s);
    },
    del(key) {
      if (USE_GM_STORAGE) return GM_deleteValue(key);
      if (idbWrites(key)) { idbMap.delete(key); idbDelete(key); return; }
      localStorage.removeItem(LS_PREFIX + key);
      if (idbActive && idbMap) idbMap.delete(key); // same: a delete must stay deleted
    },
    // Every FLIPR key this page knows about (used by freeSpace and the debug export).
    keys() {
      if (USE_GM_STORAGE) return [];
      const out = idbActive ? [...idbMap.keys()] : [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(LS_PREFIX)) {
            const n = k.slice(LS_PREFIX.length);
            if (!out.includes(n)) out.push(n);
          }
        }
      } catch (e) { /* enumeration is best effort */ }
      return out;
    },
    preload: idbPreload,
  };

  // Every stored JSON blob goes through these two. readJSON: an unreadable value is
  // copied to <key>_corrupt before the fallback is returned, because the next save
  // overwrites the original and the data would otherwise be gone for good.
  // writeJSON: touch=false for device-local caches that must not count as a data
  // change for cloud sync (it marks this device newest).
  function readJSON(key, fallback) {
    const raw = Store.get(key, null);
    if (raw == null || raw === '') return fallback;
    try { return JSON.parse(raw); } catch (e) {
      try { Store.set(key + '_corrupt', raw); } catch (e2) { /* nothing more we can do */ }
      try { Diag.bump('corruptJSON:' + key); } catch (e3) { /* Diag not up yet */ }
      log('unreadable stored value, kept a copy in', key + '_corrupt', e);
      return fallback;
    }
  }
  // Running out of browser storage (seen on PDA): remember the keys freed this page
  // load for the debug export, and keep the item catalog in memory only once evicted.
  let inFreeSpace = false;
  const freedKeys = [];
  let catalogEvicted = false;
  function isQuotaError(e) {
    const n = String(e && e.name);
    return n === 'QuotaExceededError' || n === 'NS_ERROR_DOM_QUOTA_REACHED';
  }
  // Delete only data FLIPR can rebuild, in order, retrying the caller's write after
  // each deletion and stopping at the first success. Returns true when the retry
  // worked. A key is never rewritten after being freed (the catalog is the only one).
  function freeSpace(failedKey, retry) {
    if (inFreeSpace) return false;
    inFreeSpace = true;
    try {
      // Rebuildable caches first; the _corrupt copies last, since one can be the only
      // copy of data that failed to read.
      const victims = [], corrupt = [];
      // Through Store so it sees IndexedDB-backed keys too (see IDB STORAGE).
      try {
        for (const k of Store.keys()) if (k.endsWith('_corrupt')) corrupt.push(k);
      } catch (e) { /* enumeration is best effort */ }
      // The trade-backup constant is declared further down the file: guard it so a
      // quota failure during boot (before that line runs) still frees what it can.
      victims.push(DIAG_KEY, ITEM_CATALOG_KEY);
      // The cleanup backup is the only copy of what a cleanup removed: after the caches.
      try { victims.push(TRADE_CLEANUP_BACKUP_KEY); } catch (e) { /* not initialised yet */ }
      victims.push(...corrupt);
      for (const name of victims) {
        try { if (Store.get(name, null) == null) continue; } catch (e) { continue; }
        try { Store.del(name); } catch (e) { continue; }
        freedKeys.push(name);
        if (name === ITEM_CATALOG_KEY) catalogEvicted = true;
        // Never rewrite the very key just freed: the catalog stays memory-only.
        if (name === failedKey) continue;
        try { retry(); return true; } catch (e) { /* free one more */ }
      }
      return false;
    } finally {
      inFreeSpace = false;
    }
  }
  function writeJSON(key, value, touch = true) {
    let s = '';
    try {
      s = JSON.stringify(value);
      // Nothing changed: no write, no cloud stamp, no push. Many callers save after a mere
      // look (renders, merges, polls that found nothing); each one used to restamp the data
      // as newly changed and schedule a cloud push of the whole snapshot.
      if (Store.get(key, null) === s) return true;
      Store.set(key, s);
    } catch (e) {
      // Storage full: free caches FLIPR can rebuild and retry this one write. If that
      // still fails, report it exactly as before (noteSaveFailure + the one toast).
      if (isQuotaError(e) && freeSpace(key, () => { Store.set(key, s); })) {
        if (touch) cloudTouch();
        return true;
      }
      log('save failed', key, e);
      noteSaveFailure(key, s.length, e);
      return false;
    }
    if (touch) cloudTouch();
    return true;
  }
  // A failed save DURING an API log batch is not like the others. The batch claims a
  // log entry's id before it records anything, and the claim is already in storage, so a
  // sale whose own write failed would never be retried: the next poll sees the id as
  // processed and the sale is gone for good (smoke-test finding G1). processLogEntries
  // turns this flag into the same pause as a failed ledger write: claims rolled back, no
  // watermark move, retried on the next tick. Outside a batch it does nothing, so an
  // on-page write that fails behaves exactly as before.
  let logBatchActive = false;
  let logBatchSaveFailed = false;
  function noteBatchSave(ok) {
    if (ok === false && logBatchActive) logBatchSaveFailed = true;
    return ok;
  }
  // A full browser storage for torn.com (seen on PDA, LuciusGrey 2026-12-08) made
  // saves fail silently: imported sales never stuck and the import re-ran every few
  // minutes. Kept in memory for the debug export because Diag can't save then either.
  const saveFailures = [];
  let saveFailToasted = false;
  function noteSaveFailure(key, len, e) {
    saveFailures.unshift({ key: String(key), len, err: String((e && e.name) || e).slice(0, 40), at: Date.now() });
    if (saveFailures.length > 10) saveFailures.length = 10;
    try { Diag.error('save:' + key, e); } catch (e2) { /* Diag not up yet */ }
    const name = String(e && e.name);
    // A cache (the item catalog) failing to save is not worth a toast: it still works
    // in memory for this page load.
    if (saveFailToasted || key === ITEM_CATALOG_KEY || (name !== 'QuotaExceededError' && name !== 'NS_ERROR_DOM_QUOTA_REACHED')) return;
    saveFailToasted = true; // set first: if the toast itself saves, a failure must not loop
    try {
      // force: the storage-full warning must show even when pop-up notifications are off.
      showToast("FLIPR can't save: storage is full.", null, true);
    } catch (e3) { saveFailToasted = false; /* panel not up yet; the next failure tries again */ }
  }
  // Debug export: how full localStorage is, and FLIPR's biggest keys.
  function storageUsage() {
    if (USE_GM_STORAGE) return 'GM storage';
    try {
      let total = 0;
      const mine = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        const n = k.length + (localStorage.getItem(k) || '').length;
        total += n;
        if (k.startsWith(LS_PREFIX)) mine.push([k, n]);
      }
      mine.sort((a, b) => b[1] - a[1]);
      return { totalChars: total, keys: localStorage.length, fliprChars: mine.reduce((t, m) => t + m[1], 0), fliprBiggest: mine.slice(0, 6) };
    } catch (e) { return String(e && e.message); }
  }

  // ---- OPTIONAL INDEXEDDB STORAGE (Torn PDA, experimental) -------------------
  // On Torn PDA everything lives in localStorage for torn.com, about 5M chars shared
  // with Torn itself and every other script. When that is full, saves fail (lost
  // sales, repeats, the import re-running). IndexedDB has its own, far bigger quota,
  // so an opted-in player can keep FLIPR's data there instead. Desktop (GM storage)
  // never touches this, and with the flag off nothing below runs.
  //
  // IndexedDB is async but Store is used synchronously everywhere, so this is a
  // memory-cached write-behind shim: preload every FLIPR key into a Map before any
  // FLIPR state is read, then get reads the Map and set/del update it at once and
  // start an IndexedDB transaction synchronously.
  //
  // The on/off flag is a tiny PLAIN localStorage key, not in the settings blob: it
  // decides where the settings themselves are read from, so it must be known first.
  const IDB_FLAG_KEY = 'flipr_idb_on';
  const IDB_BROKEN_KEY = 'flipr_idb_broken_v1'; // a write failed: localStorage copies are newer
  const IDB_DB_NAME = 'flipr_idb';
  const IDB_STORE_NAME = 'kv';
  const IDB_MARKER_KEY = '__migrated_v1'; // written only after a verified migration
  // These stay on localStorage even with IndexedDB on: the dedupe-critical ledger
  // and log watermark must be exactly as durable as today (a synchronous write),
  // and they are tiny. Everything else is the Map's.
  const IDB_KEEP_LOCAL_KEYS = () => [PROCESSED_LOG_IDS_KEY, LOG_STATE_KEY];

  let idbActive = false;       // the Map is the read source for migrated keys
  let idbBroken = false;       // a write failed: new writes go to localStorage
  let idbDb = null;
  let idbMap = null;
  let idbFallbackReason = null;
  let idbMigrationStatus = 'off'; // off | checking | copying | verified | already | failed | restored
  let idbMigrationKeys = 0;

  function idbShortErr(e) { return String((e && e.message) || e).slice(0, 120); }
  function idbFlagOn() {
    if (!isPDA()) return false;
    try { return localStorage.getItem(IDB_FLAG_KEY) === '1'; } catch (e) { return false; }
  }
  function idbKeepLocal(key) { return IDB_KEEP_LOCAL_KEYS().includes(String(key)); }
  function idbReads(key) { return idbActive && !idbKeepLocal(key); }
  function idbWrites(key) { return idbActive && !idbBroken && !idbKeepLocal(key); }
  function storageBackendName() {
    if (USE_GM_STORAGE) return 'GM_*';
    return idbActive && !idbBroken ? 'IndexedDB' : 'localStorage';
  }
  function idbStatusText() {
    const b = storageBackendName();
    let s = 'Storage: ' + (b === 'IndexedDB' ? 'IndexedDB' : 'browser');
    if (idbFallbackReason) s += ' (extra storage unavailable: ' + idbFallbackReason + ')';
    return s;
  }
  // Public: every FLIPR key is this script's, except the flag itself and the keys
  // that must stay durable on localStorage.
  function idbOwnedKey(key) {
    const k = String(key);
    if (k === 'idb_on' || k === 'idb_broken_v1') return false;
    return !idbKeepLocal(k);
  }

  function idbOpenDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
      let req;
      try { req = indexedDB.open(IDB_DB_NAME, 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE_NAME)) db.createObjectStore(IDB_STORE_NAME);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
      req.onblocked = () => reject(new Error('IndexedDB open blocked'));
    });
  }
  // One cursor pass: every key/value in the store as a Map.
  function idbDump() {
    return new Promise((resolve, reject) => {
      const out = new Map();
      let tx;
      try { tx = idbDb.transaction(IDB_STORE_NAME, 'readonly'); } catch (e) { reject(e); return; }
      const req = tx.objectStore(IDB_STORE_NAME).openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) { resolve(out); return; }
        out.set(String(c.key), String(c.value));
        c.continue();
      };
      req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
    });
  }
  function idbTxDone(mode, fill) {
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = idbDb.transaction(IDB_STORE_NAME, mode); } catch (e) { reject(e); return; }
      try { fill(tx.objectStore(IDB_STORE_NAME)); } catch (e) { reject(e); return; }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }
  // Copy localStorage's FLIPR keys in, read them back, compare every value, write the
  // marker, and only then delete the localStorage copies. Any doubt = delete nothing.
  async function idbMigrate() {
    idbMigrationStatus = 'copying';
    const rows = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const full = localStorage.key(i);
        if (!full || !full.startsWith(LS_PREFIX)) continue;
        const key = full.slice(LS_PREFIX.length);
        if (!idbOwnedKey(key)) continue;
        rows.push([key, localStorage.getItem(full)]);
      }
    } catch (e) { idbMigrationStatus = 'failed'; idbFallbackReason = 'scan: ' + idbShortErr(e); return false; }
    const chars = rows.reduce((n, r) => n + String(r[1] || '').length, 0);
    try {
      // No marker means IndexedDB is not authoritative, so a stale partial copy can
      // be cleared before the fresh copy.
      await idbTxDone('readwrite', (st) => {
        st.clear();
        for (const [k, v] of rows) st.put(v, k);
      });
      const back = await idbDump();
      let total = 0;
      let same = back.size === rows.length;
      for (const [k, v] of rows) {
        const got = back.get(k);
        if (got !== String(v)) { same = false; break; }
        total += got.length;
      }
      if (!same || total !== chars) {
        idbMigrationStatus = 'failed'; idbFallbackReason = 'migration verify failed'; return false;
      }
      await idbTxDone('readwrite', (st) => {
        st.put({ v: 1, at: Date.now(), count: rows.length, chars }, IDB_MARKER_KEY);
      });
      for (const [k] of rows) { try { localStorage.removeItem(LS_PREFIX + k); } catch (e) { /* keep it */ } }
      idbMigrationStatus = 'verified';
      idbMigrationKeys = rows.length;
      return true;
    } catch (e) {
      idbMigrationStatus = 'failed'; idbFallbackReason = 'migration: ' + idbShortErr(e); return false;
    }
  }
  async function idbPreload() {
    if (!idbFlagOn() || USE_GM_STORAGE) return false;
    idbMigrationStatus = 'checking';
    try { idbDb = await idbOpenDb(); } catch (e) { idbMigrationStatus = 'failed'; idbFallbackReason = 'open: ' + idbShortErr(e); return false; }
    try {
      const marker = await new Promise((resolve, reject) => {
        const tx = idbDb.transaction(IDB_STORE_NAME, 'readonly');
        const req = tx.objectStore(IDB_STORE_NAME).get(IDB_MARKER_KEY);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('marker read failed'));
      });
      if (!marker) {
        if (!(await idbMigrate())) { try { idbDb.close(); } catch (e) { /* ignore */ } idbDb = null; return false; }
      } else {
        idbMigrationStatus = 'already';
      }
      const dump = await idbDump();
      dump.delete(IDB_MARKER_KEY);
      for (const k of [...dump.keys()]) if (!idbOwnedKey(k)) dump.delete(k);
      // A write failed last session and fell back to localStorage: those copies are
      // NEWER than IndexedDB, so merge them in instead of deleting them below.
      let broke = null;
      try { broke = localStorage.getItem(IDB_BROKEN_KEY); } catch (e) { /* ignore */ }
      if (broke) {
        const merge = [];
        try {
          for (let i = 0; i < localStorage.length; i++) {
            const full = localStorage.key(i);
            if (!full || !full.startsWith(LS_PREFIX)) continue;
            const k = full.slice(LS_PREFIX.length);
            if (idbOwnedKey(k)) merge.push([k, localStorage.getItem(full)]);
          }
        } catch (e) { /* best effort */ }
        for (const [k, v] of merge) dump.set(k, v);
        if (merge.length) await idbTxDone('readwrite', (st) => { for (const [k, v] of merge) st.put(v, k); });
        try { localStorage.removeItem(IDB_BROKEN_KEY); } catch (e) { /* ignore */ }
      }
      idbMap = dump;
      idbActive = true;
      // Leftover localStorage copies of migrated keys only waste space now.
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const full = localStorage.key(i);
          if (!full || !full.startsWith(LS_PREFIX)) continue;
          const key = full.slice(LS_PREFIX.length);
          if (idbOwnedKey(key) || (key.endsWith('_corrupt') && idbOwnedKey(key.slice(0, -8)))) localStorage.removeItem(full);
        }
      } catch (e) { /* best effort */ }
      return true;
    } catch (e) {
      idbMigrationStatus = 'failed'; idbFallbackReason = 'load: ' + idbShortErr(e);
      try { idbDb.close(); } catch (e2) { /* ignore */ }
      idbDb = null;
      return false;
    }
  }
  // Called when the player switches the setting off: copy the Map back to
  // localStorage first, and stay on IndexedDB if it does not fit.
  async function idbRestore() {
    if (!idbActive || !idbMap) { idbMigrationStatus = 'restored'; return { ok: true }; }
    const written = [];
    try {
      for (const [k, v] of idbMap) {
        if (!idbOwnedKey(k)) continue;
        localStorage.setItem(LS_PREFIX + k, String(v));
        written.push(k);
      }
    } catch (e) {
      for (const k of written) { try { localStorage.removeItem(LS_PREFIX + k); } catch (e2) { /* ignore */ } }
      return { ok: false, message: 'Not enough browser storage to move the data back. Staying on IndexedDB.' };
    }
    // The copy is in localStorage now: clear IndexedDB so a later switch-on starts clean.
    try { await idbTxDone('readwrite', (st) => st.clear()); } catch (e) { /* the flag still goes off */ }
    idbMigrationStatus = 'restored';
    return { ok: true };
  }
  function idbWriteFailed(key, value, e) {
    if (!idbBroken) { idbBroken = true; idbFallbackReason = 'write: ' + idbShortErr(e); }
    try { noteSaveFailure(key, String(value).length, e); } catch (e2) { /* never break a save */ }
    // Keep this value reachable: fall back to localStorage for it and everything after.
    try { localStorage.setItem(IDB_BROKEN_KEY, '1'); } catch (e4) { /* nothing more we can do */ }
    try { localStorage.setItem(LS_PREFIX + key, String(value)); } catch (e3) { /* also full */ }
  }
  function idbDeleteFailed(key, e) {
    if (!idbBroken) { idbBroken = true; idbFallbackReason = 'delete: ' + idbShortErr(e); }
    try { noteSaveFailure(key, 0, e); } catch (e2) { /* never break a save */ }
  }
  function idbPut(key, value) {
    let done = false;
    const fail = (e) => { if (done) return; done = true; idbWriteFailed(key, value, e); };
    let tx;
    try {
      tx = idbDb.transaction(IDB_STORE_NAME, 'readwrite');
      tx.objectStore(IDB_STORE_NAME).put(value, key);
    } catch (e) { fail(e); return; }
    tx.oncomplete = () => { done = true; };
    tx.onerror = () => fail(tx.error || new Error('IndexedDB write failed'));
    tx.onabort = () => fail(tx.error || new Error('IndexedDB write aborted'));
  }
  function idbDelete(key) {
    let done = false;
    const fail = (e) => { if (done) return; done = true; idbDeleteFailed(key, e); };
    let tx;
    try {
      tx = idbDb.transaction(IDB_STORE_NAME, 'readwrite');
      tx.objectStore(IDB_STORE_NAME).delete(key);
    } catch (e) { fail(e); return; }
    tx.oncomplete = () => { done = true; };
    tx.onerror = () => fail(tx.error || new Error('IndexedDB delete failed'));
    tx.onabort = () => fail(tx.error || new Error('IndexedDB delete aborted'));
  }
  // Used when the player switches the setting on: a fresh start, so a leftover store
  // from an older session can never be mistaken for newer data than localStorage.
  async function idbWipe() {
    let db = null;
    try {
      db = await idbOpenDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
        tx.objectStore(IDB_STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('clear failed'));
      });
    } catch (e) { /* nothing to wipe */ }
    finally { try { if (db) db.close(); } catch (e2) { /* ignore */ } }
  }

  // Set by the CLOUD SYNC section once it initializes. Every saver below calls it
  // after a successful write; it is a no-op until (and unless) the user turns sync
  // on. Declared here so the savers can reference it before that section is parsed.
  let cloudTouch = () => {};
  // Torn rejected the saved key (2 = wrong key, 16 = can't read the log). Mirrors
  // logPollFatalError but is declared up here so refreshStatusLine can read it during
  // init without hitting that `let`'s TDZ (it is declared far below).
  let apiKeyRejected = 0; // 0 = fine, else the Torn error code
  // True while the first-run backfill replays old log entries: no toast per item and
  // no re-render per item (one summary toast + one render when it finishes).
  let importQuiet = false;
  // While the backfill replays, only lots bought at/before this ms (the import window
  // end) exist as far as matching and merging are concerned, so an old pre-install sale
  // can never eat (or merge with) stock bought after install. 0 = not importing.
  let importCutoffMs = 0;
  // The log timestamp of the entry being replayed, so imported lots get their real
  // buy time at creation (FIFO sorts by lot.ts).
  let importEntryTsMs = 0;
  function importHidesLot(l) { return importCutoffMs > 0 && !(Number(l && l.ts) <= importCutoffMs); }

  ////////////////////////////////////////////////////////////////////////////
  ////  DIAGNOSTICS (persisted + synced health/error trace)
  ////////////////////////////////////////////////////////////////////////////
  // buildDebugExport() below is rich, but it is EPHEMERAL - it only exists the
  // instant a user clicks Export and hands it over. For a "why is nothing being
  // recorded?" report that has to be chased without the user present, that is too
  // late. Diag is the durable counterpart: a tiny rolling health record written to
  // its own key and (when sync is on) pushed to the user's OWN cloud doc, so the
  // failing gate is visible in Firestore with nothing to ask for.
  //
  // It is strictly diagnostics and meets the same read-only bar as the export:
  // cumulative counters, the last few caught exceptions (message + trimmed stack,
  // with any long token-shaped run scrubbed to '***'), the persisted per-trade-id
  // trace, and the runtime environment (PDA/GM/viewport). Never page HTML, never a
  // money figure, never the API key. Every method is self-guarded - diagnostics
  // must never be the thing that breaks a caller.
  const Diag = (() => {
    const scrub = (s) => String(s == null ? '' : s).replace(/[A-Za-z0-9_-]{16,}/g, '***');
    const empty = () => ({ v: 1, scriptVersion: SCRIPT_VERSION, updatedAt: 0, env: {}, counters: {}, tradeAttempts: [], errors: [], notes: {} });
    let data = null, saveTimer = null;
    function load() {
      if (data) return data;
      try { const raw = Store.get(DIAG_KEY, ''); data = raw ? JSON.parse(raw) : empty(); } catch (e) { data = empty(); }
      if (!data || typeof data !== 'object') data = empty();
      data.counters = (data.counters && typeof data.counters === 'object') ? data.counters : {};
      data.tradeAttempts = Array.isArray(data.tradeAttempts) ? data.tradeAttempts : [];
      data.errors = Array.isArray(data.errors) ? data.errors : [];
      data.notes = (data.notes && typeof data.notes === 'object') ? data.notes : {};
      return data;
    }
    function flush() {
      const d = load();
      d.updatedAt = Date.now();
      d.scriptVersion = SCRIPT_VERSION;
      try { d.env = { isPDA: isPDA(), useGM: USE_GM_STORAGE, viewport: `${window.innerWidth}x${window.innerHeight}` }; } catch (e) { /* ignore */ }
      // No cloudTouch here on purpose: it would mark this device's data as newest and
      // upload its (possibly stale) snapshot over another device's real edits, every few
      // seconds while trade gates or failed polls keep bumping. The trace rides along
      // on the next real data push (cloudBuildSnapshot reads DIAG_KEY).
      try { Store.set(DIAG_KEY, JSON.stringify(d)); } catch (e) { /* ignore */ }
    }
    // Coalesce a burst of events (one poll can process 100 log entries) into a
    // single write + push instead of hammering storage and the debounced uploader.
    function saveSoon() { if (saveTimer) return; saveTimer = setTimeout(() => { saveTimer = null; try { flush(); } catch (e) { /* never break a caller */ } }, 1500); }
    return {
      // Increment a named counter, e.g. 'salesRecorded' or 'tradeStage:no-trade-cont'.
      bump(name, by) { try { const d = load(); d.counters[String(name)] = (d.counters[String(name)] || 0) + (by || 1); saveSoon(); } catch (e) { /* ignore */ } },
      // Record a caught exception under a short, HTML-free context label.
      error(where, err) {
        try {
          const d = load();
          const msg = scrub(err && err.message ? err.message : err).slice(0, 200);
          const stack = err && err.stack ? scrub(String(err.stack).split('\n').slice(0, 3).join(' | ')).slice(0, 300) : '';
          d.errors.unshift({ where: String(where).slice(0, 60), msg, stack, ts: Date.now() });
          if (d.errors.length > DIAG_MAX_ERRORS) d.errors.length = DIAG_MAX_ERRORS;
          d.counters.errors = (d.counters.errors || 0) + 1;
          saveSoon();
          // Opt-in debug upload on a caught error (see DEBUG UPLOAD). Function
          // declaration, so this is safe even for an error thrown during init;
          // the whole path is guarded and does nothing unless the user opted in.
          if (typeof maybeAutoSendDebug === 'function') maybeAutoSendDebug();
        } catch (e) { /* diagnostics must never throw */ }
      },
      // Persist the furthest-stage trace for one trade id (mirrors recentTradeAttempts).
      trade(rec) {
        try {
          if (!rec || rec.tradeId == null) return;
          const d = load();
          const id = String(rec.tradeId);
          d.tradeAttempts = d.tradeAttempts.filter((r) => r.tradeId !== id);
          d.tradeAttempts.unshift({ ...rec, tradeId: id });
          if (d.tradeAttempts.length > DIAG_MAX_TRADES) d.tradeAttempts.length = DIAG_MAX_TRADES;
          saveSoon();
        } catch (e) { /* ignore */ }
      },
      // Record a single de-duped note (e.g. a masked URL shape). Unlike a counter it
      // keeps the latest VALUE, and unlike error() it never floods the ring when a gate
      // fires repeatedly - it writes only when the value actually changes.
      note(key, val) {
        try {
          const d = load();
          const v = scrub(String(val == null ? '' : val)).slice(0, 160);
          if (d.notes[String(key)] !== v) { d.notes[String(key)] = v; saveSoon(); }
        } catch (e) { /* ignore */ }
      },
      // Run fn; capture + count any throw under `where`. Rethrows only when asked.
      guard(where, fn, rethrow) { try { return fn(); } catch (e) { this.error(where, e); if (rethrow) throw e; return undefined; } },
      snapshot() { try { return load(); } catch (e) { return null; } },
    };
  })();

  function loadLots() {
    const parsed = readJSON(STORAGE_KEY, []);
    return Array.isArray(parsed) ? parsed : [];
  }

  // Returns false when the write failed. Most callers ignore it; the API log batch
  // does not - a claimed entry whose lot/sale never reached storage is lost for good
  // (see noteBatchSave).
  function saveLots(lots) {
    return noteBatchSave(writeJSON(STORAGE_KEY, lots));
  }

  // A saved panel position is only usable if both numbers are there - a partial or
  // hand-edited value falls back to the default spot instead of throwing later.
  function readPanelPos(v) {
    return v && typeof v.top === 'number' && typeof v.left === 'number' ? { top: v.top, left: v.left } : null;
  }

  // A saved manual panel size (see PANEL RESIZE). Both numbers must be finite or
  // it falls back to the default sizing; the values are re-clamped to the screen
  // when applied, so a size saved on a big monitor still fits a phone.
  function readPanelSize(v) {
    return v && Number.isFinite(Number(v.width)) && Number.isFinite(Number(v.bodyHeight))
      ? { width: Number(v.width), bodyHeight: Number(v.bodyHeight) } : null;
  }

  function loadSettings() {
    try {
      const parsed = readJSON(SETTINGS_KEY, {}) || {};
      return {
        feeMode: ['bazaar', 'standard', 'anon'].includes(parsed.feeMode) ? parsed.feeMode : 'bazaar',
        collapsed: !!parsed.collapsed,
        scanPageText: typeof parsed.scanPageText === 'boolean' ? parsed.scanPageText : true,
        holdingsMode: parsed.holdingsMode === 'lump' ? 'lump' : 'separate',
        // Show the after-5%-tax price when a listing is clicked on the Item
        // Market (see the MARKET TAX HELPER section). On by default.
        marketTaxHelper: typeof parsed.marketTaxHelper === 'boolean' ? parsed.marketTaxHelper : true,
        // Draw the quality/bonus overlay on Item Market + Bazaar weapon/armour
        // listings (see the MARKET QUALITY OVERLAY section). On by default.
        marketQuality: typeof parsed.marketQuality === 'boolean' ? parsed.marketQuality : true,
        // Record completed player trades (trade.php) as buys/sales (see the PLAYER
        // TRADE LOG section). On by default.
        trackTrades: typeof parsed.trackTrades === 'boolean' ? parsed.trackTrades : true,
        tradePricelist: ['ask', 'self', 'partner', 'off'].includes(parsed.tradePricelist) ? parsed.tradePricelist : 'ask',
        // Manual-scan mode. When ON, FLIPR does NOT run the repeating API log
        // poll and does NOT poll on page load - the capture path is the instant
        // on-page detection (if that box is on, it catches a buy the moment it
        // happens) plus an explicit "Scan now" button for a full on-demand
        // reconcile. When OFF, FLIPR also polls the log every few seconds as
        // before. Defaults ON for the Torn PDA (where the constant polling is
        // the main cause of the reported slowdown) and OFF on desktop, so no
        // desktop install changes behavior. User-overridable either way. See
        // MANUAL SCAN / the Purchase detection settings.
        manualScan: typeof parsed.manualScan === 'boolean' ? parsed.manualScan : isPDA(),
        // How the launcher is shown. 'float' is the classic draggable button
        // that collapses to a round puck you can park anywhere. 'docked' hides
        // that puck and instead wedges an open/close button into Torn's bottom
        // bar next to Notes/People, which is a fixed, easy-to-hit target on the
        // PDA (asked for by -IBY- [3603459]). Default stays 'float' so no
        // existing install changes on its own. See DOCKED LAUNCHER.
        launcherMode: parsed.launcherMode === 'docked' ? 'docked' : 'float',
        // Where the docked button sits among the other buttons in Torn's bottom
        // bar, as a 0-based index you set by dragging it (see DOCKED LAUNCHER).
        // null means "not placed yet" - added at the end. Best-effort: it is an
        // index, so another script adding a bar button can nudge it, but Torn's
        // own Notes/People anchors are stable enough that it lands back where you
        // left it. Clamped on re-insert, so a shorter bar just puts it last.
        dockIndex: (Number.isInteger(parsed.dockIndex) && parsed.dockIndex >= 0) ? parsed.dockIndex : null,
        // Every page load re-runs this script from scratch (a fresh tab has
        // no memory of what was open before), so which panel tab was last
        // active has to be persisted here the same way collapsed/feeMode
        // already are, or a refresh would always reset back to Flip.
        activeTab: ['main', 'profits', 'points', 'sets', 'settings'].includes(parsed.activeTab) ? parsed.activeTab : 'main',
        // Where the panel was last dragged to (see DRAGGABLE POSITIONING). The
        // expanded window and the collapsed button deliberately remember SEPARATE
        // spots - see applyPanelPosition for why sharing one broke. null means
        // "never dragged in that state, use the default fixed top-right spot".
        panelPos: readPanelPos(parsed.panelPos),
        collapsedPos: readPanelPos(parsed.collapsedPos),
        // How wide the panel and how tall its scrolling body were last set to by
        // dragging the resize grip (see PANEL RESIZE). null = default sizing.
        panelSize: readPanelSize(parsed.panelSize),
        // Points sell price ($ each) the Set-exchange-value tool multiplies
        // the set's point reward by. Entered by hand (there's no reliable no-key points
        // market feed); 0 until set. See renderSetProfit.
        pointsSellPrice: Number.isFinite(Number(parsed.pointsSellPrice)) ? Math.max(0, Number(parsed.pointsSellPrice)) : 0,
        // Ignore buys cheaper than this many dollars each (whole dollars, 0 = off).
        // Checked in logPurchaseIfNew, so it applies to the on-page scan and the API
        // log alike: an ignored buy is never added to Holdings or toasted.
        minBuyPrice: Number.isFinite(Number(parsed.minBuyPrice)) ? Math.min(Math.max(0, Math.floor(Number(parsed.minBuyPrice))), 1e12) : 0,
        // Order of the Profits tab sections, moved with the arrows on each header.
        profitsOrder: readProfitsOrder(parsed.profitsOrder),
        // Profits/Settings sections folded shut by tapping their header (per device).
        closedSections: Array.isArray(parsed.closedSections) ? parsed.closedSections.filter((k) => typeof k === 'string') : [],
        // Settings > Look: use FLIPR's classic (2.53) styling instead of the default.
        publicLook: parsed.publicLook === true,
        // Show the auto-log pop-ups (buy/sale confirmations). On by default. A pure UI
        // choice, so it is device-local (not synced); the storage-full warning ignores it.
        showToasts: typeof parsed.showToasts === 'boolean' ? parsed.showToasts : true,
      };
    } catch (e) {
      return { feeMode: 'bazaar', collapsed: false, scanPageText: true, holdingsMode: 'separate', marketTaxHelper: true, marketQuality: true, trackTrades: true, tradePricelist: 'ask', manualScan: isPDA(), launcherMode: 'float', dockIndex: null, activeTab: 'main', panelPos: null, collapsedPos: null, panelSize: null, pointsSellPrice: 0, minBuyPrice: 0, profitsOrder: readProfitsOrder(null), closedSections: [], publicLook: false, showToasts: true };
    }
  }

  // Profits tab sections the user can reorder (player request, BimboLeGino). A function,
  // not a const, because loadSettings runs during init before a const here would exist.
  function profitsSectionKeys() { return ['realized', 'unrealized', 'daily', 'items', 'disposals', 'recent']; }
  function readProfitsOrder(v) {
    const keys = profitsSectionKeys();
    const out = Array.isArray(v) ? v.filter((k, i) => keys.includes(k) && v.indexOf(k) === i) : [];
    for (const k of keys) if (!out.includes(k)) out.push(k); // new sections appear in default spot order
    return out;
  }

  // A settings save is not always a DATA change. Device-local fields (open tab,
  // panel position/size, folded sections, launcher...) are never adopted from the
  // cloud, so touching it for them stamped this device newest and made the next
  // cloudPull push stale lots/sales over a newer snapshot instead of adopting it.
  // Synced fields still reach the cloud, through cloudTouch -> the reconcile below.
  function saveSettings(settings) {
    let changed;
    try {
      const stored = readJSON(SETTINGS_KEY, {}) || {};
      const keys = new Set([...Object.keys(stored), ...Object.keys(settings)]);
      changed = [...keys].filter((k) => JSON.stringify(stored[k]) !== JSON.stringify(settings[k]));
    } catch (e) { changed = null; } // unreadable copy: treat it as a real change
    const synced = changed === null
      ? Object.keys(settings)
      : changed.filter((k) => !CLOUD_DEVICE_LOCAL_SETTINGS.includes(k));
    if (!writeJSON(SETTINGS_KEY, settings, false)) log('saveSettings failed');
    if (!synced.length) return;
    cloudTouch(synced); // no-op until the cloud layer is ready (see cloudTouchImpl)
  }

  // Disposals ledger load/save (mirror loadLots/saveLots). See DISPOSALS_KEY.
  function loadDisposals() {
    const parsed = readJSON(DISPOSALS_KEY, []);
    return Array.isArray(parsed) ? parsed : [];
  }
  function saveDisposals() {
    return noteBatchSave(writeJSON(DISPOSALS_KEY, disposals));
  }
  // Opt-in IndexedDB storage (Torn PDA, experimental): fill the in-memory Map before
  // ANY FLIPR state is read, so every Store.get below sees the same data. With the
  // flag off this is a no-op and nothing is awaited, so nothing changes for anyone
  // who does not opt in.
  if (idbFlagOn()) await Store.preload();
  let lots = loadLots();
  let disposals = loadDisposals();
  let settings = loadSettings();

  // On the PDA the app injects the user's own key into PDA_API_KEY for us, so there
  // is nothing to type in and nothing to store - it is the same key, for the same
  // account, used the same read-only way (see the COMPLIANCE NOTE at the top). A key
  // the user has already saved themselves still wins, so switching to the PDA never
  // silently swaps which key a configured install is using.
  function getApiKey() {
    try {
      const v = Store.get(API_KEY_NAME, '');
      if (typeof v === 'string' && v) return v;
      return isPDA() ? PDA_API_KEY : '';
    } catch (e) {
      return isPDA() ? PDA_API_KEY : '';
    }
  }

  function setApiKey(key) {
    try {
      Store.set(API_KEY_NAME, key);
    } catch (e) {
      log('setApiKey failed', e);
    }
  }

  function loadItemCatalog() {
    try {
      const parsed = readJSON(ITEM_CATALOG_KEY, {}) || {};
      return {
        fetchedAt: typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : 0,
        names: parsed.names && typeof parsed.names === 'object' ? parsed.names : {},
        // Per-item type + abroad (foreign-shop) buy price, kept so the
        // Set-exchange-value tool can price plushie/flower sets at abroad cost without
        // a second API call. meta[id] = { type, buy }. Empty on a catalog cached before
        // this field existed - ensureItemCatalog refetches once to backfill it.
        meta: parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {},
      };
    } catch (e) {
      return { fetchedAt: 0, names: {}, meta: {} };
    }
  }

  function saveItemCatalog(catalog) {
    // Evicted to free storage: keep it in memory for the rest of this page load
    // instead of immediately refilling the space we just freed.
    if (catalogEvicted) return;
    writeJSON(ITEM_CATALOG_KEY, catalog, false); // daily cache, not synced
  }

  function loadLogState() {
    const parsed = readJSON(LOG_STATE_KEY, {}) || {};
    return { lastTimestamp: typeof parsed.lastTimestamp === 'number' ? parsed.lastTimestamp : 0 };
  }

  function saveLogState(stateObj) {
    writeJSON(LOG_STATE_KEY, stateObj);
  }

  // Lifetime points-purchase lots - a list of {qty, unitCost, ts}, one entry
  // per distinct price ever paid (merged the same way addLot() merges
  // regular items: same price combines, different prices stay separate) -
  // decremented when you sell them. See the POINTS TRACKER section
  // below for why points are tracked separately from lots/Holdings.
  function loadPointsStats() {
    return normalizePoints(readJSON(POINTS_STATS_KEY, []));
  }
  function normalizePoints(parsed) {
    try {
      if (Array.isArray(parsed)) {
        return parsed.filter((p) => p && p.qty > 0 && p.unitCost >= 0);
      }
      // One-time migration from the earlier single-blended-total shape
      // ({ totalQty, totalSpent }) into one lot, so an already-tracked
      // total isn't lost now that purchases are split out by price -
      // the per-price breakdown for anything bought before this change
      // just isn't recoverable.
      if (parsed && parsed.totalQty > 0) {
        return [{ qty: parsed.totalQty, unitCost: parsed.totalSpent / parsed.totalQty, ts: Date.now() }];
      }
      return [];
    } catch (e) {
      return [];
    }
  }

  function savePointsStats(pointsLots) {
    return noteBatchSave(writeJSON(POINTS_STATS_KEY, pointsLots));
  }

  // Realized-sales store: ONE object holding lifetime running totals (never
  // pruned, so lifetime profit survives even after old detail rows age out) plus a
  // capped list of recent per-sale records for the detail view. Kept under a single
  // key so a sale updates both atomically and one cross-tab listener keeps another
  // open tab in sync. Totals accumulate; they are never recomputed from `recent`.
  // Money input parser that understands Torn shorthand: "50k", "1.5m",
  // "2b", "$4,517,899". The old strip-non-digits parse turned "50k" into $50.
  // Returns NaN for empty/garbage so callers keep their own fallback.
  function parseMoneyInput(s) {
    const m = String(s == null ? '' : s).trim().toLowerCase().replace(/[$,\s]/g, '').match(/^(\d*\.?\d+)([kmb])?$/);
    if (!m) return NaN;
    return Number(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2]] || 1);
  }
  // "Ignore buys under $ each": whole dollars only. Commas and a leading $ are
  // forgiven; empty, 0 or anything else means off. Clamped so a typo cannot
  // silently exclude every buy.
  function parseMinBuyPrice(s) {
    const t = String(s == null ? '' : s).trim().replace(/^\$/, '').replace(/,/g, '').trim();
    if (!/^\d+$/.test(t)) return 0;
    return Math.min(Number(t), 1e12);
  }

  // Local-calendar day key (YYYY-MM-DD) for the permanent per-day
  // profit ledger. Local, not TCT/UTC: "how much did I make each day" reads as the
  // player's own calendar day. Sortable as a plain string.
  function dayKeyOf(ts) {
    const d = new Date(Number(ts) || Date.now());
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  function emptyDayBucket() {
    return { profit: 0, proceeds: 0, cost: 0, fee: 0, count: 0 };
  }
  // Permanent per-item ledger (salesData.items, keyed by item name) - the same
  // frozen-accumulator pattern as `daily`: recordSale adds, unbookSale reverses, it is
  // never trimmed, so "which items made/lost me the most" outlives the 200-row recent
  // cap. m* = the flip-matched (known cost) portion; qty/proceeds/fee = the whole sale.
  // Manual cost bases are folded in at render time, never written here.
  function emptyItemBucket() {
    return { qty: 0, count: 0, proceeds: 0, fee: 0, mQty: 0, mProceeds: 0, mCost: 0, profit: 0, firstTs: null, lastTs: null };
  }
  // sign 1 books one sale record into its item bucket, -1 takes it back out.
  function bookItemSale(items, r, sign) {
    const name = String((r && r.itemName) || '').trim();
    if (!name) return;
    const qty = Number(r.qty) || 0;
    const proceeds = Number(r.proceeds) || 0;
    const mQty = Number(r.matchedQty) || 0;
    const unit = qty > 0 ? proceeds / qty : 0;
    let b = items[name];
    if (!b) {
      if (sign < 0) return;
      b = emptyItemBucket();
      items[name] = b;
    }
    b.qty += sign * qty;
    b.count += sign;
    b.proceeds += sign * proceeds;
    b.fee += sign * (Number(r.fee) || 0);
    b.mQty += sign * mQty;
    b.mProceeds += sign * unit * mQty;
    b.mCost += sign * (Number(r.matchedCost) || 0);
    b.profit += sign * (Number(r.profit) || 0);
    const ts = Number(r.ts);
    if (sign > 0 && Number.isFinite(ts) && ts > 0) {
      b.firstTs = b.firstTs == null ? ts : Math.min(b.firstTs, ts);
      b.lastTs = b.lastTs == null ? ts : Math.max(b.lastTs, ts);
    }
    if (b.count <= 0) delete items[name];
  }
  // First load after this ledger was added (or a snapshot from before it): seed it from
  // whatever recent rows still exist, so existing users see something straight away.
  function seedItemLedger(recent) {
    const items = {};
    for (const r of (recent || [])) bookItemSale(items, r, 1);
    return items;
  }
  function itemLedger() {
    if (!salesData.items || typeof salesData.items !== 'object' || Array.isArray(salesData.items)) {
      salesData.items = seedItemLedger(salesData.recent);
    }
    return salesData.items;
  }
  // Folds one no-basis sale's hand-entered cost basis into the permanent day and item
  // ledgers - the SAME arithmetic clearRecentSales uses. A manual basis lives only on
  // its `recent` row, so this is how that profit survives once the row is trimmed or
  // cleared. Frozen totals are never touched.
  function foldManualBasisInto(r, daily, items) {
    if (!r || r.matchedQty > 0) return;
    const c = Number(r.manualCost);
    if (!Number.isFinite(c)) return;
    const p = Number(r.proceeds) || 0;
    const day = daily[dayKeyOf(r.ts)];
    if (day) { day.profit += p - c; day.cost += c; }
    const b = items[String(r.itemName || '').trim()];
    if (b) { b.mQty += Number(r.qty) || 0; b.mProceeds += p; b.mCost += c; b.profit += p - c; }
  }
  // Before the oldest `recent` rows are trimmed: carry what they add at render time into
  // permanent storage so the displayed numbers do not change when they age out. The
  // manual basis goes into day + item (foldManualBasisInto); the part that only reached
  // the headline is kept in salesData.manualAdj. The frozen totals are deliberately left
  // untouched.
  function foldDroppedSales(dropped) {
    if (!dropped || !dropped.length) return;
    const daily = salesData.daily || (salesData.daily = {});
    const items = itemLedger();
    for (const r of dropped) {
      if (r.matchedQty > 0) continue;
      const c = Number(r.manualCost);
      if (!Number.isFinite(c)) continue;
      foldManualBasisInto(r, daily, items);
      const p = Number(r.proceeds) || 0;
      const adj = salesData.manualAdj || (salesData.manualAdj = { profit: 0, proceeds: 0, qty: 0 });
      adj.profit += p - c;
      adj.proceeds += p;
      adj.qty += Number(r.qty) || 0;
      const folded = salesData.folded || (salesData.folded = {});
      folded[r.id] = { ts: r.ts, itemName: r.itemName, qty: Number(r.qty) || 0, proceeds: p, manualCost: c };
      for (const id of Object.keys(folded).slice(0, -200)) delete folded[id];
    }
  }
  function emptySalesTotals() {
    return {
      realizedProfit: 0, // matchedProceeds - matchedCost, the number the user asked for
      matchedProceeds: 0, // NET proceeds of the portion of sales matched to a known lot
      matchedCost: 0, // cost basis of that matched portion
      matchedQty: 0,
      untrackedProceeds: 0, // NET proceeds of sold units with no recorded cost (crime loot etc.)
      untrackedQty: 0,
      feePaid: 0, // total Item Market sales tax paid (0 for bazaar) - FLIPR's whole thesis, quantified
      salesCount: 0,
      firstTs: null,
      lastTs: null,
    };
  }
  function loadSales() {
    try {
      return normalizeSales(readJSON(SALES_KEY, {}));
    } catch (e) {
      return { totals: emptySalesTotals(), recent: [], daily: {}, items: {} };
    }
  }
  function normalizeSales(parsed) {
    const totals = Object.assign(emptySalesTotals(), parsed && parsed.totals);
    const recent = Array.isArray(parsed && parsed.recent) ? parsed.recent : [];
    // Permanent per-day profit ledger, keyed YYYY-MM-DD. Unlike
    // `recent` it is NEVER trimmed, so day-by-day history survives past the 200-row
    // cap. On first load (no `daily` yet) seed it from whatever recent rows we still
    // have so existing testers see history immediately; from then on recordSale
    // maintains it and the recent cap stops mattering.
    let daily = (parsed && parsed.daily && typeof parsed.daily === 'object' && !Array.isArray(parsed.daily)) ? parsed.daily : null;
    if (!daily) {
      daily = {};
      for (const r of recent) {
        const dk = dayKeyOf(r.ts);
        let d = daily[dk];
        if (!d) { d = emptyDayBucket(); daily[dk] = d; }
        d.profit += Number(r.profit) || 0;
        d.proceeds += Number(r.proceeds) || 0;
        d.cost += Number(r.matchedCost) || 0;
        d.fee += Number(r.fee) || 0;
        d.count += 1;
      }
    }
    const items = (parsed && parsed.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items))
      ? parsed.items
      : seedItemLedger(recent);
    const out = { totals, recent, daily, items };
    // Rows trimmed from `recent` park their hand-typed cost basis here
    // (foldDroppedSales); dropping it on load lost it at every page reload.
    if (parsed && parsed.manualAdj && typeof parsed.manualAdj === 'object' && !Array.isArray(parsed.manualAdj)) out.manualAdj = parsed.manualAdj;
    // Which hand-costed rows are in manualAdj, so sync can fold each only once.
    if (parsed && parsed.folded && typeof parsed.folded === 'object' && !Array.isArray(parsed.folded)) out.folded = parsed.folded;
    return out;
  }
  function saveSales(data) {
    return noteBatchSave(writeJSON(SALES_KEY, data));
  }

  // The permanent "already stored" ledger for the API path: a flat list of every
  // Torn log-entry id that has ever been turned into a lot. Kept as an array (for
  // FIFO capping) mirrored by a Set (for O(1) lookup).
  function loadProcessedLogIds() {
    const parsed = readJSON(PROCESSED_LOG_IDS_KEY, []);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  }

  function saveProcessedLogIds(ids) {
    // Return the write result so processLogEntries can refuse to record a batch
    // whose "already stored" memory did not stick (storage full on the PDA).
    return writeJSON(PROCESSED_LOG_IDS_KEY, ids);
  }

  // Bidirectional DOM<->API reconciliation tickets, shape { dom: {fp:[expiryMs]},
  // api: {fp:[expiryMs]} }. Stored in GM storage (not just memory) so the
  // reconciliation survives a page reload and is visible to every open tab. Each
  // push/consume does a load-modify-save. See the AUTO-DETECT dedup section for how
  // the two sides reconcile the instant on-page scan against the (laggy) API poll.
  function loadTickets() {
    return normalizeTickets(readJSON(PENDING_TICKETS_KEY, {}));
  }
  function normalizeTickets(parsed) {
    const norm = (o) => {
      const out = {};
      if (o && typeof o === 'object' && !Array.isArray(o)) {
        for (const [k, v] of Object.entries(o)) {
          if (Array.isArray(v)) out[k] = v.filter((n) => typeof n === 'number');
        }
      }
      return out;
    };
    return { dom: norm(parsed && parsed.dom), api: norm(parsed && parsed.api) };
  }

  function saveTickets(t) {
    writeJSON(PENDING_TICKETS_KEY, t);
  }

  let itemCatalog = loadItemCatalog();
  let logState = loadLogState();
  let pointsLots = loadPointsStats();
  let salesData = loadSales();
  let processedLogIds = loadProcessedLogIds();
  let processedLogIdSet = new Set(processedLogIds);

  // One-time desktop repair. Cloud sync used to copy the WHOLE settings
  // object between devices, so the PDA's "manual scan" default (on) landed on desktop
  // and silently switched off desktop's API log poll - identical repeat buys (e.g. 3x
  // "30 points from X") that the on-page path dedups then never got logged. Settings
  // sync now keeps device-local fields (see CLOUD_DEVICE_LOCAL_SETTINGS); this clears
  // the leaked value once. The log watermark is floored to "now" so the resumed poll
  // does not deep-backfill days of buys the on-page path already logged. Store.set
  // directly (not saveSettings) - cloudTouch is not safe to reach this early in init.
  try {
    if (!Store.get('flipr_manualscan_fix_v1', '') && !isPDA()) {
      if (settings.manualScan) {
        settings.manualScan = false;
        Store.set(SETTINGS_KEY, JSON.stringify(settings));
        logState = { lastTimestamp: Math.floor(Date.now() / 1000) };
        Store.set(LOG_STATE_KEY, JSON.stringify(logState));
      }
      Store.set('flipr_manualscan_fix_v1', '1');
    }
  } catch (e) { log('manualScan repair failed', e); }

  function isLogIdProcessed(id) {
    return processedLogIdSet.has(String(id));
  }
  // Records an id as stored-forever. Returns false if it was already recorded
  // (caller can treat that as "someone already handled this entry"). In memory only:
  // processLogEntries (the only caller) saves the list once per batch.
  let processedLogIdsDirty = false;
  function markLogIdProcessed(id) {
    const key = String(id);
    if (processedLogIdSet.has(key)) return false;
    processedLogIdSet.add(key);
    processedLogIds.push(key);
    while (processedLogIds.length > PROCESSED_LOG_IDS_MAX) {
      const dropped = processedLogIds.shift();
      processedLogIdSet.delete(dropped);
    }
    processedLogIdsDirty = true;
    return true;
  }

  // Hands a claimed id back. Called when a recognised entry could NOT be turned into a
  // record (an unknown `data` shape): a claimed-but-never-imported id is invisible to
  // every later poll AND to "Import missed logs", so a parser fix could never recover
  // the buy. Re-reading the entry costs nothing - the poll re-fetches that window anyway.
  function unmarkLogIdProcessed(id) {
    const key = String(id);
    const at = processedLogIds.indexOf(key);
    if (at < 0) return;
    processedLogIds.splice(at, 1);
    processedLogIdSet.delete(key);
    saveProcessedLogIds(processedLogIds);
  }

  // Each open Torn tab runs its own independent copy of this script, with
  // its own in-memory `lots`/`pointsLots` loaded once at page load - a
  // purchase caught by the tab where it actually happened writes to GM
  // storage correctly, but any OTHER already-open tab (e.g. viewing the
  // Items page while several Bazaar tabs are open buying things) has no way
  // to know storage changed underneath it and just keeps showing whatever
  // it loaded when IT started (reported: real bazaar purchases confirmed
  // in other tabs never showed up in Holdings on the tab the panel was
  // being watched from). GM_addValueChangeListener fires in every tab
  // except the one that made the write (the `remote` flag distinguishes
  // "another tab changed this" from "I just changed this myself", so this
  // doesn't loop back on our own saves) - reload from storage and re-render
  // whenever another tab logs something new.
  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(STORAGE_KEY, (name, oldValue, newValue, remote) => {
      if (!remote) return;
      lots = loadLots();
      renderAll();
    });
    GM_addValueChangeListener(POINTS_STATS_KEY, (name, oldValue, newValue, remote) => {
      if (!remote) return;
      pointsLots = loadPointsStats();
      renderAll();
    });
    // A sale logged in another open tab updates both the realized-profit totals and
    // (via the lots write it made) Holdings; adopt the new sales ledger and re-render
    // so this tab's Profits tab is not stale. The lots change rides in on the
    // STORAGE_KEY listener above.
    GM_addValueChangeListener(SALES_KEY, (name, oldValue, newValue, remote) => {
      if (!remote) return;
      salesData = loadSales();
      sellBench = loadSellBench();
      renderAll();
    });
    // A disposal made in another tab: adopt the new ledger and re-render.
    GM_addValueChangeListener(DISPOSALS_KEY, (name, oldValue, newValue, remote) => {
      if (!remote) return;
      disposals = loadDisposals();
      renderAll();
    });
    // Keep the "already stored" ledger in sync with whatever another open tab has
    // recorded, so two tabs both polling the same key don't each log the same
    // entry (see processLogEntries). No re-render needed - this is dedup state,
    // not display state.
    GM_addValueChangeListener(PROCESSED_LOG_IDS_KEY, (name, oldValue, newValue, remote) => {
      if (!remote) return;
      processedLogIds = loadProcessedLogIds();
      processedLogIdSet = new Set(processedLogIds);
    });
    // Same idea for settings: a fee mode / holdings-lump / instant-detection
    // change made in one tab was previously invisible to other already-open tabs
    // (each read its own in-memory `settings` from page load and never re-read
    // storage), so the other tab kept using the old value until reloaded. Adopt
    // only these SHARED, data-affecting choices from another tab. Per-tab UX state
    // (collapsed, dragged position, which tab is open) is deliberately left alone
    // so another tab can't move or collapse this one's panel out from under you.
    GM_addValueChangeListener(SETTINGS_KEY, (name, oldValue, newValue, remote) => {
      if (!remote) return;
      const incoming = loadSettings();
      let changed = false;
      let holdingsModeChanged = false;
      let launcherModeChanged = false;
      let marketQualityChanged = false;
      for (const k of ['feeMode', 'holdingsMode', 'scanPageText', 'marketTaxHelper', 'marketQuality', 'trackTrades', 'tradePricelist', 'launcherMode', 'minBuyPrice', 'manualScan', 'pointsSellPrice', 'showToasts']) {
        if (settings[k] !== incoming[k]) {
          if (k === 'holdingsMode') holdingsModeChanged = true;
          if (k === 'launcherMode') launcherModeChanged = true;
          if (k === 'marketQuality') marketQualityChanged = true;
          settings[k] = incoming[k];
          changed = true;
        }
      }
      if (!changed) return;
      if (holdingsModeChanged) unbindPriceInput(); // the bound entry's id no longer matches the new mode
      if (launcherModeChanged) applyLauncherMode(); // stand up / tear down the bottom-bar button to match
      if (marketQualityChanged) applyMarketQuality(); // draw or clear the market overlay to match
      syncSettingsControls();
      renderAll();
    });
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  CLOUD SYNC (opt-in cross-device backup)
  ////////////////////////////////////////////////////////////////////////////
  // Optional and OFF until the user turns it on (see the COMPLIANCE NOTE up top).
  // When on, FLIPR keeps the user's OWN tracked data mirrored to a private per-
  // account document so the same Torn account stays in sync across desktop and the
  // Torn PDA. It never uploads the API key, never performs a game action, and the
  // whole document is deleted when sync is turned off. Reuses BUSTR's already-
  // deployed Firebase project + auth function (that function verifies the Torn key
  // server-side and mints a token scoped to the user's own verified id, so a user
  // can only ever touch their own row).
  //
  // Transport is platform adaptive, the same split FLIPR already makes for storage:
  //   desktop  -> GM_xmlhttpRequest (dodges torn.com's connect-src CSP; fetch is
  //               blocked for these cross-origin hosts)
  //   Torn PDA -> PDA_httpGet / PDA_httpPost, the PDA's native bridge. It has no
  //               PATCH, so writes use Firestore's documents:commit endpoint (a
  //               POST) with an `update` write and no updateMask, which fully
  //               overwrites/creates the doc - exactly the full-snapshot we want.
  //
  // Reconciliation is full-snapshot, newest-device-wins (v1): each device stamps a
  // local dataModifiedAt whenever its data changes; at load, if the cloud copy is
  // strictly newer it is adopted wholesale, otherwise this device's copy is pushed
  // up. Known v1 limit: editing on two devices between syncs lets the later push
  // win and the other device's not-yet-synced edits are overwritten.
  const CLOUD_W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
  const cloudHasGMXhr = typeof GM_xmlhttpRequest !== 'undefined';
  const cloudHasPDABridge = () => typeof CLOUD_W.PDA_httpGet === 'function' && typeof CLOUD_W.PDA_httpPost === 'function';

  // One request helper over both transports. Only GET and POST are ever used (see
  // the commit note above), so the PDA bridge covers everything.
  function cloudRequest(method, url, headers, body) {
    return new Promise((resolve, reject) => {
      const done = (status, text) => resolve({ status: Number(status || 0), text: String(text == null ? '' : text) });
      if (isPDA() && cloudHasPDABridge()) {
        let settled = false;
        const guard = setTimeout(() => { if (!settled) { settled = true; reject(new Error('request timed out')); } }, CLOUD_TIMEOUT_MS);
        const fin = (r) => { if (settled) return; settled = true; clearTimeout(guard); done((r && r.status) || 0, (r && r.responseText) || ''); };
        const err = (e) => { if (settled) return; settled = true; clearTimeout(guard); reject(e instanceof Error ? e : new Error('network error')); };
        try {
          const p = method === 'GET'
            ? CLOUD_W.PDA_httpGet(url, headers || {})
            : CLOUD_W.PDA_httpPost(url, headers || {}, body == null ? '' : body);
          Promise.resolve(p).then(fin, err);
        } catch (e) { err(e); }
        return;
      }
      if (cloudHasGMXhr) {
        const opts = {
          method, url, headers: headers || {}, timeout: CLOUD_TIMEOUT_MS,
          onload: (r) => done(r.status, r.responseText),
          onerror: () => reject(new Error('network error')),
          ontimeout: () => reject(new Error('request timed out')),
        };
        if (body != null) opts.data = body;
        GM_xmlhttpRequest(opts);
        return;
      }
      reject(new Error('cloud sync needs a userscript manager or the Torn PDA'));
    });
  }

  // Firestore typed-value (de)serialisation.
  function cloudToFs(v) {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === 'string') return { stringValue: v };
    if (Array.isArray(v)) return { arrayValue: { values: v.map(cloudToFs) } };
    if (typeof v === 'object') {
      const fields = {}; for (const k of Object.keys(v)) fields[k] = cloudToFs(v[k]);
      return { mapValue: { fields } };
    }
    return { stringValue: String(v) };
  }
  function cloudFromFs(val) {
    if (!val || typeof val !== 'object') return undefined;
    if ('nullValue' in val) return null;
    if ('booleanValue' in val) return val.booleanValue;
    if ('integerValue' in val) return Number(val.integerValue);
    if ('doubleValue' in val) return Number(val.doubleValue);
    if ('stringValue' in val) return val.stringValue;
    if ('arrayValue' in val) return ((val.arrayValue && val.arrayValue.values) || []).map(cloudFromFs);
    if ('mapValue' in val) {
      const out = {}; const f = (val.mapValue && val.mapValue.fields) || {};
      for (const k of Object.keys(f)) out[k] = cloudFromFs(f[k]);
      return out;
    }
    return undefined;
  }

  const cloudDocPath = (uid) => `projects/${CLOUD_PROJECT_ID}/databases/(default)/documents/flipr_users/${uid}`;
  const cloudDocUrl = (uid) => `https://firestore.googleapis.com/v1/${cloudDocPath(uid)}`;
  const cloudChunkPath = (uid, i) => `${cloudDocPath(uid)}/chunks/${i}`;
  const cloudCommitUrl = () => `https://firestore.googleapis.com/v1/projects/${CLOUD_PROJECT_ID}/databases/(default)/documents:commit`;
  const cloudBatchGetUrl = () => `https://firestore.googleapis.com/v1/projects/${CLOUD_PROJECT_ID}/databases/(default)/documents:batchGet`;
  // A Firestore document is capped at 1 MiB, which a heavy account (thousands of
  // open lots) passes easily. A COMMIT is not capped like that, so a big snapshot
  // is split into chunk documents written together with its manifest in ONE
  // atomic commit: a reader can never see half a snapshot.
  const CLOUD_CHUNK_CHARS = 700 * 1024; // per document, with room under 1 MiB for the wrapper
  const CLOUD_MAX_REQUEST_CHARS = 8 * 1024 * 1024; // under Firestore's 10 MiB write request cap
  function cloudErrorDetail(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    try {
      const j = JSON.parse(raw);
      const m = j && j.error && j.error.message;
      if (m) return String(m);
    } catch (e) { /* not JSON */ }
    return raw.length > 200 ? raw.slice(0, 200) + '...' : raw;
  }
  const cloudKb = (n) => Math.round(n / 1024) + ' KB';
  // The debug upload lands in its OWN collection, one doc per verified Torn/Firebase
  // uid, overwritten on every send. Separate from flipr_users so a debug send can
  // never touch (or restore) the user's synced data, and one doc keeps retention
  // trivial: the latest send is all that is kept.
  const debugDocPath = (uid) => `projects/${CLOUD_PROJECT_ID}/databases/(default)/documents/${DEBUG_UPLOAD_COLLECTION}/${uid}`;

  // Auth session (refresh token, uid, playerId), enabled flag, and sync meta all
  // live in their OWN device-local keys via Store - kept out of `settings`, out of
  // CLOUD_SYNC_KEYS, and out of the debug export on purpose.
  let cloudAuth = null;
  let cloudIdToken = null, cloudIdTokenExpiry = 0, cloudPushTimer = null, cloudBusy = false;
  // Size of the last snapshot and when the last push fired: a big account is pushed less often (see cloudPushSoon).
  let cloudLastSnapChars = 0, cloudLastPushAt = 0, cloudPushQueuedAt = 0, cloudLastInputAt = 0;
  const cloudLoadAuth = () => {
    if (cloudAuth) return cloudAuth;
    try { const raw = Store.get(CLOUD_AUTH_KEY, ''); cloudAuth = raw ? JSON.parse(raw) : null; } catch (e) { cloudAuth = null; }
    return cloudAuth;
  };
  const cloudSaveAuth = (a) => {
    cloudAuth = a ? { ...a, proj: CLOUD_PROJECT_ID } : null; // proj: which Firebase project these tokens belong to
    try { if (a) Store.set(CLOUD_AUTH_KEY, JSON.stringify(cloudAuth)); else Store.del(CLOUD_AUTH_KEY); } catch (e) { /* ignore */ }
  };
  const cloudEnabled = () => { try { return Store.get(CLOUD_ENABLED_KEY, '0') === '1'; } catch (e) { return false; } };
  const setCloudEnabled = (on) => { try { Store.set(CLOUD_ENABLED_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ } };
  const cloudLoadMeta = () => { try { const raw = Store.get(CLOUD_META_KEY, ''); return raw ? JSON.parse(raw) : {}; } catch (e) { return {}; } };
  const cloudSaveMeta = (m) => { try { Store.set(CLOUD_META_KEY, JSON.stringify(m || {})); } catch (e) { /* ignore */ } };
  // Debug-upload consent flags (see DEBUG_UPLOAD_KEY). Function declarations, not
  // consts, so an early Diag error during init can never hit a TDZ reference.
  function debugUploadPrefs() {
    try {
      const raw = Store.get(DEBUG_UPLOAD_KEY, '');
      const p = raw ? JSON.parse(raw) : {};
      return { auto: !!p.auto, full: !!p.full, lastAutoAt: Number(p.lastAutoAt) || 0 };
    } catch (e) { return { auto: false, full: false, lastAutoAt: 0 }; }
  }
  function saveDebugUploadPrefs(p) {
    try { Store.set(DEBUG_UPLOAD_KEY, JSON.stringify({ auto: !!p.auto, full: !!p.full, lastAutoAt: Number(p.lastAutoAt) || 0 })); } catch (e) { /* ignore */ }
  }
  const cloudSignedIn = () => { const a = cloudLoadAuth(); return !!(a && a.refreshToken); };
  const cloudAvailable = () => (isPDA() ? cloudHasPDABridge() : cloudHasGMXhr);

  async function cloudSignIn(apiKey) {
    const r1 = await cloudRequest('POST', CLOUD_FUNCTION_URL, { 'Content-Type': 'application/json' }, JSON.stringify({ apiKey, app: 'flipr', v: SCRIPT_VERSION }));
    const d1 = JSON.parse(r1.text || '{}');
    if (r1.status !== 200) throw new Error(d1.error || ('auth failed (' + r1.status + ')'));
    const r2 = await cloudRequest('POST',
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${CLOUD_FIREBASE_API_KEY}`,
      { 'Content-Type': 'application/json' }, JSON.stringify({ token: d1.token, returnSecureToken: true }));
    const d2 = JSON.parse(r2.text || '{}');
    if (r2.status !== 200) throw new Error((d2.error && d2.error.message) || 'sign-in failed');
    cloudIdToken = d2.idToken;
    cloudIdTokenExpiry = Date.now() + (Number(d2.expiresIn || 3600) - 60) * 1000;
    cloudSaveAuth({ refreshToken: d2.refreshToken, uid: d1.uid, playerId: d1.playerId });
    return cloudLoadAuth();
  }
  async function cloudRefreshToken() {
    const a = cloudLoadAuth();
    if (!a || !a.refreshToken) throw new Error('not signed in');
    const r = await cloudRequest('POST',
      `https://securetoken.googleapis.com/v1/token?key=${CLOUD_FIREBASE_API_KEY}`,
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      'grant_type=refresh_token&refresh_token=' + encodeURIComponent(a.refreshToken));
    const d = JSON.parse(r.text || '{}');
    if (r.status !== 200) throw new Error((d.error && d.error.message) || 'token refresh failed');
    cloudIdToken = d.id_token;
    cloudIdTokenExpiry = Date.now() + (Number(d.expires_in || 3600) - 60) * 1000;
    if (d.refresh_token) cloudSaveAuth({ ...a, refreshToken: d.refresh_token });
  }
  async function cloudEnsureToken() {
    if (cloudIdToken && Date.now() < cloudIdTokenExpiry) return cloudIdToken;
    await cloudRefreshToken();
    return cloudIdToken;
  }

  // Chunk documents the last read/write saw, so a shrinking snapshot can delete its
  // leftovers. A stale chunk is unreadable anyway (the manifest names the count), it
  // would just cost space.
  let cloudKnownChunks = 0;

  async function cloudFsGet(uid) {
    const t = await cloudEnsureToken();
    const r = await cloudRequest('GET', cloudDocUrl(uid), { Authorization: 'Bearer ' + t });
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Error('cloud read failed (' + r.status + ')');
    const doc = JSON.parse(r.text || '{}');
    const fields = doc.fields || {};
    const updateTime = doc.updateTime; // kept as the raw string: it has nanoseconds
    if (!fields.data) return null;
    const updatedAt = fields.updatedAt ? Number(cloudFromFs(fields.updatedAt)) : 0;
    const data = cloudFromFs(fields.data) || {};
    // Chunked snapshot (see CLOUD_CHUNK_CHARS): the manifest only says how many
    // chunks there are; each chunk is a plain string and they rejoin into the JSON.
    if (data.__chunked) {
      const n = Number(data.n) || 0;
      if (!(n > 0)) throw new Error('cloud snapshot is incomplete (bad manifest)');
      const br = await cloudRequest('POST', cloudBatchGetUrl(),
        { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
        JSON.stringify({ documents: [cloudDocPath(uid), ...Array.from({ length: n }, (_, i) => cloudChunkPath(uid, i))] }));
      if (br.status !== 200) throw new Error('cloud read failed (' + br.status + ')');
      // batchGet answers in any order.
      const docs = new Map(JSON.parse(br.text || '[]').filter((d) => d && d.found).map((d) => [d.found.name, d.found]));
      const head = docs.get(cloudDocPath(uid));
      // Another device wrote between the two reads: the chunks are not this manifest's.
      if (!head || head.updateTime !== updateTime) throw new Error('cloud snapshot changed while reading');
      const parts = [];
      for (let i = 0; i < n; i++) {
        const found = docs.get(cloudChunkPath(uid, i));
        const f = found && found.fields;
        // Never return a partial snapshot: the caller could adopt it, or push its
        // own data over a good one.
        if (!f || !f.data) throw new Error(`cloud snapshot is incomplete (chunk ${i + 1} of ${n} missing)`);
        parts.push(cloudFromFs(f.data));
      }
      cloudKnownChunks = n;
      return { data: JSON.parse(parts.join('')), updatedAt, updateTime };
    }
    // Original one-document format (a map of storage key -> string), still written
    // for small snapshots so older FLIPR versions keep reading it.
    cloudKnownChunks = 0;
    return { data, updatedAt, updateTime };
  }
  // precondition: { updateTime } or { exists: false }. A rejected write throws with .conflict.
  // Returns the written document's updateTime.
  async function cloudFsSet(uid, snap, updatedAt, forceSingle, precondition) {
    const t = await cloudEnsureToken();
    const playerId = String((cloudLoadAuth() || {}).playerId || '');
    const text = JSON.stringify(snap);
    const chunked = !forceSingle && text.length > CLOUD_CHUNK_CHARS;
    const writes = [];
    let n = 0;
    if (!chunked) {
      writes.push({ update: {
        name: cloudDocPath(uid),
        fields: {
          data: cloudToFs(snap),
          updatedAt: cloudToFs(updatedAt),
          playerId: cloudToFs(playerId),
          scriptVersion: cloudToFs(SCRIPT_VERSION),
          v: cloudToFs(1),
        },
      } });
      for (let i = 0; i < cloudKnownChunks; i++) writes.push({ delete: cloudChunkPath(uid, i) });
    } else {
      const parts = [];
      // Split by code units, but never between a surrogate pair: half a pair would
      // not survive the UTF-8 trip through Firestore.
      for (let i = 0; i < text.length;) {
        let end = Math.min(i + CLOUD_CHUNK_CHARS, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        parts.push(text.slice(i, end));
        i = end;
      }
      n = parts.length;
      parts.forEach((p, i) => writes.push({ update: { name: cloudChunkPath(uid, i), fields: { data: cloudToFs(p) } } }));
      writes.push({ update: {
        name: cloudDocPath(uid),
        fields: {
          // A manifest, not data: __chunked can never collide with a flipr_* key.
          data: cloudToFs({ __chunked: 1, n }),
          updatedAt: cloudToFs(updatedAt),
          playerId: cloudToFs(playerId),
          scriptVersion: cloudToFs(SCRIPT_VERSION),
          v: cloudToFs(2),
        },
      } });
      for (let i = n; i < cloudKnownChunks; i++) writes.push({ delete: cloudChunkPath(uid, i) });
    }
    // `update` with no updateMask = full overwrite + create-if-absent (commit
    // semantics), and every write in one commit applies atomically.
    const main = writes.findIndex((w) => w.update && w.update.name === cloudDocPath(uid));
    if (precondition) writes[main].currentDocument = precondition;
    const body = JSON.stringify({ writes });
    if (body.length > CLOUD_MAX_REQUEST_CHARS) {
      try {
        Diag.note('cloudTooLarge', Object.entries(snap)
          .map(([k, v]) => [k, String(v).length]).sort((a, b) => b[1] - a[1]).slice(0, 4)
          .map(([k, len]) => k + '=' + cloudKb(len)).join(' '));
      } catch (e) { /* diagnostics never block a write */ }
      throw new Error(`too much data to sync (${cloudKb(body.length)}, the limit is ${cloudKb(CLOUD_MAX_REQUEST_CHARS)}): nothing was sent`);
    }
    const r = await cloudRequest('POST', cloudCommitUrl(), { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body);
    if (r.status === 403 && chunked) {
      // The chunks subcollection is not allowed yet (its Firestore rule is a
      // separate deploy). Fall back to the original single document: it works up
      // to 1 MiB and fails with a clear reason above it, exactly as before.
      cloudKnownChunks = 0;
      return cloudFsSet(uid, snap, updatedAt, true, precondition);
    }
    if (r.status !== 200) {
      const why = cloudErrorDetail(r.text);
      const err = new Error('cloud write failed (' + r.status + ')' + (why ? ': ' + why : '') + ' [' + cloudKb(body.length) + ']');
      err.conflict = !!precondition && /"status"\s*:\s*"(FAILED_PRECONDITION|ALREADY_EXISTS|ABORTED|NOT_FOUND)"/.test(r.text || '');
      throw err;
    }
    cloudKnownChunks = n;
    let res = {};
    try { res = JSON.parse(r.text || '{}'); } catch (e) { /* no token: the next sync reads first */ }
    return (res.writeResults && res.writeResults[main] && res.writeResults[main].updateTime) || res.commitTime;
  }
  async function cloudFsDelete(uid) {
    // Chunks are separate documents: read the manifest first so none are orphaned.
    try { await cloudFsGet(uid); } catch (e) { /* delete what is known anyway */ }
    const t = await cloudEnsureToken();
    const writes = [{ delete: cloudDocPath(uid) }];
    for (let i = 0; i < cloudKnownChunks; i++) writes.push({ delete: cloudChunkPath(uid, i) });
    const body = JSON.stringify({ writes });
    const r = await cloudRequest('POST', cloudCommitUrl(), { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body);
    if (r.status !== 200) {
      const why = cloudErrorDetail(r.text);
      throw new Error('cloud delete failed (' + r.status + ')' + (why ? ': ' + why : ''));
    }
    cloudKnownChunks = 0;
  }

  // One debug upload = one full overwrite of flipr_debug/<uid>. Same commit shape
  // as cloudFsSet (update without updateMask = set-whole-document), but a separate
  // path and a payload that is a single JSON string plus a few plain fields, so
  // nothing here can read or rewrite the user's synced snapshot.
  async function debugFsSet(uid, kind, jsonText) {
    const t = await cloudEnsureToken();
    const writeDoc = {
      name: debugDocPath(uid),
      fields: {
        data: cloudToFs(jsonText),
        at: cloudToFs(String(Date.now())),
        kind: cloudToFs(kind),
        scriptVersion: cloudToFs(SCRIPT_VERSION),
        platform: cloudToFs(isPDA() ? 'pda' : 'desktop'),
        // The Torn id behind this upload, so a report can be tied to a player
        // (and reached) without decoding the Firebase uid. Public info, and the
        // UI already says uploads are keyed to the user's Torn ID.
        playerId: cloudToFs(String((cloudLoadAuth() || {}).playerId || '')),
      },
    };
    const body = JSON.stringify({ writes: [{ update: writeDoc }] });
    const r = await cloudRequest('POST', cloudCommitUrl(), { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body);
    if (r.status !== 200) {
      const why = cloudErrorDetail(r.text);
      throw new Error('debug upload failed (' + r.status + ')' + (why ? ': ' + why : ''));
    }
  }
  async function debugFsDelete(uid) {
    const t = await cloudEnsureToken();
    const body = JSON.stringify({ writes: [{ delete: debugDocPath(uid) }] });
    const r = await cloudRequest('POST', cloudCommitUrl(), { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body);
    if (r.status !== 200) throw new Error('debug delete failed (' + r.status + ')');
  }

  // ---- Three-way cloud merge (DESIGN-cloud-merge.md). Not wired in yet. ----
  // Pure: strings in, strings out, in cloudBuildSnapshot()'s shape. `base` is
  // cloudMergeBase() of the last cloud content this device already contains.
  // result = cloud + (local - base).
  function mergeHash(v) {
    const str = JSON.stringify(v);
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193);
    return h >>> 0;
  }
  function mergeParse(snap, key) {
    let raw;
    try { raw = JSON.parse(snap[key]); } catch (e) { return undefined; }
    if (key === SALES_KEY) return normalizeSales(raw);
    if (key === SELL_BENCH_KEY) return normalizeSellBench(raw);
    if (key === POINTS_STATS_KEY) return normalizePoints(raw);
    if (key === PENDING_TICKETS_KEY) return normalizeTickets(raw);
    if (key === STORAGE_KEY) return Array.isArray(raw) ? foldLots(raw) : [];
    if ([DISPOSALS_KEY, PROCESSED_LOG_IDS_KEY, PROCESSED_TRADES_KEY].includes(key)) return Array.isArray(raw) ? raw : [];
    return raw && typeof raw === 'object' ? raw : {};
  }
  // Device-local, never synced. The base is what the last sync left; the journal
  // lists events recorded since, so one the cloud also recorded is counted once.
  const CLOUD_BASE_KEY = 'flipr_sync_base_v1';
  const SYNC_JOURNAL_KEY = 'flipr_sync_journal_v1';
  let journalBuf = null; // the journal while a log batch runs: written once, at its end
  const journalRead = () => journalBuf || readJSON(SYNC_JOURNAL_KEY, []);
  // Without a base the next sync is newest-wins, which is safe where a partial journal is not.
  function cloudDropBase() {
    journalBuf = null;
    Store.del(CLOUD_BASE_KEY);
    Store.del(SYNC_JOURNAL_KEY);
  }
  function journalFlush(journal) {
    if (journal.length > 300 || !writeJSON(SYNC_JOURNAL_KEY, journal, false)) cloudDropBase();
  }
  function journalWrite(journal) {
    if (logBatchActive) journalBuf = journal;
    else journalFlush(journal);
  }
  // keep: entries to keep when the batch failed part way, undefined = all.
  function journalEndBatch(keep) {
    const journal = journalBuf;
    journalBuf = null;
    if (journal && Store.get(CLOUD_BASE_KEY, null)) journalFlush(keep === undefined ? journal : journal.slice(0, keep));
  }
  function journalEvent(ev) {
    if (!Store.get(CLOUD_BASE_KEY, null)) return; // never synced: nothing to merge against
    const journal = journalRead();
    journal.push(ev);
    journalWrite(journal);
  }
  // The log poll claimed a buy the page already stored: give its journal entry the log id.
  function journalPairLog(fp, at, key) {
    const journal = journalRead();
    const ev = journal.find((e) => e.t === 'buy' && !e.key && e.fp === fp && Math.abs(e.at - at) <= TICKET_MATCH_MS);
    if (!ev) return;
    ev.key = key;
    journalWrite(journal);
  }
  // Remember on the lot (it syncs) which log entries it holds: the other device's evidence.
  function stampLog(row, key) {
    if (row && key) row.logs = [...new Set([...(row.logs || []), key])].slice(-30);
  }
  // What a record path took from lots (by id) or points (by rounded unit cost).
  function lotsTaken(before, after, idOf) {
    const left = new Map();
    for (const r of after) left.set(idOf(r), (left.get(idOf(r)) || 0) + r.qty);
    const out = {};
    for (const r of before) out[idOf(r)] = (out[idOf(r)] || 0) + r.qty;
    for (const id of Object.keys(out)) {
      out[id] -= left.get(id) || left.get(Number(id)) || 0;
      if (!out[id]) delete out[id];
    }
    return out;
  }
  function dropEventFromLedgers(sales, row, sell) {
    const keep = salesData;
    salesData = sales;
    try { unbookSale(row); } finally { salesData = keep; }
    sales.recent.splice(sales.recent.indexOf(row), 1);
    const k = normalize(row.itemName);
    const b = sell && row.market !== 'points' && row.market !== 'shop' && sell.items[k];
    if (!b) return;
    b.qty -= row.qty;
    b.proceeds -= row.proceeds;
    if (!(b.qty > 0)) delete sell.items[k];
  }
  // An event both sides recorded is one the base should already hold: move it
  // there (buys, consumption) or take this device's copy out (rows, tickets).
  // Mutates its arguments. Returns true if anything matched.
  function applyJournal(base, local, cloud, journal) {
    const moved = {}; // this device's lot id -> the cloud's id for the same buy
    let hit = false;
    const takeTicket = (snap, side, fp, at, known) => {
      const times = ((snap[PENDING_TICKETS_KEY] || {})[side] || {})[fp] || [];
      let best = -1;
      for (let i = 0; i < times.length; i++) {
        const d = Math.abs(times[i] - at);
        if (d <= TICKET_MATCH_MS && !(known || []).includes(times[i]) && (best < 0 || d < Math.abs(times[best] - at))) best = i;
      }
      if (best < 0) return false;
      times.splice(best, 1);
      return true;
    };
    const consume = (ev) => {
      for (const [id, q] of Object.entries(ev.lots || {})) {
        const was = base.lots[moved[id] || id];
        if (was) base.lots[moved[id] || id] = [was[0], was[1] - q, was[2]];
      }
      for (const [cost, q] of Object.entries(ev.pts || {})) base.points[cost] = (base.points[cost] || 0) - q;
    };
    const order = [...journal].sort((a, b) => (a.t === 'buy' ? 0 : 1) - (b.t === 'buy' ? 0 : 1));
    for (const ev of order) {
      if (ev.t === 'buy') {
        const rows = cloud[ev.pt != null ? POINTS_STATS_KEY : STORAGE_KEY] || [];
        const same = (r) => (ev.pt != null ? Math.round(r.unitCost) === ev.pt
          : normalize(r.itemName) === ev.name && Math.round(r.unitCost) === ev.cost && (r.statsKey ?? null) === ev.statsKey);
        let theirs = ev.key ? rows.find((r) => (r.logs || []).includes(ev.key) && same(r)) : null;
        const opposite = ev.kind === 'dom' ? 'api' : 'dom';
        const ticket = ev.kind !== 'trade' && takeTicket(cloud, opposite, ev.fp, ev.at, (base.tickets[opposite] || {})[ev.fp]);
        if (!theirs && !ticket) continue;
        hit = ev.done = true;
        if (ev.kind !== 'trade') { // leftovers would swallow a later real buy at this price
          takeTicket(local, ev.kind, ev.fp, ev.at);
          takeTicket(cloud, ev.kind, ev.fp, ev.at);
        }
        if (ev.pt != null) { base.points[ev.pt] = (base.points[ev.pt] || 0) + ev.q; continue; }
        const lots = local[STORAGE_KEY] || [];
        const find = (id) => lots.find((l) => String(l.id) === String(id));
        const drop = (row) => lots.splice(lots.indexOf(row), 1);
        const id = moved[ev.lot] || ev.lot;
        const was = base.lots[id];
        if (was) { base.lots[id] = [was[0], was[1] + ev.q, was[2]]; continue; }
        theirs = theirs || rows.find((r) => same(r) && !base.lots[r.id]) || rows.find(same);
        let mine = find(id);
        if (!theirs) { // the cloud has already sold it all
          if (mine && !((mine.qty -= ev.q) > 0)) drop(mine);
          continue;
        }
        const keep = find(theirs.id);
        if (mine && keep && mine !== keep) {
          keep.qty += mine.qty;
          keep.uids = [...new Set([...(keep.uids || []), ...(mine.uids || [])])];
          drop(mine);
        } else if (mine) mine.id = theirs.id;
        moved[ev.lot] = theirs.id;
        mine = find(theirs.id);
        if (mine) { // the on-page copy has no seller or uid; the log one does
          mine.seller = theirs.seller = mine.seller ?? theirs.seller ?? null;
          mine.uids = theirs.uids = [...new Set([...(mine.uids || []), ...(theirs.uids || [])])];
        }
        const now = base.lots[theirs.id];
        base.lots[theirs.id] = now ? [now[0], now[1] + ev.q, now[2]] : [mergeLotHash(theirs), ev.q, []];
      } else if (ev.t === 'sale') {
        const row = ((cloud[SALES_KEY] || {}).recent || []).find((r) => r.logId === ev.key);
        if (!row) continue;
        hit = ev.done = true;
        const sales = local[SALES_KEY];
        // shortcut: a row already trimmed past the 200-row cap is not unbooked.
        const mine = sales && sales.recent.find((r) => r.id === ev.row);
        if (mine) dropEventFromLedgers(sales, mine, local[SELL_BENCH_KEY]);
        consume(ev);
      } else if (ev.t === 'use') {
        if (!(cloud[DISPOSALS_KEY] || []).some((d) => d.logId === ev.key && normalize(d.itemName) === ev.name)) continue;
        hit = ev.done = true;
        const mine = local[DISPOSALS_KEY] || [];
        const at = mine.findIndex((d) => d.id === ev.disp);
        if (at >= 0) mine.splice(at, 1);
        consume(ev);
      }
    }
    for (const ev of journal) {
      if (ev.done || !ev.lots) continue;
      ev.lots = Object.fromEntries(Object.entries(ev.lots).map(([id, q]) => [moved[id] || id, q]));
    }
    return hit;
  }
  // A hand-costed row both devices trimmed from Recent Sales since the base is
  // folded into both ledgers: count one of those folds as already synced.
  function foldTwice(base, local, cloud) {
    const l = (local[SALES_KEY] || {}).folded || {}, c = (cloud[SALES_KEY] || {}).folded || {};
    let hit = false;
    for (const id of Object.keys(l)) {
      if (!c[id] || (base.folded || {})[id]) continue;
      hit = true;
      const r = l[id];
      foldManualBasisInto(r, base.nums.daily, base.nums.items);
      const adj = base.nums.manualAdj;
      adj.profit = (adj.profit || 0) + r.proceeds - r.manualCost;
      adj.proceeds = (adj.proceeds || 0) + r.proceeds;
      adj.qty = (adj.qty || 0) + r.qty;
    }
    return hit;
  }
  // Base and journal move together: a matched event left behind would be applied twice.
  function cloudSaveBase(snap, keep, at, uid) {
    const base = Object.assign(cloudMergeBase(snap), { at, uid, chunks: cloudKnownChunks });
    if (!writeJSON(CLOUD_BASE_KEY, base, false) || !writeJSON(SYNC_JOURNAL_KEY, keep || [], false)) cloudDropBase();
  }
  // A cloud copy from a build without the merge: what it lacks means nothing, so
  // keep everything here and only add what is new there.
  function mergeAdditions(base, local, cloud, key) {
    if (key === SALES_KEY) {
      const out = JSON.parse(JSON.stringify(local));
      const have = new Set(out.recent.map(mergeRowId)), logs = new Set(out.recent.map((r) => r.logId).filter(Boolean));
      for (const r of cloud.recent) {
        const id = mergeRowId(r);
        if (have.has(id) || base.rows[id] !== undefined || logs.has(r.logId)) continue;
        mergeBookRow(out, r);
      }
      return out;
    }
    if (key === SELL_BENCH_KEY) {
      const items = Object.assign({}, local.items);
      for (const k of Object.keys(cloud.items)) if (!items[k] && !base.sell[k]) items[k] = cloud.items[k];
      return Object.assign({}, local, { items });
    }
    const idOf = key === POINTS_STATS_KEY ? (r) => String(Math.round(r.unitCost)) : mergeRowId;
    const was = key === POINTS_STATS_KEY ? base.points : key === STORAGE_KEY ? base.lots : base.disposals;
    const theirs = new Map(cloud.map((r) => [idOf(r), r]));
    const have = new Set(local.map(idOf));
    const out = local.slice();
    for (const [id, r] of theirs) if (!have.has(id) && was[id] === undefined) out.push(r);
    return out;
  }
  // recordSale's bookkeeping for a row that already exists.
  function mergeBookRow(sales, r) {
    const qty = Number(r.qty) || 0, m = Number(r.matchedQty) || 0, unit = qty > 0 ? r.proceeds / qty : 0;
    const t = sales.totals;
    t.realizedProfit += r.profit; t.matchedProceeds += unit * m; t.matchedCost += r.matchedCost; t.matchedQty += m;
    t.untrackedProceeds += unit * (qty - m); t.untrackedQty += qty - m; t.feePaid += r.fee; t.salesCount += 1;
    t.firstTs = t.firstTs === null ? r.ts : Math.min(t.firstTs, r.ts);
    t.lastTs = t.lastTs === null ? r.ts : Math.max(t.lastTs, r.ts);
    const dk = dayKeyOf(r.ts);
    const day = sales.daily[dk] || (sales.daily[dk] = emptyDayBucket());
    day.profit += r.profit; day.proceeds += r.proceeds; day.cost += r.matchedCost; day.fee += r.fee; day.count += 1;
    bookItemSale(sales.items, r, 1);
    sales.recent.push(r);
  }
  // Union of two lists, except that what either side removed since the base stays removed.
  function mergeSet(base, local, cloud) {
    const b = new Set(base || []), l = new Set(local || []), c = new Set(cloud || []);
    return [...new Set([...c, ...l])].filter((x) => !b.has(x) || (l.has(x) && c.has(x)));
  }
  const mergeRowId = (r) => String(r.id != null ? r.id : mergeHash(r));
  // FIFO id lists, newest last. Fill the cap from both newest ends in turn, so
  // neither device's recent ids are cut to make room for the other's old ones.
  function mergeIds(local, cloud, cap) {
    const c = cloud.map(String).reverse(), l = local.map(String).reverse();
    const seen = new Set();
    for (let i = 0; i < Math.max(c.length, l.length) && seen.size < cap; i++) {
      if (i < c.length) seen.add(c[i]);
      if (i < l.length) seen.add(l[i]);
    }
    return [...seen].slice(0, cap).reverse();
  }
  function mergeRows(base, local, cloud) {
    const l = new Map(local.map((r) => [mergeRowId(r), r]));
    const c = new Map(cloud.map((r) => [mergeRowId(r), r]));
    const out = [];
    for (const id of new Set([...c.keys(), ...l.keys()])) {
      const mine = l.get(id), theirs = c.get(id), was = base[id];
      if (was === undefined) out.push(theirs || mine);
      else if (mine && theirs) out.push(mergeHash(mine) !== was ? mine : theirs);
    }
    return out.sort((x, y) => (Number(x.ts) || 0) - (Number(y.ts) || 0));
  }
  // qty and uids change on every sale, so they merge on their own and don't mark a row edited.
  const mergeLotHash = (lot) => mergeHash(Object.assign({}, lot, { qty: 0, uids: 0, logs: 0 }));
  function mergeLots(base, local, cloud) {
    const l = new Map(local.map((x) => [mergeRowId(x), x]));
    const c = new Map(cloud.map((x) => [mergeRowId(x), x]));
    const out = [];
    for (const id of new Set([...c.keys(), ...l.keys()])) {
      const mine = l.get(id), theirs = c.get(id), was = base[id];
      if (!was) { out.push(theirs || mine); continue; }
      const qty = (Number(theirs && theirs.qty) || 0) + (Number(mine && mine.qty) || 0) - was[1];
      if (!(qty > 0)) continue;
      const row = Object.assign({}, mine && (!theirs || mergeLotHash(mine) !== was[0]) ? mine : theirs, { qty });
      // A side that dropped the lot entirely says nothing about individual copies.
      if (mine && theirs) row.uids = mergeSet(was[2], mine.uids, theirs.uids);
      const logs = mergeSet([], mine && mine.logs, theirs && theirs.logs);
      if (logs.length) row.logs = logs.slice(-30);
      out.push(row);
    }
    return out;
  }
  // Points lots have no id: they are one bucket per rounded unit cost.
  function mergePoints(base, local, cloud) {
    const bucket = (rows) => {
      const m = new Map();
      for (const p of rows) {
        const k = Math.round(p.unitCost);
        const got = m.get(k);
        if (got) { got.qty += p.qty; if (p.logs) got.logs = mergeSet([], got.logs, p.logs); }
        else m.set(k, Object.assign({}, p));
      }
      return m;
    };
    const l = bucket(local), c = bucket(cloud);
    const out = [];
    for (const k of new Set([...c.keys(), ...l.keys()])) {
      const mine = l.get(k), theirs = c.get(k);
      const qty = (theirs ? theirs.qty : 0) + (mine ? mine.qty : 0) - (base[k] || 0);
      if (!(qty > 0)) continue;
      const row = Object.assign({}, theirs || mine, { qty });
      const logs = mergeSet([], mine && mine.logs, theirs && theirs.logs);
      if (logs.length) row.logs = logs.slice(-30);
      out.push(row);
    }
    return out;
  }
  // Frozen accumulators: add this device's change since the base onto the cloud's number.
  function mergeNums(base, local, cloud, key) {
    if (key === 'firstTs' || key === 'lastTs') {
      const ts = [local, cloud].filter((v) => v != null);
      return ts.length ? (key === 'firstTs' ? Math.min(...ts) : Math.max(...ts)) : null;
    }
    const some = local !== undefined ? local : cloud;
    if (some && typeof some === 'object') {
      const out = {};
      for (const k of new Set([...Object.keys(cloud || {}), ...Object.keys(local || {})])) {
        out[k] = mergeNums(base && base[k], local && local[k], cloud && cloud[k], k);
      }
      return out;
    }
    if (typeof some === 'number') return (Number(cloud) || 0) + (Number(local) || 0) - (Number(base) || 0);
    return local !== undefined && (local !== base || cloud === undefined) ? local : cloud;
  }
  function mergeSales(base, local, cloud) {
    const nums = (x) => ({ totals: x.totals, daily: x.daily, items: x.items, manualAdj: x.manualAdj || {} });
    const out = mergeNums(base.nums, nums(local), nums(cloud));
    out.totals.salesCount = Math.max(0, out.totals.salesCount || 0);
    for (const group of [out.daily, out.items]) {
      for (const k of Object.keys(group)) if (!(group[k].count > 0)) delete group[k];
    }
    if (!Object.keys(out.manualAdj).length) delete out.manualAdj;
    const folded = Object.assign({}, cloud.folded, local.folded);
    if (Object.keys(folded).length) out.folded = folded;
    return Object.assign(out, { recent: mergeRows(base.rows, local.recent, cloud.recent) });
  }
  function mergeSell(base, local, cloud) {
    const items = mergeNums(base.items, local.items, cloud.items);
    for (const k of Object.keys(items)) if (!(items[k].qty > 0)) delete items[k];
    return { seeded: local.seeded || cloud.seeded, items };
  }
  // Compact on purpose (PDA storage is small): hashes, quantities and the running sums.
  function cloudMergeBase(snap) {
    const get = (k) => (typeof snap[k] === 'string' ? mergeParse(snap, k) : undefined);
    const byId = (rows, fn) => Object.fromEntries((rows || []).map((r) => [mergeRowId(r), fn(r)]));
    const sales = get(SALES_KEY) || normalizeSales({});
    const points = {};
    for (const p of get(POINTS_STATS_KEY) || []) points[Math.round(p.unitCost)] = (points[Math.round(p.unitCost)] || 0) + p.qty;
    const h = {};
    for (const k of Object.keys(snap)) {
      const v = get(k);
      if (v !== undefined) h[k] = mergeHash(v);
    }
    return {
      v: 1,
      h,
      lots: byId(get(STORAGE_KEY), (l) => [mergeLotHash(l), Number(l.qty) || 0, l.uids || []]),
      points,
      rows: byId(sales.recent, mergeHash),
      folded: Object.fromEntries(Object.keys(sales.folded || {}).map((id) => [id, 1])),
      nums: { totals: sales.totals, daily: sales.daily, items: sales.items, manualAdj: sales.manualAdj || {} },
      disposals: byId(get(DISPOSALS_KEY), mergeHash),
      sell: (get(SELL_BENCH_KEY) || normalizeSellBench(null)).items,
      tickets: get(PENDING_TICKETS_KEY) || normalizeTickets(null),
      settings: get(SETTINGS_KEY) || {},
    };
  }
  function cloudMergeSnapshots(base, local, cloud, journal, oldCloud) {
    const out = {};
    base = JSON.parse(JSON.stringify(base));
    const parse = (snap) => {
      const m = {};
      for (const k of Object.keys(snap)) if (typeof snap[k] === 'string') m[k] = mergeParse(snap, k);
      return m;
    };
    const mine = parse(local), theirs = parse(cloud);
    const matched = applyJournal(base, mine, theirs, journal || []);
    const changed = foldTwice(base, mine, theirs) || matched;
    if (changed) {
      const write = (snap, m) => {
        const copy = Object.assign({}, snap);
        for (const k of Object.keys(m)) if (m[k] !== undefined) copy[k] = JSON.stringify(m[k]);
        return copy;
      };
      local = write(local, mine);
      cloud = write(cloud, theirs);
    }
    const whole = [STORAGE_KEY, SALES_KEY, POINTS_STATS_KEY, DISPOSALS_KEY, SELL_BENCH_KEY, PENDING_TICKETS_KEY];
    for (const k of new Set([...Object.keys(cloud), ...Object.keys(local)])) {
      if (k === DIAG_KEY) { if (local[k] !== undefined) out[k] = local[k]; continue; }
      const l = typeof local[k] === 'string' ? mergeParse(local, k) : undefined;
      const c = typeof cloud[k] === 'string' ? mergeParse(cloud, k) : undefined;
      // A key one side doesn't have says nothing: never read it as "deleted".
      if (l === undefined || c === undefined) { out[k] = l !== undefined ? local[k] : cloud[k]; continue; }
      // Exact when only one side moved: no float drift from adding and subtracting.
      if (whole.includes(k)) {
        const lh = mergeHash(l), ch = mergeHash(c);
        // After a journal match the base has moved, so only "both equal" is safe.
        if (lh === ch || (!changed && ch === base.h[k])) { out[k] = local[k]; continue; }
        if (!changed && !oldCloud && lh === base.h[k]) { out[k] = cloud[k]; continue; }
      }
      let m;
      if (oldCloud && k !== PENDING_TICKETS_KEY && whole.includes(k)) m = mergeAdditions(base, l, c, k);
      else if (k === STORAGE_KEY) m = mergeLots(base.lots, l, c);
      else if (k === SALES_KEY) m = mergeSales(base, l, c);
      else if (k === POINTS_STATS_KEY) m = mergePoints(base.points, l, c);
      else if (k === DISPOSALS_KEY) m = mergeRows(base.disposals, l, c);
      else if (k === SELL_BENCH_KEY) m = mergeSell({ items: base.sell }, l, c);
      else if (k === PENDING_TICKETS_KEY) {
        m = {};
        for (const side of ['dom', 'api']) {
          m[side] = {};
          for (const f of new Set([...Object.keys(c[side]), ...Object.keys(l[side])])) {
            const at = mergeSet(base.tickets[side][f], l[side][f], c[side][f]).sort((x, y) => x - y);
            if (at.length) m[side][f] = at;
          }
        }
      } else if (k === PROCESSED_LOG_IDS_KEY || k === PROCESSED_TRADES_KEY) {
        m = mergeIds(l, c, k === PROCESSED_LOG_IDS_KEY ? PROCESSED_LOG_IDS_MAX : 500);
      } else if (k === LOG_STATE_KEY) {
        m = { lastTimestamp: Math.max(Number(l.lastTimestamp) || 0, Number(c.lastTimestamp) || 0) };
      } else if (k === BACKFILL_KEY) {
        m = Object.assign({}, c.done && !l.done ? c : l);
        const attempts = Math.max(Number(l.attempts) || 0, Number(c.attempts) || 0);
        if (attempts) m.attempts = attempts;
      } else if (k === SETTINGS_KEY) {
        m = {};
        for (const f of new Set([...Object.keys(c), ...Object.keys(l)])) {
          const changed = JSON.stringify(l[f]) !== JSON.stringify(base.settings[f]);
          m[f] = CLOUD_DEVICE_LOCAL_SETTINGS.includes(f) || changed || c[f] === undefined ? l[f] : c[f];
        }
      } else {
        m = l; // a key this version does not know how to merge
      }
      out[k] = JSON.stringify(m);
    }
    return out;
  }

  function cloudBuildSnapshot() {
    const snap = {};
    for (const k of CLOUD_SYNC_KEYS) {
      const v = Store.get(k, null);
      if (typeof v === 'string' && v.length) snap[k] = v;
    }
    return snap;
  }
  // Writes a cloud snapshot into local storage, then re-reads every in-memory
  // cache from storage and redraws - the same thing the cross-tab listener does,
  // so adopted data shows with no page reload. Uses Store.set directly (not the
  // save* wrappers) so it never triggers cloudTouch and loops back into a push.
  function cloudApplySnapshot(snap) {
    if (!snap || typeof snap !== 'object') return;
    // Keep this device's own copy of device-local settings (scan mode,
    // panel position/size, launcher, open tab). Adopting them from another device is
    // how the PDA's manual-scan default switched off desktop's API poll.
    const localSettings = loadSettings();
    const localLogTs = loadLogState().lastTimestamp;
    for (const k of CLOUD_SYNC_KEYS) {
      // A missing key is NOT a clear (the pushing device may never have had it, or
      // runs a build that does not sync it). A clear arrives as an empty value.
      if (typeof snap[k] === 'string' && snap[k].length) Store.set(k, snap[k]);
    }
    // Never move this device's log watermark backwards: an older one from
    // another device would make the next poll deep-backfill buys already logged here.
    try {
      if (loadLogState().lastTimestamp < localLogTs) Store.set(LOG_STATE_KEY, JSON.stringify({ lastTimestamp: localLogTs }));
    } catch (e) { log('cloud log-state merge failed', e); }
    try {
      const merged = loadSettings();
      for (const f of CLOUD_DEVICE_LOCAL_SETTINGS) merged[f] = localSettings[f];
      Store.set(SETTINGS_KEY, JSON.stringify(merged));
    } catch (e) { log('cloud settings merge failed', e); }
    lots = loadLots();
    disposals = loadDisposals();
    sellBench = loadSellBench();
    settings = loadSettings();
    logState = loadLogState();
    pointsLots = loadPointsStats();
    salesData = loadSales();
    processedLogIds = loadProcessedLogIds();
    processedLogIdSet = new Set(processedLogIds);
    try { processedTrades = loadProcessedTrades(); } catch (e) { /* loaded later; fine */ }
    try { if (typeof syncSettingsControls === 'function') syncSettingsControls(); } catch (e) { /* panel may not exist yet */ }
    try { renderAll(); } catch (e) { /* panel may not exist yet */ }
  }

  const SYNC_MARK = 'flipr_sync'; // { v, id }, inside the data: old builds ignore it
  const SYNC_BACKUP_KEY = 'flipr_sync_backup_v1';
  const CLOUD_SYNC_TRIES = 3;
  function syncBase(uid) {
    const base = readJSON(CLOUD_BASE_KEY, null);
    if (base && base.uid && base.uid !== uid) { cloudDropBase(); return null; }
    return base;
  }
  // Takes a cloud copy into local storage. Synchronous, so no record can slip in
  // between reading local storage and writing it. Returns true if it adopted the
  // cloud copy whole (first sync with a newer cloud).
  function cloudTakeIn(uid, cloud) {
    const meta = cloudLoadMeta();
    let mark = null;
    try { mark = JSON.parse(cloud.data[SYNC_MARK]); } catch (e) { /* written by an older build */ }
    // A push that "failed" but reached the server: that copy is already in here.
    if (mark && meta.tried && mark.id === meta.tried.id) {
      cloudSaveBase(cloud.data, journalRead().slice(meta.tried.n), cloud.updateTime, uid);
      delete meta.tried;
      cloudSaveMeta(meta);
    }
    const base = syncBase(uid);
    if (!base) { // first sync: newest wins, as before
      if (!(cloud.updatedAt > Number(meta.dataModifiedAt || 0))) return false;
      const theirs = Object.assign({}, cloud.data);
      for (const k of Object.keys(meta.force || {})) delete theirs[k];
      cloudApplySnapshot(theirs);
      cloudSaveBase(cloud.data, [], cloud.updateTime, uid);
      cloudSaveMeta({ ...cloudLoadMeta(), dataModifiedAt: cloud.updatedAt, lastSyncAt: Date.now() });
      return true;
    }
    if (base.at && base.at === cloud.updateTime) return false; // nothing new there
    if (Store.get(SYNC_BACKUP_KEY, null) === null) { // one copy from before the first merge
      writeJSON(SYNC_BACKUP_KEY, { lots: Store.get(STORAGE_KEY, ''), sales: Store.get(SALES_KEY, ''), at: Date.now() }, false);
    }
    const theirs = Object.assign({}, cloud.data);
    delete theirs[SYNC_MARK];
    const journal = journalRead();
    const local = cloudBuildSnapshot();
    const merged = cloudMergeSnapshots(base, local, theirs, journal, !mark);
    for (const k of Object.keys(meta.force || {})) if (local[k] !== undefined) merged[k] = local[k];
    try { cloudApplySnapshot(merged); } catch (e) { cloudDropBase(); throw e; }
    cloudSaveBase(theirs, journal.filter((ev) => !ev.done), cloud.updateTime, uid);
    return false;
  }
  // One sync. push = local data changed: write straight over the version the base
  // came from, and only read if the server says the cloud has moved.
  async function cloudSyncNow(push) {
    const a = cloudLoadAuth(); if (!a) return;
    if (cloudBlocked()) return; // below the server's minimum version: sync is paused until the player updates
    let pending = cloudPendingSettings;
    cloudPendingSettings = null;
    for (let tries = 0; ; tries++) {
      const meta = cloudLoadMeta();
      const base = syncBase(a.uid);
      let cloud, token;
      if (push && !tries && base && base.at && !meta.replace && !meta.tried) {
        token = { updateTime: base.at };
        cloudKnownChunks = base.chunks || 0;
      } else {
        const seen = Store.get(CLOUD_BASE_KEY, null);
        cloud = await cloudFsGet(a.uid);
        if (!cloudEnabled()) return; // turned off meanwhile
        if (Store.get(CLOUD_BASE_KEY, null) !== seen && tries < CLOUD_SYNC_TRIES) continue; // another tab synced
        token = cloud ? (cloud.updateTime ? { updateTime: cloud.updateTime } : undefined) : { exists: false };
        // meta.replace (reset, a clear): overwrite the cloud, never merge it back in.
        if (cloud && !meta.replace && cloudTakeIn(a.uid, cloud)) {
          if (!pending && !meta.force) return;
          if (pending) {
            settings = { ...loadSettings(), ...pending };
            Store.set(SETTINGS_KEY, JSON.stringify(settings));
          }
        }
      }
      const snap = cloudBuildSnapshot();
      cloudLastSnapChars = Object.values(snap).reduce((t, v) => t + v.length, 0);
      if (cloud && !meta.replace && Object.keys(snap).every((k) => snap[k] === cloud.data[k])) {
        cloudSaveBase(snap, [], cloud.updateTime, a.uid);
        const idle = { ...cloudLoadMeta(), lastSyncAt: Date.now() };
        delete idle.tried;
        delete idle.force;
        cloudSaveMeta(idle);
        return;
      }
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const n = journalRead().length;
      const now = Date.now();
      const baseBefore = Store.get(CLOUD_BASE_KEY, null);
      cloudSaveMeta({ ...cloudLoadMeta(), tried: { id, n } });
      let at;
      try {
        at = await cloudFsSet(a.uid, { ...snap, [SYNC_MARK]: JSON.stringify({ v: 2, id }) }, now, false, token);
      } catch (e) {
        if (e.conflict && tries < CLOUD_SYNC_TRIES) continue;
        throw e;
      }
      // Events recorded while the write was in flight stay journalled.
      if (Store.get(CLOUD_BASE_KEY, null) === baseBefore) cloudSaveBase(snap, journalRead().slice(n), at, a.uid);
      const after = cloudLoadMeta();
      const next = { ...after, dataModifiedAt: now, lastSyncAt: now };
      delete next.tried;
      // else: cleared again mid-write
      if (after.replace === meta.replace) delete next.replace;
      if (JSON.stringify(after.force) === JSON.stringify(meta.force)) delete next.force;
      cloudSaveMeta(next);
      return;
    }
  }
  // One sync at a time in this tab.
  let cloudQueue = Promise.resolve();
  function cloudSync(push) {
    const run = cloudQueue.then(() => cloudSyncNow(push));
    cloudQueue = run.catch(() => {});
    return run;
  }
  // A clear: a delta would let another device's rows survive it, so these keys
  // are taken from this device at the next sync. Everything else still merges.
  function cloudForceReplace(keys) {
    if (!cloudEnabled() || !cloudSignedIn()) return;
    const meta = cloudLoadMeta();
    const force = { ...meta.force };
    for (const k of keys) force[k] = Date.now() + Math.random();
    cloudSaveMeta({ ...meta, force });
  }
  const CLOUD_IDLE_MS = 120000; // big accounts: no input for this long before a push
  try {
    const mark = () => { cloudLastInputAt = Date.now(); };
    for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'mousemove']) window.addEventListener(ev, mark, { passive: true, capture: true });
  } catch (e) { /* no window (self-check harness) */ }
  function cloudPushSoon() {
    if (!cloudEnabled() || !cloudSignedIn() || cloudBlocked()) return;
    // Every push re-reads, compares and re-writes the WHOLE snapshot on the page's main
    // thread. A heavy trader's is several MB and their saves never stop, so 4 s after each
    // save froze the page (player report, 3.5k lots, fixed by turning sync off). So past
    // ~400 KB the push happens only when the player has gone quiet (no input for 2 min),
    // once per burst of changes: after it, nothing more is sent until something changes
    // again. Held at most 30 min of constant use. Data is safe locally meanwhile and still
    // pushed on the next load if the tab closes first.
    const big = cloudLastSnapChars > 400000;
    const fire = () => {
      cloudPushQueuedAt = 0;
      cloudLastPushAt = Date.now();
      cloudSync(true).catch((e) => log('cloud push failed', e));
    };
    if (!big) {
      if (cloudPushTimer) clearTimeout(cloudPushTimer);
      cloudPushTimer = setTimeout(fire, CLOUD_PUSH_DEBOUNCE_MS);
      return;
    }
    if (cloudPushQueuedAt) return; // already waiting for a quiet moment
    cloudPushQueuedAt = Date.now();
    const due = () => {
      const quiet = Date.now() - cloudLastInputAt;
      if (quiet < CLOUD_IDLE_MS && Date.now() - cloudPushQueuedAt < 1800000) {
        cloudPushTimer = setTimeout(due, CLOUD_IDLE_MS - quiet + 1000);
        return;
      }
      fire();
    };
    cloudPushTimer = setTimeout(due, CLOUD_IDLE_MS);
  }
  // The hook every saver calls. Stamps this device's data as freshly changed (so
  // newest-wins favors it) and schedules a debounced push.
  // `settingsKeys` is set only by saveSettings: a settings change is not proof the
  // lots/sales copy here is newer than the cloud's, so it must NOT stamp. It is
  // parked, and re-applied if the sync adopts a newer cloud copy whole.
  let cloudPendingSettings = null;
  function cloudTouchImpl(settingsKeys) {
    if (!cloudEnabled() || !cloudSignedIn()) return;
    if (Array.isArray(settingsKeys) && settingsKeys.length) {
      cloudPendingSettings = { ...(cloudPendingSettings || {}) };
      for (const k of settingsKeys) cloudPendingSettings[k] = settings[k];
      cloudPushSoon();
      return;
    }
    const m = cloudLoadMeta(); m.dataModifiedAt = Date.now(); cloudSaveMeta(m);
    cloudPushSoon();
  }
  // Min gap between automatic cloud reconciles on the PDA (see cloudInitFromLoad).
  const CLOUD_PULL_MIN_INTERVAL_MS = 3 * 60 * 1000;
  // Big accounts: a pull downloads, parses and merges multi-MB, so do it far less often on page loads.
  const CLOUD_PULL_BIG_INTERVAL_MS = 30 * 60 * 1000;
  async function cloudInitFromLoad() {
    if (cloudAvailable()) await cloudMigrateAuth();
    if (!cloudEnabled() || !cloudSignedIn() || !cloudAvailable()) return;
    // Manual-scan mode: the cloud reconcile waits for the "Scan now" button,
    // never on load.
    if (settings.manualScan) return;
    // On the PDA, throttle the reconcile: this device's local copy is already
    // the authoritative fast path, so pulling on EVERY page load just adds a
    // network round-trip to each reload (a reported slowdown source). Pull at
    // most once per window. Desktop is unchanged - it pulls on every load as
    // before, so cross-device freshness there is untouched; the local-first
    // load path is instant either way.
    // Big accounts too: every Torn page load would otherwise download and compare a multi-MB
    // cloud copy. Local data is the fast path either way.
    if (isPDA() || String(Store.get(STORAGE_KEY, '') || '').length > 300000) {
      const lastSync = Number(cloudLoadMeta().lastSyncAt || 0);
      const gap = isPDA() ? CLOUD_PULL_MIN_INTERVAL_MS : CLOUD_PULL_BIG_INTERVAL_MS;
      if (lastSync && (Date.now() - lastSync) < gap) return;
    }
    cloudCheckVersion();
    cloudSync().catch((e) => log('cloud pull failed', e));
  }
  // Forced reconcile for the "Scan now" button - ignores the throttle and the
  // manual-mode skip above (the whole point of the tap is to sync now).
  function cloudPullNow() {
    if (!cloudEnabled() || !cloudSignedIn() || !cloudAvailable()) return Promise.resolve();
    return cloudSync().catch((e) => log('cloud pull failed', e));
  }
  async function cloudEnable() {
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('Save your Torn API key first, then turn on sync.');
    if (cloudBusy) return; cloudBusy = true;
    try {
      if (!cloudSignedIn()) await cloudSignIn(apiKey);
      setCloudEnabled(true);
      const a = cloudLoadAuth();
      cloudDropBase(); // a base from before sync was turned off says nothing now
      const cloud = await cloudFsGet(a.uid);
      // First enable: if a snapshot already exists (set up on another device),
      // adopt it rather than clobbering it with this device's state. Otherwise
      // this device seeds the cloud. Ongoing syncs then merge.
      if (cloud && cloud.data && Object.keys(cloud.data).length) {
        cloudApplySnapshot(cloud.data);
        cloudSaveBase(cloud.data, [], cloud.updateTime, a.uid);
        cloudSaveMeta({ dataModifiedAt: cloud.updatedAt, lastSyncAt: Date.now() });
      } else {
        await cloudSync();
      }
    } catch (e) {
      setCloudEnabled(false); // roll back so a failed enable leaves sync genuinely off
      throw e;
    } finally { cloudBusy = false; }
  }
  async function cloudDisableAndDelete() {
    const a = cloudLoadAuth();
    try {
      if (a) await cloudFsDelete(a.uid); // also deletes the chunk documents
    } catch (e) {
      // Nothing was deleted: keep sync on and the auth in place so it can be retried.
      showToast('FLIPR: cloud delete failed - ' + (e && e.message ? e.message : e) + '. Sync is still on; try again.');
      throw e;
    }
    // The debug upload is cloud data too - a "delete my cloud data" must not
    // leave it behind. Best effort: the main delete above is the important one.
    try { if (a) await debugFsDelete(a.uid); } catch (e) { log('debug delete failed', e); }
    setCloudEnabled(false);
    if (cloudPushTimer) { clearTimeout(cloudPushTimer); cloudPushTimer = null; }
    cloudPushQueuedAt = 0;
    cloudSaveAuth(null); cloudIdToken = null; cloudIdTokenExpiry = 0; cloudSaveMeta({});
    cloudDropBase();
  }
  // Used by "Reset all data" when sync is on: overwrite the cloud copy with the
  // cleared data so the user's other devices adopt it. Only deleting the copy let
  // the next device to sync push its old data straight back. Sync stays on.
  async function cloudWipe() {
    const a = cloudLoadAuth(); if (!a) return;
    if (cloudPushTimer) { clearTimeout(cloudPushTimer); cloudPushTimer = null; }
    cloudPushQueuedAt = 0;
    try { await debugFsDelete(a.uid); } catch (e) { log('debug wipe failed', e); }
    cloudSaveMeta({ dataModifiedAt: Date.now(), lastSyncAt: Date.now(), replace: Date.now() });
    cloudDropBase();
    try { await cloudSync(); } catch (e) { log('cloud wipe failed', e); }
  }

  // Update check, cloud-sync users only (no sign-in = nothing is ever sent). Once a day it
  // asks the sign-in server for the latest and minimum version. Below latest: a banner.
  // Below minimum: cloud sync pauses (local tracking keeps working) until they update.
  const UPDATE_INFO_KEY = 'flipr_update_info_v1';
  const verParts = (v) => String(v || '').split('.').map((n) => parseInt(n, 10) || 0);
  function verCmp(a, b) {
    const x = verParts(a), y = verParts(b);
    for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
    return 0;
  }
  function updateInfo() {
    try { return JSON.parse(Store.get(UPDATE_INFO_KEY, '') || '{}') || {}; } catch (e) { return {}; }
  }
  // Tokens from the old shared project (before FLIPR got its own) are useless here: sync waits for the re-sign-in below.
  const cloudAuthStale = () => { const a = cloudLoadAuth(); return !!(a && a.proj !== CLOUD_PROJECT_ID); };
  function cloudBlocked() {
    const i = updateInfo();
    return cloudAuthStale() || !!(i.min && verCmp(SCRIPT_VERSION, i.min) < 0);
  }
  // One-time move to FLIPR's own project: sign in again with the saved Torn key (sent once, as on
  // enable) and start from a clean sync base; the data was copied across server side.
  let cloudMigrateError = '';
  async function cloudMigrateAuth() {
    if (!cloudEnabled() || !cloudAuthStale()) return;
    const key = getApiKey();
    if (!key) return; // no key saved: the player turns sync back on by hand
    try {
      await cloudSignIn(key);
      cloudDropBase();
      cloudIdToken = null; cloudIdTokenExpiry = 0;
    } catch (e) {
      // Offline or busy: stays paused and retries next load. A refusal (e.g. key without Inventory) is shown.
      cloudMigrateError = /permission|too old|rejected/i.test(String(e && e.message)) ? String(e.message) : '';
      if (typeof cloudRefreshStatus === 'function') cloudRefreshStatus();
      try { cloudShowUpdate(); } catch (e2) { /* panel not built yet: first draw happens later */ }
    }
  }
  async function cloudCheckVersion() {
    if (!cloudEnabled() || !cloudSignedIn()) return;
    const i = updateInfo();
    if (i.at && (Date.now() - i.at) < 24 * 3600 * 1000) return;
    try {
      const r = await cloudRequest('POST', CLOUD_FUNCTION_URL, { 'Content-Type': 'application/json' },
        JSON.stringify({ op: 'version', app: 'flipr', v: SCRIPT_VERSION }));
      if (r.status !== 200) return;
      const d = JSON.parse(r.text || '{}');
      Store.set(UPDATE_INFO_KEY, JSON.stringify({ at: Date.now(), latest: String(d.latest || ''), min: String(d.min || ''), message: String(d.message || '').slice(0, 200) }));
      if (typeof cloudShowUpdate === 'function') cloudShowUpdate();
    } catch (e) { /* offline or server down: try again next load */ }
  }
  const CloudSync = {
    enable: cloudEnable,
    disableAndDelete: cloudDisableAndDelete,
    wipe: cloudWipe,
    initFromLoad: cloudInitFromLoad,
    pullNow: cloudPullNow,
    enabled: cloudEnabled,
    signedIn: cloudSignedIn,
    available: cloudAvailable,
    get playerId() { const a = cloudLoadAuth(); return a ? a.playerId : null; },
  };
  // Wire the savers' no-op hook to the live implementation now that it exists.
  cloudTouch = cloudTouchImpl;

  ////////////////////////////////////////////////////////////////////////////
  ////  LOT / HOLDINGS MODEL
  ////////////////////////////////////////////////////////////////////////////

  const normalize = (name) => String(name || '').trim().toLowerCase();

  // Every weapon (melee, primary, secondary) and armor piece in Torn is its
  // own unique item, not a stackable/fungible one like Points or Gasoline -
  // each individual copy rolls its own Damage/Accuracy/Quality/Bonus, so two
  // "Baseball Bat"s (or two SIG 552s, even with the exact same Bonus TYPE -
  // a real example: one 20% Specialist, another 24% Specialist) bought at
  // the same price are NOT interchangeable. Reduced to a single string key
  // so two stat readings compare equal only when every number AND the bonus
  // name all match exactly; `null` (no stats captured, or nothing found to
  // capture) is its own distinct key so stat-less lots still merge with
  // each other as before.
  const statsKeyOf = (s) => (s ? `${s.dmg ?? ''}|${s.acc ?? ''}|${s.armor ?? ''}|${s.quality ?? ''}|${s.bonusPct ?? ''}|${s.bonusName ?? ''}` : null);

  // Torn sends uid 0 for stackables: 0 means "no per-copy id", not a copy id.
  // Old lots may have stored it; it is ignored wherever read, never migrated.
  const realUid = (u) => (Number(u) > 0 ? Number(u) : null);

  // Merges into an existing open lot of the same item at the same price
  // (rounded to the nearest dollar, since Torn prices are whole dollars and
  // dom-text/api-log can derive a unit cost with tiny floating-point noise)
  // AND the same stats (see statsKeyOf above - two copies with different
  // Damage/Accuracy rolls are never merged, even at an identical price)
  // rather than creating a new near-identical row every time. Rapid
  // repeat-buying the same item at a stable price would otherwise pile up
  // into a wall of separate "x1" entries that are individually correct but
  // collectively unreadable. Different prices (or different stats) still get
  // their own lot, so per-price and per-weapon-instance tracking is
  // unaffected.
  // `uid` (optional) is Torn's per-copy instance id, available only from the API buy
  // path (the instant DOM "You bought" text has none). It is what lets a later sale
  // match the EXACT copy it came from (see consumeLotsForSale). Kept as a `uids`
  // ARRAY because a lot can hold several merged copies; only real uids are
  // tracked, so stackables (uid null or 0) just carry an empty list.
  function addLot(itemName, qty, unitCost, source, stats, uid, seller, atMs, logKey) {
    itemName = String(itemName || '').trim();
    qty = Number(qty);
    unitCost = Number(unitCost);
    uid = realUid(uid);
    if (!itemName || !(qty > 0) || !(unitCost >= 0)) return null;
    stats = stats && (stats.dmg != null || stats.acc != null || stats.armor != null || stats.quality != null || stats.bonusPct != null) ? stats : null;
    const statsKey = statsKeyOf(stats);
    const sellerKey = seller == null || seller === '' ? null : String(seller);

    const existing = lots.find(
      (l) =>
        l.qty > 0 &&
        !importHidesLot(l) &&
        normalize(l.itemName) === normalize(itemName) &&
        Math.round(l.unitCost) === Math.round(unitCost) &&
        (l.statsKey ?? null) === statsKey &&
        // Different sellers stay separate lots: who a purchase came from is part of
        // what makes two otherwise identical lots different.
        (l.seller ?? null) === sellerKey
    );
    if (existing) {
      existing.qty += qty;
      stampLog(existing, logKey);
      if (uid != null) {
        if (!Array.isArray(existing.uids)) existing.uids = [];
        // A uid is one physical copy: never store it in two lots (cloud sync from
        // two devices used to). If another lot already tracks it, this purchase
        // keeps its qty but gets no uid.
        if (!existing.uids.includes(uid) && !lots.some((l) => l !== existing && Array.isArray(l.uids) && l.uids.includes(uid))) existing.uids.push(uid);
      }
      saveLots(lots);
      return existing;
    }

    const lotEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      itemName,
      qty,
      unitCost,
      // The purchase's own time (the log entry's timestamp, or the on-page sighting),
      // NOT the moment this runs: a poll can see an entry up to 15 minutes late, and a
      // lot stamped "now" then sorts after a sale that really came later.
      ts: importCutoffMs && importEntryTsMs ? importEntryTsMs : (Number(atMs) || Date.now()),
      source: source || 'unknown', // 'dom-text' (instant page-text read) or 'api-log:<entryId>' (API poll)
      stats, // { dmg, acc } best-effort DOM read, or null if not captured/not applicable
      statsKey,
      // Per-copy instance ids in this lot (API path only). A uid another lot
      // already tracks is never stored again - see the merge branch above.
      uids: uid != null && !lots.some((l) => Array.isArray(l.uids) && l.uids.includes(uid)) ? [uid] : [],
      // Who you bought from, straight off the log entry's data.seller. null on
      // the instant DOM path, which never sees one.
      seller: sellerKey,
    };
    stampLog(lotEntry, logKey);
    lots.push(lotEntry);
    saveLots(lots);
    return lotEntry;
  }

  // Attach a per-copy uid to an ALREADY-stored lot. Used when the API poll recognizes
  // a purchase the instant DOM scan stored first (DOM text has no uid): the API knows
  // the uid, so it back-fills it onto the matching lot instead of storing a duplicate.
  // Matches by name + rounded price; if several lots qualify, the most recent gets it.
  // A mis-annotation is harmless - the only consumer (consumeLotsForSale) treats a uid
  // as a hint that resolves to a same-name-same-price lot either way. Never creates or
  // removes a lot, so it cannot affect the purchase-dedup guarantees.
  function annotateLotUid(itemName, unitCost, uid) {
    uid = realUid(uid);
    if (uid == null) return;
    // One physical copy, one lot: never add a uid that another lot already
    // tracks. Two devices annotating the same purchase used to put one uid in
    // two lots (debug export), which makes every later exact match ambiguous.
    const knownUids = (l) => (Array.isArray(l.uids) ? l.uids.filter((u) => realUid(u) != null) : []);
    if (lots.some((l) => l.qty > 0 && knownUids(l).includes(uid))) return;
    const key = normalize(itemName);
    const price = Math.round(Number(unitCost));
    let target = null;
    for (const l of lots) {
      if (l.qty <= 0 || normalize(l.itemName) !== key || Math.round(l.unitCost) !== price) continue;
      if (!Array.isArray(l.uids)) l.uids = [];
      if (knownUids(l).includes(uid) || knownUids(l).length >= l.qty) continue; // already known, or no free slot
      if (!target || l.ts > target.ts) target = l;
    }
    if (target) {
      target.uids.push(uid);
      saveLots(lots);
    }
  }

  function annotateLotSeller(itemName, unitCost, seller) {
    if (seller == null || seller === '') return null;
    const key = normalize(itemName);
    const price = Math.round(Number(unitCost));
    let target = null;
    for (const l of lots) {
      if (l.qty <= 0 || normalize(l.itemName) !== key || Math.round(l.unitCost) !== price) continue;
      if (l.seller != null && l.seller !== '') continue; // already attributed
      if (!target || l.ts > target.ts) target = l;
    }
    if (target) {
      target.seller = String(seller);
      saveLots(lots);
    }
    return target;
  }

  function removeLot(id) {
    lots = lots.filter((l) => l.id !== id);
    saveLots(lots);
  }

  // Undoes just the qty from one auto-logged purchase, not the whole lot -
  // since addLot() above merges same-item-same-price purchases together,
  // the lot a toast's Undo points at may already include earlier merged
  // purchases that shouldn't be wiped out along with the one just added.
  function undoLotQty(id, qty) {
    const lotEntry = lots.find((l) => l.id === id);
    if (!lotEntry) return;
    lotEntry.qty -= qty;
    if (lotEntry.qty <= 0) {
      lots = lots.filter((l) => l.id !== id);
    }
    saveLots(lots);
  }

  // Grouped by item name AND stats (see statsKeyOf) - two differently-rolled
  // copies of the same weapon never get blended into one average, even in
  // "lump" mode, since that would erase exactly the distinction this is for.
  // The ONE grouping key for "same item, same roll": a lump-mode row id is
  // LUMP_ID_PREFIX + this, and every lump-row action (clear, dispose, edit price/qty,
  // manual sell) resolves its lots with it - so the row and its actions can't disagree.
  function lumpKeyOf(l) {
    return normalize(l.itemName) + ' ' + (l.statsKey ?? '');
  }

  function getHoldings() {
    const byItem = new Map();
    for (const lotEntry of lots) {
      if (lotEntry.qty <= 0) continue;
      const key = lumpKeyOf(lotEntry);
      if (!byItem.has(key)) {
        byItem.set(key, { key, itemName: lotEntry.itemName, qty: 0, totalCost: 0, stats: lotEntry.stats ?? null });
      }
      const h = byItem.get(key);
      h.qty += lotEntry.qty;
      h.totalCost += lotEntry.qty * lotEntry.unitCost;
    }
    return [...byItem.values()]
      .map((h) => ({ ...h, avgCost: h.totalCost / h.qty }))
      .sort((a, b) => a.itemName.localeCompare(b.itemName));
  }

  // Individual purchases, oldest first (FIFO) - unlike getHoldings(), which
  // blends same-item lots into one average, this keeps each purchase (and
  // its own price) separate so Sell Check can be checked against exactly
  // what a specific batch cost, not a blended average across all of them.
  function getOpenLots() {
    return lots.filter((l) => l.qty > 0).sort((a, b) => a.ts - b.ts);
  }

  function findLotById(id) {
    return lots.find((l) => l.id === id) || null;
  }

  const LUMP_ID_PREFIX = 'lump:';

  // Holdings, the Sell Check dropdown, and price-field auto-detection all
  // need "the list of things you can currently pick" - what that list looks
  // like depends on settings.holdingsMode: either every open lot separately
  // (exact price per purchase, FIFO order) or one blended row per item
  // (summed qty, average cost), for traders who don't care about tracking
  // each individual purchase price. Both shapes expose the same
  // {id, itemName, qty, unitCost} contract so every caller below can stay
  // agnostic to which mode is active.
  function getDisplayEntries() {
    if (settings.holdingsMode === 'lump') {
      return getHoldings().map((h) => ({
        // Built from the stored per-lot key (not re-derived from h.stats) so a lot whose
        // statsKey predates a statsKeyOf change still resolves from its row's buttons.
        id: LUMP_ID_PREFIX + h.key,
        itemName: h.itemName,
        qty: h.qty,
        unitCost: h.avgCost,
        stats: h.stats,
        isLump: true,
      }));
    }
    return getOpenLots().map((l) => ({ ...l, isLump: false }));
  }

  function findEntryById(id) {
    if (String(id).startsWith(LUMP_ID_PREFIX)) {
      return getDisplayEntries().find((e) => e.id === id) || null;
    }
    return findLotById(id);
  }

  // Clears whatever a Holdings row's X button represents in the current mode: a
  // single purchase in "separate" mode, or every lot of that item+stats
  // combo at once in "lump" mode, since the row is presenting them as one
  // combined batch - a differently-rolled copy of the same weapon (a
  // different statsKey) is its own row and is left untouched. Reuses the
  // exact same "itemName + statsKey" key getHoldings()/getDisplayEntries()
  // group by, so this always matches whatever row was actually clicked.
  // Returns copies of the lots it removed, so the row's X can offer an Undo
  // (player request, UNCCH: the X is small and easy to hit by accident).
  function clearEntry(id) {
    let removed;
    if (String(id).startsWith(LUMP_ID_PREFIX)) {
      const key = id.slice(LUMP_ID_PREFIX.length);
      removed = lots.filter((l) => lumpKeyOf(l) === key);
      lots = lots.filter((l) => lumpKeyOf(l) !== key);
      saveLots(lots);
    } else {
      removed = lots.filter((l) => l.id === id);
      removeLot(id);
    }
    return removed.map((l) => JSON.parse(JSON.stringify(l)));
  }
  // Puts lots removed by clearEntry back exactly as they were (skips any id that
  // somehow already exists again, so a double Undo can't duplicate stock).
  function restoreLots(removed) {
    const have = new Set(lots.map((l) => l.id));
    for (const l of removed || []) if (!have.has(l.id)) lots.push(l);
    saveLots(lots);
  }

  // Move an item out of Holdings as a non-market exit (traded in for
  // points, or used). Resolves the clicked row exactly like clearEntry: one lot in
  // "separate" mode, every lot of that item+stats combo in "lump" mode. Snapshots the
  // removed lots so an undo re-adds them byte-for-byte. NEVER touches the frozen sales
  // totals (a points trade is not a market sale). kind is 'points' today.
  function recordDisposal(id, kind) {
    const key = String(id).startsWith(LUMP_ID_PREFIX) ? id.slice(LUMP_ID_PREFIX.length) : null;
    const taken = key != null
      ? lots.filter((l) => l.qty > 0 && lumpKeyOf(l) === key)
      : lots.filter((l) => l.id === id && l.qty > 0);
    if (!taken.length) return null;
    const snapshot = taken.map((l) => JSON.parse(JSON.stringify(l)));
    const qty = snapshot.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    // Cost basis exactly as getHoldings books it: qty*unitCost.
    const cost = snapshot.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.unitCost) || 0), 0);
    disposals.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: Date.now(),
      itemName: snapshot[0].itemName,
      statsKey: snapshot[0].statsKey ?? null,
      qty,
      cost,
      kind: kind || 'points',
      pointsValue: 0, // points received, if the user chooses to value it (click-to-edit)
      lots: snapshot,
    });
    const takenIds = new Set(taken.map((l) => l.id));
    const lotsBefore = lots;
    lots = lots.filter((l) => !takenIds.has(l.id));
    // Both or neither: a record without the Holdings change makes Undo ADD the items.
    if (!saveLots(lots)) { lots = lotsBefore; disposals.pop(); return null; }
    if (!saveDisposals()) { lots = lotsBefore; disposals.pop(); saveLots(lots); return null; }
    return disposals[disposals.length - 1];
  }

  // Undo a disposal: put the snapshotted lots back exactly as they were and drop the record.
  function removeDisposal(id) {
    const idx = disposals.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const d = disposals[idx];
    // Reverse a museum CONVERSION fully: first take back the points it created in the
    // Points tab (undoPointsPurchase mirrors the addPointsPurchase that processMuseum-
    // Exchange ran), then re-add the snapshotted item lots to Holdings. Manual
    // disposals have no pointsAdded, so this branch is a no-op for them.
    if (d.pointsAdded && Number(d.pointsAdded.qty) > 0) {
      undoPointsPurchase(Number(d.pointsAdded.qty), Number(d.pointsAdded.unitCost));
    }
    if (Array.isArray(d.lots)) {
      for (const snap of d.lots) lots.push(JSON.parse(JSON.stringify(snap)));
      saveLots(lots);
    }
    disposals.splice(idx, 1);
    saveDisposals();
  }

  // Optional: record how many points a disposal yielded. Never touches the frozen sales totals.
  function setDisposalPoints(id, pointsValue) {
    const d = disposals.find((x) => x.id === id);
    if (!d) return false;
    d.pointsValue = Math.max(0, Number(pointsValue) || 0);
    saveDisposals();
    return true;
  }

  // Museum exchange auto-detect (user-log type 7000). A completed Museum
  // exchange posts a log entry whose `data` names only the SET and the points earned,
  // NOT the component items:
  //   data: { set: "Plushie Set", quantity: 1, points_received: 10 }
  // (confirmed live via the captureLogShape diagnostic, v2.48.4-test). So FLIPR infers
  // which HELD items the set consumed from the set name - plushies by their "... Plushie"
  // name, flowers by a known list, a single-item artifact by the set name itself - and
  // moves one of each per set out of Holdings into the disposals ledger, pre-filling the
  // points received. One ledger record per exchange, fully undoable (snapshot lots),
  // and it never touches the frozen sales totals (see [[flipr-profits-frozen-totals]]).
  const MUSEUM_EXCHANGE_LOG_TYPE_ID = 7000;
  // Torn's collectible flowers (the museum flower set members). A flower not listed here
  // simply won't be auto-moved - harmless, and still recoverable with the manual ⇄.
  const MUSEUM_FLOWER_NAMES = new Set([
    'dahlia', 'crocus', 'orchid', 'heather', 'ceibo flower', 'peony', 'edelweiss',
    'cherry blossom', 'banana orchid', 'african violet', 'tribulus omanense',
  ].map(normalize));
  // Given a museum set name, return a predicate matching the held items it consumes,
  // or null when the set name is empty.
  function museumSetMatcher(setName) {
    const s = normalize(setName);
    if (!s) return null;
    if (/plushie/.test(s)) return (name) => /plushie$/.test(normalize(name));
    if (/flower/.test(s)) return (name) => MUSEUM_FLOWER_NAMES.has(normalize(name));
    // Single-item artifact exchange: the set name IS the item (with or without a
    // trailing " Set"). Match that exact held item only.
    const bare = s.replace(/\s+set$/, '').trim();
    return (name) => { const n = normalize(name); return n === s || n === bare; };
  }

  // Turn one confirmed Museum-exchange log entry into a single disposals record,
  // consuming one matching held item per set exchanged (FIFO within each item).
  // Returns the record, or null if nothing we hold matched (nothing to move out).
  function processMuseumExchange(entry) {
    const data = (entry && entry.data) || {};
    const setName = String(data.set || '').trim();
    const sets = Math.max(1, Math.floor(Number(data.quantity) || 1));
    const points = Math.max(0, Number(data.points_received) || 0);
    const matcher = museumSetMatcher(setName);
    if (!matcher) return null;

    // Group the matching, in-stock lots by item (name + stats), so one of EACH
    // matching item is taken per set (a set needs one of each member).
    const byItem = new Map();
    for (const l of lots) {
      if (!((Number(l.qty) || 0) > 0) || importHidesLot(l) || !matcher(l.itemName)) continue;
      const k = normalize(l.itemName); // a set needs `sets` of each ITEM, whatever its stats
      if (!byItem.has(k)) byItem.set(k, []);
      byItem.get(k).push(l);
    }
    if (!byItem.size) { Diag.bump('museumNoHeldMatch'); return null; }

    const snapshot = [];
    const removeIds = new Set();
    let totalQty = 0;
    let totalCost = 0;
    const taken = {};
    for (const group of byItem.values()) {
      group.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0)); // oldest first (FIFO)
      let need = sets;
      for (const lot of group) {
        if (need <= 0) break;
        const have = Number(lot.qty) || 0;
        const take = Math.min(have, need);
        if (take <= 0) continue;
        const unitCost = Number(lot.unitCost) || 0;
        const copy = JSON.parse(JSON.stringify(lot));
        copy.qty = take;
        // Fresh id so undo (removeDisposal re-pushes the snapshot) can't collide with a
        // lot we only partially consumed and left in Holdings.
        copy.id = `mx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        snapshot.push(copy);
        taken[lot.id] = take;
        totalQty += take;
        totalCost += take * unitCost;
        if (take >= have) removeIds.add(lot.id);
        else lot.qty = have - take;
        need -= take;
      }
    }
    if (!snapshot.length) return null;

    lots = lots.filter((l) => !removeIds.has(l.id));
    // A museum exchange is a CONVERSION, not a loss: the items you
    // consumed BECOME the points you received, so their cost basis moves ONTO those
    // points - added to the Points tab's pointsLots (addPointsPurchase, so it merges
    // with any same-price points lot exactly like a bought-points add). That keeps ALL
    // points P&L - including these exchanged points - on the Points tab and its existing
    // Sell Check, and leaves this Profits-tab disposal record with no cost (recCost 0)
    // so nothing points-related reads as profit/loss over here. pointsAdded remembers
    // the lot we created so removeDisposal (undo) can take it back out again. When the
    // exchange yielded 0 points it's a plain "used" item, so the cost stays on Profits.
    let pointsAdded = null;
    let recCost = totalCost;
    if (points > 0) {
      const ptUnitCost = totalCost / points;
      addPointsPurchase(points, ptUnitCost);
      pointsAdded = { qty: points, unitCost: ptUnitCost };
      recCost = 0;
    }
    const rec = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: (Number(entry && entry.timestamp) || Math.floor(Date.now() / 1000)) * 1000,
      itemName: setName || 'Museum exchange',
      statsKey: null,
      qty: totalQty,
      cost: recCost,
      kind: 'museum',
      pointsValue: points,
      sets, // pointsValue covers ALL `sets` exchanged; learnedSetPayout divides by this
      lots: snapshot,
      auto: true,
      pointsAdded,
    };
    if (entry && entry.id != null) rec.logId = String(entry.id);
    disposals.push(rec);
    saveDisposals();
    saveLots(lots);
    if (rec.logId) {
      journalEvent({ t: 'use', key: rec.logId, name: normalize(rec.itemName), disp: rec.id, lots: taken,
        pts: pointsAdded ? { [Math.round(pointsAdded.unitCost)]: -points } : {} });
    }
    Diag.bump('museumMoved');
    renderAll();
    const label = points > 0
      ? `Museum exchange: ${rec.itemName} → Traded for Points (+${points} pts)`
      : `Museum exchange: ${rec.itemName} → Traded for Points / Used`;
    showToast(label, () => removeDisposal(rec.id));
    return rec;
  }

  // Correcting a price by hand. Needed because a mis-read purchase used to leave you
  // only the X button - delete the row and lose the record entirely - and a wrong cost
  // basis silently poisons every profit figure that lot ever feeds into.
  //
  // In "separate" mode a row IS one purchase, so this edits that lot alone. In "lump"
  // mode the row is a blended average across several lots, and there is no honest way to
  // split one number back out across them, so it sets every lot in that group to the
  // price entered. The title text says so before you click.
  function setEntryUnitCost(id, unitCost) {
    if (!Number.isFinite(unitCost) || unitCost < 0) return false;
    if (String(id).startsWith(LUMP_ID_PREFIX)) {
      const key = id.slice(LUMP_ID_PREFIX.length);
      let touched = false;
      for (const l of lots) {
        if (lumpKeyOf(l) === key) { l.unitCost = unitCost; touched = true; }
      }
      if (touched) saveLots(lots);
      return touched;
    }
    const lot = findLotById(id);
    if (!lot) return false;
    lot.unitCost = unitCost;
    saveLots(lots);
    return true;
  }

  // Correcting a COUNT by hand - e.g. you sold some and the sale wasn't caught, so the
  // row still shows the old number. The per-unit price you paid is kept untouched, so
  // every total (position value, whole-lot profit, Sell Check) simply falls out of the
  // new count - editing 10 down to 5 halves the money the row represents. In "separate"
  // mode a row is one purchase, so this sets that lot's count directly (0 removes it).
  // In "lump" mode the row is several lots blended into one average, so a SMALLER number
  // is applied oldest-first (FIFO) - exactly as an untracked sale would consume them -
  // and a number the same or larger is refused (there is no honest single lot to add
  // phantom units to). Returns true if anything changed.
  function setEntryQty(id, newQty) {
    newQty = Math.floor(Number(newQty));
    if (!Number.isFinite(newQty) || newQty < 0) return false;
    if (String(id).startsWith(LUMP_ID_PREFIX)) {
      const key = id.slice(LUMP_ID_PREFIX.length);
      const group = lots
        .filter((l) => lumpKeyOf(l) === key && l.qty > 0)
        .sort((a, b) => a.ts - b.ts); // FIFO
      const total = group.reduce((s, l) => s + l.qty, 0);
      if (newQty >= total) return false; // a blended row can only be corrected DOWN
      let toRemove = total - newQty;
      for (const l of group) {
        if (toRemove <= 0) break;
        const take = Math.min(l.qty, toRemove);
        l.qty -= take;
        toRemove -= take;
      }
      lots = lots.filter((l) => l.qty > 0);
      saveLots(lots);
      return true;
    }
    const lot = findLotById(id);
    if (!lot) return false;
    if (newQty <= 0) { removeLot(id); return true; }
    lot.qty = newQty;
    saveLots(lots);
    return true;
  }

  // Take one recorded sale back OUT of the frozen totals and its day bucket - the exact
  // inverse of recordSale's accumulation. Shared by reverseSale (one row) and
  // cleanupOldTrades (bulk) so the two reversals can't drift apart. Does NOT touch
  // salesData.recent or any lots - the callers own that.
  function unbookSale(r) {
    const qty = Number(r.qty) || 0;
    const proceeds = Number(r.proceeds) || 0;
    const fee = Number(r.fee) || 0;
    const profit = Number(r.profit) || 0;
    const mQty = Number(r.matchedQty) || 0;
    const mCost = Number(r.matchedCost) || 0;
    const uQty = Math.max(0, qty - mQty);
    const unit = qty > 0 ? proceeds / qty : 0;
    const t = salesData.totals;
    t.realizedProfit -= profit;
    t.matchedProceeds -= unit * mQty;
    t.matchedCost -= mCost;
    t.matchedQty -= mQty;
    t.untrackedProceeds -= unit * uQty;
    t.untrackedQty -= uQty;
    t.feePaid -= fee;
    t.salesCount = Math.max(0, (Number(t.salesCount) || 0) - 1);
    const key = dayKeyOf(r.ts);
    const day = salesData.daily && salesData.daily[key];
    if (day) {
      day.profit -= profit;
      day.proceeds -= proceeds;
      day.cost -= mCost;
      day.fee -= fee;
      day.count = Math.max(0, (day.count || 0) - 1);
      if (day.count <= 0) delete salesData.daily[key];
    }
    bookItemSale(itemLedger(), r, -1);
  }

  // Delete a sale from Recent Sales and put everything back as if it
  // never happened: totals + daily bucket reversed (same arithmetic as the
  // cleanupOldTrades sell-reversal), the record removed, and the matched units
  // returned to Holdings (or the points tracker) at the cost they were booked at.
  // Undo restores the exact pre-delete snapshot.
  function reverseSale(rec) {
    // Match by object identity: older records may predate the `id` field.
    const idx = salesData.recent.indexOf(rec);
    if (idx < 0) return;
    const snap = {
      lots: JSON.parse(JSON.stringify(lots)),
      pointsLots: JSON.parse(JSON.stringify(pointsLots)),
      sales: JSON.parse(JSON.stringify(salesData)),
      bench: JSON.stringify(sellBench),
    };
    const r = salesData.recent[idx];
    const qty = Number(r.qty) || 0;
    const mQty = Number(r.matchedQty) || 0;
    const mCost = Number(r.matchedCost) || 0;
    unbookSale(r);
    salesData.recent.splice(idx, 1);
    const benchKey = normalize(r.itemName);
    const row = r.market !== 'points' && r.market !== 'shop' && sellBench.items[benchKey];
    if (row) {
      row.qty -= qty;
      row.proceeds -= Number(r.proceeds) || 0;
      if (!(row.qty > 0)) delete sellBench.items[benchKey];
      saveSellBench();
    }
    let restored = '';
    if (mQty > 0) {
      if (r.market === 'points') {
        addPointsPurchase(mQty, mCost / mQty);
        restored = ` · ${mQty} back in Points`;
      } else {
        addLot(r.itemName, mQty, mCost / mQty, 'restored', r.stats);
        restored = ` · ${mQty} back in Holdings`;
      }
    }
    saveLots(lots);
    saveSales(salesData);
    renderAll();
    showToast(`Deleted sale: ${r.itemName} ×${qty}${restored}`, () => {
      lots = snap.lots;
      pointsLots = snap.pointsLots;
      salesData = snap.sales;
      sellBench = JSON.parse(snap.bench);
      saveSellBench();
      saveLots(lots);
      savePointsStats(pointsLots);
      saveSales(salesData);
      renderAll();
    });
  }

  // Shared plumbing for every click-to-edit cell (cost basis, price, count, manual
  // sell, disposal points): swaps `target` for a text box; Enter or clicking away
  // commits, Escape cancels, and it settles exactly once. onCommit gets the raw text;
  // `after` redraws (renderAll unless the caller needs something narrower).
  function startInlineEdit(target, opts, onCommit, after) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'flipr-price-edit';
    if (opts.width) input.style.width = opts.width;
    if (opts.value != null) input.value = opts.value;
    if (opts.placeholder) input.placeholder = opts.placeholder;
    input.title = opts.title;
    target.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      if (commit) onCommit(input.value);
      (after || renderAll)();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    return input;
  }

  // Click a "no basis" sale row to record what the item actually cost you - loot, old
  // stock, pre-install, gifts: anything FLIPR never logged a buy for. DISPLAY-ONLY: it
  // shows a real profit on the row (proceeds - cost) but is deliberately kept OUT of the
  // frozen lifetime Realized total, so the headline number stays forward-only. Blank
  // clears it back to "no basis"; 0 means it was genuinely free. rec is the live record
  // from salesData.recent (renderProfits spreads the array but keeps object refs), so
  // mutating it here and calling saveSales persists the change.
  function startManualCostEdit(metaSpan, rec) {
    startInlineEdit(metaSpan, {
      value: Number.isFinite(Number(rec.manualCost)) ? String(Math.round(Number(rec.manualCost))) : '',
      placeholder: 'cost basis',
      title: 'Enter to save, Escape to cancel, blank to clear',
    }, (val) => {
      const raw = String(val).trim();
      if (raw === '') delete rec.manualCost;
      else if (Number.isFinite(parseMoneyInput(raw))) rec.manualCost = Math.max(0, parseMoneyInput(raw)); // a typo is not "free"
      saveSales(salesData);
    });
  }

  // Swaps a Holdings row's price text for an input. Commit-on-blur is deliberate: the
  // common case is typing a number and clicking back onto the page, and losing that
  // silently would be worse than the rare accidental save, which Escape and a re-edit
  // both undo.
  function startPriceEdit(metaSpan, entry) {
    startInlineEdit(metaSpan, {
      value: String(Math.round(entry.unitCost)),
      title: 'Enter to save, Escape to cancel',
    }, (val) => {
      // Tolerate whatever gets pasted in: "$4,517,899" and "4517899" both work.
      const v = parseMoneyInput(val);
      if (Number.isFinite(v) && v >= 0) setEntryUnitCost(entry.id, v);
    });
  }

  // Same inline edit as startPriceEdit, but for the COUNT - swap the "\u00D7N"
  // for a small number box so an untracked sale can be corrected by hand (bought 10,
  // quietly sold 5, type 5). The per-unit price is left alone, so the row's money just
  // follows the new count. A blended ("lump") row can only be corrected DOWNward and
  // setEntryQty refuses anything else; that refusal is surfaced as a toast so the edit
  // doesn't look like it silently did nothing.
  function startQtyEdit(qtySpan, entry) {
    startInlineEdit(qtySpan, {
      width: '3.5em',
      value: String(entry.qty),
      title: 'Enter to save, Escape to cancel',
    }, (val) => {
      if (!/^\s*[\d,]+\s*$/.test(val)) return; // an empty box is not "0 units, delete the row"
      const v = Math.floor(Number(String(val).replace(/[^0-9]/g, '')));
      if (Number.isFinite(v) && v >= 0 && v !== entry.qty) {
        if (!setEntryQty(entry.id, v) && entry.isLump) {
          showToast(`Enter a number below ${entry.qty} - a blended row can only be corrected down.`);
        }
      }
    });
  }

  // Manual sale entry - the safety net for the times auto-detect misses a
  // trade (the tester: "a way to insert that sell manually ... I put the sell price and
  // voila the profit"). Replaces the price cell with a sell-price box; Enter books a sale
  // at fee 0 - a hand-entered / P2P sale carries NO Item Market tax - for the whole row's
  // qty via recordSale, which consumes THIS row's lot(s) first (the `prefer` predicate)
  // and records the profit exactly the way an auto-detected sale would. Fully
  // reversible: a deep snapshot of lots + sales is restored by the toast's Undo, so a
  // mistyped price costs nothing. Price entered is PER UNIT (matches how the buy price
  // reads), so proceeds = price x qty.
  function startSellEntry(metaSpan, entry) {
    startInlineEdit(metaSpan, {
      placeholder: 'sell $',
      title: entry.qty > 1
        ? `Sell price PER UNIT (\u00D7${entry.qty}) - Enter to record the sale, Escape to cancel`
        : 'Sell price - Enter to record the sale, Escape to cancel',
    }, (val) => {
      if (String(val).trim() === '') return;
      // Tolerate "$1,250,000" and "1250000" alike, same as the price editor.
      const unit = parseMoneyInput(val);
      if (!(Number.isFinite(unit) && unit >= 0)) return;
      const qty = entry.qty;
      const proceeds = unit * qty;
      // Deep snapshot BEFORE the sale so Undo restores both sides byte-for-byte
      // (recordSale mutates lots via consumeLotsForSale AND grows salesData).
      const lotsBackup = JSON.parse(JSON.stringify(lots));
      const salesBackup = JSON.parse(JSON.stringify(salesData));
      const benchBackup = JSON.stringify(sellBench);
      const rowKey = entry.isLump ? String(entry.id).slice(LUMP_ID_PREFIX.length) : null;
      const prefer = rowKey != null ? (l) => lumpKeyOf(l) === rowKey : (l) => l.id === entry.id;
      const rec = recordSale(entry.itemName, qty, proceeds, 0, 'manual', Math.floor(Date.now() / 1000), null, prefer);
      if (rec) {
        const p = rec.profit;
        const verb = p >= 0 ? 'profit' : 'loss';
        showToast(`${entry.itemName}: sold for ${money(proceeds)} \u00B7 ${money(Math.abs(p))} ${verb}.`, () => {
          lots = lotsBackup; saveLots(lots);
          salesData = salesBackup; saveSales(salesData);
          sellBench = JSON.parse(benchBackup); saveSellBench();
          renderAll();
        });
      }
    });
  }

  // Loose match used for scanning page text: exact normalized match first,
  // then substring match if exactly one distinct item name appears in the
  // text. Page text only ever names the item, never which specific
  // purchase, so in "separate" mode this returns the oldest open lot (FIFO).
  function matchEntryInText(text) {
    const entries = getDisplayEntries();
    if (!entries.length) return null;
    const hay = normalize(text);
    const names = [...new Set(entries.map((e) => normalize(e.itemName)))];
    const exactNames = names.filter((n) => hay === n);
    const matchNames = exactNames.length === 1 ? exactNames : names.filter((n) => hay.includes(n));
    if (matchNames.length !== 1) return null;
    return entries.find((e) => normalize(e.itemName) === matchNames[0]) || null;
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  POINTS TRACKER
  ////////////////////////////////////////////////////////////////////////////
  // Points bought at the Points Market get spent (training, refills, item
  // shop) rather than held-then-resold like a normal flip item, so nobody
  // would ever manually clear a "Points" row out of Holdings the way they
  // would once a Bottle of Beer sells. Tracked as its own lifetime lot list
  // instead - purchases at the same price merge together (same as addLot()
  // does for regular items), different prices stay as separate entries, so
  // an averaged figure never hides what was actually paid across different
  // buys - with no Sell Check/breakeven math, since that model doesn't
  // apply here. See logPurchaseIfNew's "points" branch for where a detected
  // purchase gets routed here instead of into lots.

  function addPointsPurchase(qty, unitCost, logKey) {
    qty = Number(qty);
    unitCost = Number(unitCost);
    if (!(qty > 0) || !(unitCost >= 0)) return;
    const existing = pointsLots.find((p) => !importHidesLot(p) && Math.round(p.unitCost) === Math.round(unitCost));
    const row = existing || { qty: 0, unitCost, ts: importCutoffMs && importEntryTsMs ? importEntryTsMs : Date.now() };
    row.qty += qty;
    if (!existing) pointsLots.push(row);
    stampLog(row, logKey);
    savePointsStats(pointsLots);
  }

  // Reverses exactly the purchase just added, for the toast's Undo button -
  // finds the same price-matched entry and removes it entirely if this
  // undo would take it to zero or below.
  function undoPointsPurchase(qty, unitCost) {
    qty = Number(qty);
    unitCost = Number(unitCost);
    const existing = pointsLots.find((p) => Math.round(p.unitCost) === Math.round(unitCost));
    if (!existing) return;
    existing.qty -= qty;
    if (existing.qty <= 0) pointsLots = pointsLots.filter((p) => p !== existing);
    savePointsStats(pointsLots);
  }

  // Clears a single price entry (the row's X button), not the whole tracker.
  function clearPointsLot(unitCost) {
    pointsLots = pointsLots.filter((p) => Math.round(p.unitCost) !== Math.round(unitCost));
    savePointsStats(pointsLots);
  }

  // Consume points you bought, oldest first, when a Points Market SALE is detected -
  // the points equivalent of consumeLotsForSale. Returns the cost basis of the part
  // we could match, so recordSale can work out real profit. Selling points therefore
  // removes them from the Points tab, exactly as selling an item clears it from
  // Holdings. Points bought before FLIPR was tracking (or on another account) match
  // nothing and come back as untracked proceeds, same rule as items.
  function consumePointsForSale(qty) {
    const oldestFirst = pointsLots.filter((p) => !importHidesLot(p)).sort((a, b) => a.ts - b.ts);
    let remaining = Number(qty) || 0;
    let matchedQty = 0;
    let matchedCost = 0;
    for (const p of oldestFirst) {
      if (remaining <= 0) break;
      const take = Math.min(p.qty, remaining);
      matchedQty += take;
      matchedCost += take * p.unitCost;
      p.qty -= take;
      remaining -= take;
    }
    if (matchedQty > 0) {
      pointsLots = pointsLots.filter((p) => p.qty > 0);
      savePointsStats(pointsLots);
    }
    return { matchedQty, matchedCost };
  }

  function resetPointsStats() {
    cloudForceReplace([POINTS_STATS_KEY]);
    pointsLots = [];
    savePointsStats(pointsLots); // stored empty, not deleted: that is how a clear syncs
  }

  // One-time cleanup for anyone who already had "Points" purchases logged
  // into Holdings before this lifetime tracker existed - folds any legacy
  // "Points" lots into pointsLots and removes them from Holdings, so they
  // don't linger there forever now that new points purchases skip lots
  // entirely (see logPurchaseIfNew's "points" branch).
  function migrateLegacyPointsLots() {
    const legacy = lots.filter((l) => normalize(l.itemName) === 'points');
    if (!legacy.length) return;
    for (const l of legacy) addPointsPurchase(l.qty, l.unitCost);
    lots = lots.filter((l) => normalize(l.itemName) !== 'points');
    saveLots(lots);
  }

  // One-time migration for museum exchanges recorded BEFORE a museum
  // exchange was treated as a conversion into Points-tab holdings. Those older records
  // kept the item cost on the Profits-tab disposal and never added the received points
  // to the Points tab, so the points the tester already exchanged didn't show up under
  // Points Held. Fold each such record in the same way processMuseumExchange now does:
  // push the points onto pointsLots carrying the item cost as basis, stamp pointsAdded
  // (so undo can reverse it), and zero the disposal's cost (it moved to the points).
  // Idempotent: a record that already has pointsAdded, or yielded 0 points, is skipped.
  function migrateMuseumDisposalsToPoints() {
    let changed = false;
    for (const d of disposals) {
      if (!d || d.kind !== 'museum' || d.pointsAdded) continue;
      const pts = Number(d.pointsValue) || 0;
      if (!(pts > 0)) continue;
      const cost = Number(d.cost) || 0;
      const ptUnitCost = cost / pts;
      addPointsPurchase(pts, ptUnitCost);
      d.pointsAdded = { qty: pts, unitCost: ptUnitCost };
      d.cost = 0;
      changed = true;
    }
    if (changed) saveDisposals();
  }

  // Two devices can each log the same purchase (same item, price, roll and
  // seller) while apart, and cloud sync then brings both copies back, so
  // Holdings lists the same row twice and counts its cost twice. addLot would
  // have merged them had they ever been in one storage at the same moment;
  // this merges them now under exactly its key. Safe by definition: every field
  // that makes two lots different is part of the key, so a merge only ever joins
  // lots that are interchangeable. Idempotent.
  // Returns the list with same item/price/stats/seller lots folded into the first.
  function foldLots(list) {
    const byKey = new Map();
    const keep = [];
    for (const l of list) {
      if (!(Number(l.qty) > 0)) { keep.push(l); continue; }
      const key = normalize(l.itemName) + '|' + Math.round(l.unitCost) + '|' + (l.statsKey ?? '') + '|' + (l.seller ?? '');
      const first = byKey.get(key);
      if (!first) { byKey.set(key, l); keep.push(l); continue; }
      first.qty = Number(first.qty) + Number(l.qty);
      if (Array.isArray(l.uids)) {
        if (!Array.isArray(first.uids)) first.uids = [];
        for (const u of l.uids) if (!first.uids.includes(u)) first.uids.push(u);
      }
      first.ts = Math.min(Number(first.ts) || 0, Number(l.ts) || 0);
      for (const key of l.logs || []) stampLog(first, key);
    }
    return keep;
  }
  function mergeIdenticalLots() {
    const keep = foldLots(lots);
    if (keep.length !== lots.length) { lots = keep; saveLots(lots); }
  }
  function migratePollutedLotNames() {
    let changed = false;
    for (const l of lots) {
      const clean = cleanParsedItemName(l.itemName);
      if (clean && clean !== l.itemName) { l.itemName = clean; changed = true; }
    }
    if (changed) saveLots(lots);
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  SALES TRACKER (realized profit)
  ////////////////////////////////////////////////////////////////////////////
  // Sales arrive ONLY via the API log poll (you are rarely at the keyboard when a
  // bazaar listing sells), so there is no DOM primary-writer/ticket dance like the
  // buy path has - the durable log-entry-id ledger in processLogEntries is the sole
  // idempotency guard, exactly as it is for the API fallback on buys.
  //
  // The money semantics were read off real log entries (see sale-log-probe / ROADMAP):
  //   Item market sell: cost_total is NET of tax, cost_each is GROSS, and `fee` is
  //     given explicitly. THE TRAP: cost_total != cost_each*qty. Use cost_total.
  //   Bazaar sell:      no `fee`, cost_total == cost_each*qty (untaxed).
  // Proceeds = the NET money that actually reached the wallet = cost_total.

  // Consume open lots of `itemName`, decrementing their qty (this is what makes
  // Holdings self-cleaning once something sells) and returning the cost basis of the
  // portion we could match. Two-stage matching:
  //   1. EXACT by `saleUid`: when the sale and a held lot share a per-copy instance
  //      id, the precise copy that sold is known, so its real cost is used. This is
  //      what keeps profit correct for non-stackable items (weapons/armor) bought at
  //      different prices and sold out of order - plain FIFO would book the wrong
  //      copy's cost and leave the wrong basis behind on the unsold one.
  //   2. FIFO by NAME for whatever is left (stackables, or any copy with no uid on
  //      one side): oldest-first, the neutral default, which is also correct
  //      accounting for fungible goods.
  // A sale of crime/OC loot, or of anything bought before FLIPR was installed, matches
  // nothing and comes back all-untracked - honest, not a bug. The consumed lot's stats
  // ride along only for display.
  //
  // `prefer` (optional) is a lot predicate: matching lots are consumed FIRST (still
  // oldest-first among themselves), then plain FIFO for any remainder. Only the manual
  // "sell this row" entry passes it, so the row you clicked is the one that sells -
  // before 2.48.19-test a manual sell on a newer / differently-rolled row booked the
  // OLDEST same-name lot's cost instead. Auto-detected sales pass nothing (unchanged).
  function consumeLotsForSale(itemName, qty, saleUid, prefer) {
    const key = normalize(itemName);
    saleUid = realUid(saleUid);
    let remaining = qty;
    let matchedQty = 0;
    let matchedCost = 0;
    let matchedStats = null;

    // Stage 1: exact per-copy match. A uid'd item is non-stackable, so this claims
    // exactly one unit from the lot that holds it.
    if (saleUid != null && remaining > 0) {
      const exact = lots.find(
        (l) => l.qty > 0 && !importHidesLot(l) && normalize(l.itemName) === key && Array.isArray(l.uids) && l.uids.includes(saleUid)
      );
      if (exact) {
        matchedQty += 1;
        matchedCost += exact.unitCost;
        if (exact.stats) matchedStats = exact.stats;
        exact.uids = exact.uids.filter((u) => u !== saleUid);
        exact.qty -= 1;
        remaining -= 1;
      }
    }

    // Stage 2: FIFO by name for the remainder.
    if (remaining > 0) {
      const candidates = lots
        .filter((l) => l.qty > 0 && !importHidesLot(l) && normalize(l.itemName) === key)
        .sort((a, b) => (prefer ? (prefer(a) ? 0 : 1) - (prefer(b) ? 0 : 1) : 0) || a.ts - b.ts);
      for (const lot of candidates) {
        if (remaining <= 0) break;
        const take = Math.min(lot.qty, remaining);
        matchedQty += take;
        matchedCost += take * lot.unitCost;
        if (matchedStats === null && lot.stats) matchedStats = lot.stats;
        lot.qty -= take;
        // Drop the consumed copies' uids from the front so the lot's uid list never
        // outgrows its remaining qty (keeps annotateLotUid's free-slot check honest).
        if (Array.isArray(lot.uids) && lot.uids.length) lot.uids = lot.uids.slice(take);
        remaining -= take;
      }
    }

    if (matchedQty > 0) {
      lots = lots.filter((l) => l.qty > 0);
      saveLots(lots);
    }
    return { matchedQty, matchedCost, matchedStats };
  }

  // Freeze one detected sale into the ledger: match basis now, split proceeds into
  // the matched (profit-bearing) and untracked (no-basis) portions, accumulate the
  // uncapped totals, and prepend a capped detail row. Idempotency is upstream (the
  // caller only reaches here for a log-entry id not already processed).
  // `proceeds` is the NET total received; `fee` is the tax paid (0 for bazaar);
  // `tsSeconds` is the log entry's own timestamp so backfilled rows sort correctly.
  // `market` is 'item' | 'bazaar' | 'points'. Points never match a lot in v1 (the
  // Points tab tracks lifetime purchases, not consumable holdings), so they land
  // wholly in the untracked bucket - fine, this account sold points once in 5 months.
  function recordSale(itemName, qty, proceeds, fee, market, tsSeconds, saleUid, prefer, logId) {
    itemName = String(itemName || '').trim();
    qty = Number(qty);
    proceeds = Number(proceeds);
    fee = Number(fee) || 0;
    if (!itemName || !(qty > 0) || !(proceeds >= 0)) { Diag.bump('saleRejected:badArgs'); return null; }

    const before = JSON.stringify(market === 'points' ? pointsLots : lots);
    const { matchedQty, matchedCost, matchedStats } =
      market === 'points'
        ? Object.assign({ matchedStats: null }, consumePointsForSale(qty))
        : consumeLotsForSale(itemName, qty, saleUid, prefer);
    const unitProceeds = proceeds / qty;
    const matchedProceeds = unitProceeds * matchedQty;
    const untrackedQty = qty - matchedQty;
    const untrackedProceeds = unitProceeds * untrackedQty;
    const profit = matchedProceeds - matchedCost;
    const ts = (Number(tsSeconds) || Math.floor(Date.now() / 1000)) * 1000;

    const t = salesData.totals;
    t.realizedProfit += profit;
    t.matchedProceeds += matchedProceeds;
    t.matchedCost += matchedCost;
    t.matchedQty += matchedQty;
    t.untrackedProceeds += untrackedProceeds;
    t.untrackedQty += untrackedQty;
    t.feePaid += fee;
    t.salesCount += 1;
    t.firstTs = t.firstTs === null ? ts : Math.min(t.firstTs, ts);
    t.lastTs = t.lastTs === null ? ts : Math.max(t.lastTs, ts);

    // Permanent per-day ledger - same frozen-accumulator pattern as the
    // totals above: a day bucket only ever grows here (and reverses in cleanup), never
    // recomputed from `recent`, so daily P/L outlives the 200-row recent cap. `proceeds`
    // is the full net sale; `profit`/`cost` are the flip-matched portion (manual cost
    // bases are folded in at render time the same way the headline folds them).
    if (!salesData.daily) salesData.daily = {};
    const dk = dayKeyOf(ts);
    let day = salesData.daily[dk];
    if (!day) { day = emptyDayBucket(); salesData.daily[dk] = day; }
    day.profit += profit;
    day.proceeds += proceeds;
    day.cost += matchedCost;
    day.fee += fee;
    day.count += 1;

    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      itemName,
      qty,
      market,
      proceeds,
      fee,
      matchedQty,
      matchedCost,
      profit,
      ts,
      stats: matchedStats,
    };
    // The Torn log entry this sale came from, so processSaleEntry can refuse a repeat
    // even if the processed-id ledger was lost. Rows written before this field, and
    // manual sales, simply have no logId. Trade sales use 'trade:<id>' (for sync).
    if (logId != null) record.logId = String(logId);
    // Feed the break-even guard. Done for EVERY sale, including ones with no cost
    // basis: "what does this sell for" is a separate question from "what did it
    // cost me", and crime-loot sales are perfectly good evidence of the former.
    // 'shop' sales are at Big Al's fixed NPC price, not a market exit, so they are
    // excluded here (like points) - they would drag your realized-sell benchmark
    // below what the item actually fetches on the market.
    if (market !== 'points' && market !== 'shop') noteSaleForBench(itemName, qty, proceeds, ts);

    // Seed (if needed) BEFORE pushing, so a first-time seed can't count this sale twice.
    bookItemSale(itemLedger(), record, 1);
    salesData.recent.push(record);
    // Keep only the most recent RECENT_SALES_MAX detail rows. The running totals and
    // the day/item ledgers carry everything older, but a hand-entered cost basis lives
    // ONLY on its row - so fold that in first, or the displayed profit would silently
    // drop when the row ages out.
    if (salesData.recent.length > RECENT_SALES_MAX) {
      salesData.recent.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0)); // imports append old rows
      const dropCount = salesData.recent.length - RECENT_SALES_MAX;
      foldDroppedSales(salesData.recent.slice(0, dropCount));
      salesData.recent = salesData.recent.slice(-RECENT_SALES_MAX);
    }
    const saved = saveSales(salesData);
    // Nothing stored means nothing booked: a retry would see the sale as new, so put
    // back what matching consumed and reload the ledgers.
    if (!saved) {
      // shortcut: if storage is so full that this restore fails too, the consumption
      // stays stored; a full fix needs one atomic write of lots + sales.
      if (matchedQty > 0 && market === 'points') { pointsLots = JSON.parse(before); savePointsStats(pointsLots); }
      else if (matchedQty > 0) { lots = JSON.parse(before); saveLots(lots); }
      salesData = loadSales();
      sellBench = loadSellBench();
      return null;
    }
    saveSellBench();
    if (record.logId != null) {
      const points = market === 'points';
      const taken = lotsTaken(JSON.parse(before), points ? pointsLots : lots, points ? (p) => Math.round(p.unitCost) : (l) => l.id);
      journalEvent({ t: 'sale', key: record.logId, row: record.id, [points ? 'pts' : 'lots']: taken });
    }
    // A recorded sale is the signal that proves the whole sell path reached storage
    // for this device - split by market so 'all trades, no market sells' is legible.
    Diag.bump('salesRecorded');
    Diag.bump('sale:' + (market || '?'));
    return record;
  }

  function clearSalesHistory() {
    cloudForceReplace([SALES_KEY, SELL_BENCH_KEY]);
    salesData = { totals: emptySalesTotals(), recent: [], daily: {}, items: {} };
    saveSales(salesData); // stored empty, not deleted: that is how a clear syncs
    sellBench = { seeded: false, items: {} };
    saveSellBench();
  }

  // Player request (-KD, 2026-11-28): clear the running "Realized profit" + Recent
  // Sales before each restock, but KEEP Profit by day and Profit by item. Those two
  // are their own permanent ledgers (salesData.daily / salesData.items), so zeroing
  // the totals and the recent list leaves them exactly as they were.
  function clearRecentSales() {
    cloudForceReplace([SALES_KEY]);
    const daily = salesData.daily || {};
    const items = itemLedger();
    // A hand-typed cost basis lives only on its `recent` row and is folded into the
    // day/item views at render time. Those rows are about to go, so bake each one
    // into its day and item bucket first, or that profit would vanish from both.
    for (const r of (salesData.recent || [])) foldManualBasisInto(r, daily, items);
    salesData = {
      totals: emptySalesTotals(),
      recent: [],
      daily,
      items,
    };
    saveSales(salesData);
  }

  // Any clear/reset drops salesCount to 0, which would make an existing user look
  // "new" to the first-run backfill and re-import history FLIPR already tracked.
  function retireBackfill(why) {
    const st = loadBackfillState();
    if (!st.done) saveBackfillState({ done: true, at: Date.now(), skipped: why, attempts: Number(st.attempts) || 0 });
  }

  // ---------------------------------------------------------------------------
  // One-time maintenance: undo trades that were auto-logged just from VIEWING an
  // old completed-trade page before the recency gate landed (the "opening an old
  // trade re-logs it" bug). Trade buys carry source 'trade:<id>' and trade sells
  // carry market 'trade', so both are identifiable. Exposed on the page as
  // window.fliprCleanupOldTrades so it can be run by hand from the console. It is
  // a DRY RUN by default (lists what it would remove, changes nothing); apply makes
  // a full backup of lots+sales first so it is fully reversible.
  //   fliprCleanupOldTrades()                 - preview only
  //   fliprCleanupOldTrades({ apply: true })  - remove them (backs up first)
  //   fliprCleanupOldTrades({ restore: true })- put the backup back
  const TRADE_CLEANUP_BACKUP_KEY = 'flipr_trade_cleanup_backup_v1';
  function cleanupOldTrades(opts) {
    opts = opts || {};
    const C = 'color:#4cc3ff;font-weight:bold';

    if (opts.restore) {
      let snap = null;
      try { snap = JSON.parse(Store.get(TRADE_CLEANUP_BACKUP_KEY, '') || 'null'); } catch (e) { /* ignore */ }
      if (!snap || !Array.isArray(snap.lots) || !snap.sales) { console.log('%c[FLIPR cleanup] no backup to restore', 'color:#e66'); return; }
      lots = snap.lots;
      salesData = snap.sales;
      if (!salesData.daily) salesData.daily = {}; // older backups predate the daily ledger
      saveLots(lots);
      saveSales(salesData);
      renderAll();
      console.log('%c[FLIPR cleanup] restored lots + sales from the backup taken ' + new Date(snap.at || Date.now()).toLocaleString(), 'color:#4c9;font-weight:bold');
      return;
    }

    const buyLots = lots.filter((l) => typeof l.source === 'string' && l.source.indexOf('trade:') === 0);
    const sellRows = (salesData.recent || []).filter((r) => r.market === 'trade');
    let dProfit = 0, matchedSells = 0;
    for (const r of sellRows) { dProfit += Number(r.profit) || 0; if ((Number(r.matchedQty) || 0) > 0) matchedSells += 1; }

    console.log('%c[FLIPR cleanup] trades auto-logged from viewing — ' + (opts.apply ? 'APPLYING' : 'dry run'), C);
    if (buyLots.length) console.table(buyLots.map((l) => ({ item: l.itemName, qty: l.qty, unitCost: Math.round(l.unitCost), from: l.seller || '', when: new Date(l.ts).toLocaleString() })));
    if (sellRows.length) console.table(sellRows.map((r) => ({ item: r.itemName, qty: r.qty, proceeds: r.proceeds, profit: Math.round(r.profit), matchedQty: r.matchedQty, when: new Date(r.ts).toLocaleString() })));
    console.log('Summary:', { buyLotsToRemove: buyLots.length, sellRowsToRemove: sellRows.length, realizedProfitChange: -Math.round(dProfit), sellsThatConsumedRealLots: matchedSells });
    if (matchedSells > 0) console.log('%cNote: ' + matchedSells + ' trade sell(s) had matched a real holding as cost basis; their totals are reversed, but the consumed holding is not re-added (rare, and only for items you actually held).', 'color:#e6a800');

    if (buyLots.length === 0 && sellRows.length === 0) { console.log('%cNothing to clean — no view-logged trades found.', 'color:#4c9'); return; }
    if (!opts.apply) { console.log('%cNothing changed. Run  fliprCleanupOldTrades({ apply: true })  to remove these (a backup is saved first; fliprCleanupOldTrades({ restore: true }) undoes it).', 'color:#4c9'); return; }

    try {
      Store.set(TRADE_CLEANUP_BACKUP_KEY, JSON.stringify({ lots, sales: salesData, at: Date.now() }));
    } catch (e) {
      console.log('%c[FLIPR cleanup] backup failed — aborting, nothing removed', 'color:#e66', e);
      return;
    }

    const removeIds = new Set(buyLots.map((l) => l.id));
    lots = lots.filter((l) => !removeIds.has(l.id));
    saveLots(lots);

    // Totals + the per-day ledger, so a cleaned-up trade sell leaves no phantom profit.
    for (const r of sellRows) unbookSale(r);
    const sellIds = new Set(sellRows.map((r) => r.id));
    salesData.recent = (salesData.recent || []).filter((r) => !sellIds.has(r.id));
    saveSales(salesData);

    renderAll();
    console.log('%c[FLIPR cleanup] done — removed ' + buyLots.length + ' buy lot(s) and ' + sellRows.length + ' sell(s). Backup saved; fliprCleanupOldTrades({ restore: true }) to undo.', 'color:#4c9;font-weight:bold');
  }
  try {
    const cleanupHost = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
    cleanupHost.fliprCleanupOldTrades = cleanupOldTrades;
  } catch (e) { /* page exposure is best-effort */ }

  ////////////////////////////////////////////////////////////////////////////
  ////  INVENTORY CHECK (holdings vs the real Torn inventory)
  ////////////////////////////////////////////////////////////////////////////
  // Read-only preview of holdings that nothing in your Torn inventory backs.
  // A lot is only consumed by a sale FLIPR actually saw; a sale on another
  // device, an unparsed trade or an old window leaves the lot behind forever,
  // and its old cost then skews every profit check.
  //
  // Nothing is removed automatically. An item can be missing from inventory for
  // good reasons - listed on the market or in a bazaar, sitting in an accepted
  // trade, or in a display case - so this is a preview and the user decides.
  //
  // The API reads one category per call (cat=..., each cached 15 min) and every
  // row is { id, amount, equipped, name, faction_owned, uid }. A category that
  // fails is skipped and named: lots of a type whose category was not read are
  // never judged, so "could not read" can never masquerade as "sold".
  // Consumables only - the same 8 categories the private build watches. Weapons
  // and armour are not read here: the Items-page check covers whatever item.php
  // shows. No armour category is requested by name either way ('Armor' and
  // 'Armour' both return error 21, confirmed from live runs 2026-12-12).
  const INVENTORY_CHECK_CATS = ['Drug', 'Medical', 'Booster', 'Candy', 'Alcohol', 'Energy Drink', 'Supply Pack', 'Temporary'];
  const INVENTORY_CHECK_GAP_MS = 1000; // one call a second, well under Torn's 100/min
  const INVENTORY_CHECK_MIN_AGE_MS = 60 * 60 * 1000; // a newer lot may be mid-sale or mid-trade
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let inventoryCheckResult = null; // { plan, readCats, failedCats } - drives the remove button

  // Every inventory category FLIPR can name, read page by page. Returns
  // { rows, readCats, failedCats }: a category counts as read only when every
  // page of it arrived, so a half-read category is never treated as empty.
  async function fetchInventoryForCheck(onProgress) {
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('Save your Torn API key first.');
    const rows = [];
    const readCats = [];
    const failedCats = [];
    for (const cat of INVENTORY_CHECK_CATS) {
      let offset = 0;
      let complete = false;
      let catRows = [];
      let lastErr = null;
      // One retry: a network blip (or a rate limit) on a single page used to drop
      // the whole category, and a dropped category means its items are never
      // judged. Rows are buffered per attempt, so a retry cannot double-count a
      // page that was already read.
      for (let attempt = 0; attempt < 2 && !complete; attempt++) {
        offset = 0;
        catRows = [];
        try {
          for (let pages = 0; pages < 100; pages++) {
            const data = await tornApiFetch(`https://api.torn.com/v2/user/inventory?cat=${encodeURIComponent(cat)}&offset=${offset}&limit=250&key=${apiKey}`);
            const inv = data && data.inventory;
            // A payload without an items array is not an empty category - treating
            // it as zero would make every held copy look gone, so fail loudly.
            if (!inv || !Array.isArray(inv.items)) throw new Error('unexpected response (no items array)');
            for (const it of inv.items) {
              if (!it || !it.name || it.faction_owned) continue;
              catRows.push({ name: it.name, uid: it.uid, amount: Number(it.amount) || 1 });
            }
            offset += inv.items.length;
            const total = data._metadata && Number(data._metadata.total);
            if (!inv.items.length || (Number.isFinite(total) && offset >= total)) { complete = true; break; }
            await sleepMs(INVENTORY_CHECK_GAP_MS);
          }
          lastErr = null;
        } catch (e) {
          // A key without the inventory selection fails every category the same
          // way - stop at the first one instead of calling all of them.
          if (e && e.tornCode === 16) throw e;
          lastErr = e;
          await sleepMs(INVENTORY_CHECK_GAP_MS);
        }
      }
      if (complete) {
        for (const r of catRows) rows.push(r);
        readCats.push(cat);
        if (onProgress) onProgress(`Read ${cat} (${offset} item${offset === 1 ? '' : 's'})`);
      } else {
        failedCats.push({ cat, msg: String((lastErr && lastErr.message) || lastErr || 'incomplete read') });
        if (onProgress) onProgress(`Could not read ${cat} - ${failedCats[failedCats.length - 1].msg}`);
      }
      await sleepMs(INVENTORY_CHECK_GAP_MS);
    }
    return { rows, readCats, failedCats };
  }

  // Pure. Given the inventory rows and the catalog types whose category was read
  // completely, list the held units nothing backs:
  //   [{ lotId, itemName, qty, uids, cost }]
  // A uid in the inventory keeps exactly that copy. Copies with no uid are only
  // kept while inventory count is left over after the uid-backed ones, oldest
  // lot first (the same FIFO the sale matcher uses). Lots of an unread type, or
  // younger than minAgeMs, are never judged.
  function planInventoryCleanup(lotList, rows, readTypes, minAgeMs) {
    // "Armour" and "Armor" are the same item type; Torn uses both spellings.
    const canonType = (t) => String(t || '').toLowerCase().replace(/^armour$/, 'armor');
    const typeOf = new Map();
    for (const [id, n] of Object.entries(itemCatalog.names || {})) {
      const m = (itemCatalog.meta || {})[id] || {};
      typeOf.set(normalize(n), canonType(m.type));
    }
    const presentUids = new Set();
    const invByName = new Map();
    for (const r of rows || []) {
      const n = normalize(r && r.name);
      if (!n) continue;
      const amt = Math.max(1, Number(r.amount) || 1);
      if (r.uid != null) presentUids.add(Number(r.uid));
      invByName.set(n, (invByName.get(n) || 0) + amt);
    }
    // Coverage: a category's NAME is only a guess at what it holds. A category
    // that returned an item proves that item's type was covered even when no
    // category is named after it (armour may come back from "Defensive"), and
    // an unproven type is never judged - "not read" must not look like "sold".
    const covered = new Set();
    for (const t of readTypes || []) covered.add(canonType(t));
    for (const r of rows || []) {
      const t = typeOf.get(normalize(r && r.name));
      if (t) covered.add(t);
    }
    const cutoff = Date.now() - (Number(minAgeMs) || 0);
    const groups = new Map();
    for (const l of lotList || []) {
      if (!(Number(l.qty) > 0)) continue;
      const key = normalize(l.itemName);
      const type = typeOf.get(key);
      if (!type || !covered.has(type)) continue;
      if (Number(l.ts) > cutoff) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(l);
    }
    const out = [];
    for (const [name, group] of groups) {
      group.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0)); // oldest flagged first
      let invLeft = Math.max(0, invByName.get(name) || 0);
      const plan = new Map();
      const add = (l, qty, uids) => {
        if (!(qty > 0)) return;
        const p = plan.get(l.id) || { lotId: l.id, itemName: l.itemName, qty: 0, uids: [], cost: 0 };
        p.qty += qty;
        for (const u of uids || []) p.uids.push(u);
        p.cost += qty * Math.max(0, Number(l.unitCost) || 0);
        plan.set(l.id, p);
      };
      // 1. Exact copies: a uid the inventory has is kept, a missing one is not.
      for (const l of group) {
        const uids = Array.isArray(l.uids) ? l.uids.filter((u) => u) : [];
        const missing = uids.filter((u) => !presentUids.has(Number(u)));
        invLeft = Math.max(0, invLeft - (uids.length - missing.length));
        if (missing.length) add(l, Math.min(missing.length, Number(l.qty) || 0), missing);
      }
      // 2. Copies with no uid: only the surplus above what inventory still backs.
      const unknown = [];
      for (const l of group) {
        const known = Array.isArray(l.uids) ? l.uids.filter((u) => u).length : 0;
        const n = Math.max(0, (Number(l.qty) || 0) - known);
        if (n > 0) unknown.push({ l, n });
      }
      let stale = unknown.reduce((s, x) => s + x.n, 0) - invLeft;
      for (const { l, n } of unknown) {
        if (stale <= 0) break;
        const take = Math.min(n, stale);
        add(l, take, []);
        stale -= take;
      }
      for (const p of plan.values()) out.push(p);
    }
    return out;
  }

  // Remove exactly the units the preview listed, with an Undo that puts the whole
  // holdings array back (a partial take edits a lot in place, so a per-lot undo
  // would have nothing to re-add).
  function applyInventoryCleanup() {
    const r = inventoryCheckResult;
    const plan = ((r && r.plan) || []).filter((p) => !r.picked || r.picked.has(p.lotId));
    if (!plan.length) return 0;
    const before = JSON.parse(JSON.stringify(lots));
    let units = 0;
    for (const p of plan) {
      const lot = lots.find((l) => l.id === p.lotId);
      if (!lot) continue;
      if (p.uids.length) {
        const drop = new Set(p.uids.map(Number));
        lot.uids = (lot.uids || []).filter((u) => !drop.has(Number(u)));
      }
      lot.qty = Math.max(0, (Number(lot.qty) || 0) - p.qty);
      units += p.qty;
    }
    lots = lots.filter((l) => Number(l.qty) > 0);
    saveLots(lots);
    renderAll();
    showToast(`Removed ${units} stale unit${units === 1 ? '' : 's'} from Holdings`, () => {
      lots = before;
      saveLots(lots);
      renderAll();
    });
    return units;
  }

  // The same idea as the API check, but from the Items page itself: every real
  // inventory tile is an `li[data-item]` with `data-rowkey` and `data-qty` (the
  // stack count; 1 per unique weapon/armour), and action rows (Unequip/Trash)
  // share the selector but carry neither. Names come from the item catalog, so a
  // tile reads exactly like a lot; the name element is only a fallback. Returns
  // null when not on the Items page.
  function collectPageItemsForCheck() {
    if (!/\/item\.php/i.test(location.pathname)) return null;
    const out = [];
    for (const tile of document.querySelectorAll('li[data-item][data-rowkey]')) {
      const id = tile.getAttribute('data-item');
      const qty = tile.hasAttribute('data-qty') ? Number(tile.getAttribute('data-qty')) : 1;
      let name = (itemCatalog.names && itemCatalog.names[id]) || '';
      if (!name) {
        const el = tile.querySelector('.name-wrap') || tile.querySelector('.name') || tile.querySelector('.title');
        name = el ? String(el.textContent || '').trim() : '';
      }
      if (!name || !(qty > 0)) continue;
      out.push({ name, qty });
    }
    return out;
  }

  // Pure. Compares Holdings with what the Items page currently shows, name by
  // name. Only names ON the page are judged: the page can be mid-render or omit
  // listed/traded/display-case items, so absence proves nothing. For a judged
  // name, the surplus over the page count is flagged FIFO, exactly like the API
  // check. Lots younger than minAgeMs are left out (they may be mid-sale).
  function planPageInventoryCleanup(lotList, pageItems, minAgeMs) {
    const pageByName = new Map();
    for (const it of pageItems || []) {
      const n = normalize(it && it.name);
      if (!n) continue;
      pageByName.set(n, (pageByName.get(n) || 0) + Math.max(1, Number(it.qty) || 1));
    }
    const cutoff = Date.now() - (Number(minAgeMs) || 0);
    const byName = new Map();
    for (const l of lotList || []) {
      if (!(Number(l.qty) > 0) || Number(l.ts) > cutoff) continue;
      const n = normalize(l.itemName);
      if (!pageByName.has(n)) continue;
      if (!byName.has(n)) byName.set(n, []);
      byName.get(n).push(l);
    }
    const out = [];
    for (const [n, held] of byName) {
      let surplus = held.reduce((s, x) => s + Number(x.qty), 0) - pageByName.get(n);
      for (const x of held.slice().sort((a, b) => a.ts - b.ts)) {
        if (surplus <= 0) break;
        const take = Math.min(Number(x.qty), surplus);
        out.push({ lotId: x.id, itemName: x.itemName, qty: take, uids: [], cost: take * Math.max(0, Number(x.unitCost) || 0) });
        surplus -= take;
      }
    }
    return out;
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  BREAK-EVEN GUARD
  ////////////////////////////////////////////////////////////////////////////

  sellBench = loadSellBench();

  function loadSellBench() {
    return normalizeSellBench(readJSON(SELL_BENCH_KEY, null));
  }
  function normalizeSellBench(parsed) {
    if (parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object') {
      return { seeded: !!parsed.seeded, items: parsed.items };
    }
    return { seeded: false, items: {} };
  }

  function saveSellBench(touch = true) {
    writeJSON(SELL_BENCH_KEY, sellBench, touch);
  }

  // Fold one sale into the per-item benchmark. Uses NET proceeds, because what
  // matters when judging a buy price is what actually reached you, not the gross
  // the listing showed - an Item Market sale hands over 5% less than its sticker.
  function noteSaleForBench(itemName, qty, proceeds, ts) {
    const key = normalize(itemName);
    if (!key || !(qty > 0) || !(proceeds > 0)) return;
    const row = sellBench.items[key] || { name: itemName, qty: 0, proceeds: 0, lastTs: 0 };
    row.name = itemName;
    row.qty += qty;
    row.proceeds += proceeds;
    row.lastTs = Math.max(row.lastTs || 0, ts || 0);
    sellBench.items[key] = row;
  }

  // One-shot backfill from whatever detail rows survive in salesData.recent.
  // Without this the guard is inert until you happen to sell something again,
  // which is the worst possible moment to start learning your own exit price.
  // Only the capped `recent` list carries per-item detail, so this recovers what
  // it can and no more; from here the live path keeps it complete.
  function seedSellBench() {
    if (sellBench.seeded) return;
    for (const rec of salesData.recent || []) {
      // Points have no item identity to benchmark, and a zero-proceeds row is noise.
      if (rec.market === 'points' || rec.market === 'shop') continue;
      noteSaleForBench(rec.itemName, rec.qty, rec.proceeds, rec.ts);
    }
    sellBench.seeded = true;
    saveSellBench(false); // a startup rebuild, not a user change - must not mark this device newest in the cloud
  }

  // Your realized average NET sell price for an item, or null when you have never
  // sold one. `thin` marks a sample too small to lean on.
  function sellBenchmark(itemName) {
    const row = sellBench.items[normalize(itemName)];
    if (!row || !(row.qty > 0) || !(row.proceeds > 0)) return null;
    return {
      unit: row.proceeds / row.qty,
      qty: row.qty,
      thin: row.qty < SELL_BENCH_MIN_QTY,
      lastTs: row.lastTs || 0,
    };
  }

  // Judge a buy price against that benchmark. Returns null when there is no
  // benchmark - an unknown must never read as an endorsement.
  function judgeBuyPrice(itemName, unitCost) {
    const bench = sellBenchmark(itemName);
    if (!bench || !(unitCost > 0)) return null;
    const marginPerUnit = bench.unit - unitCost;
    return {
      bench,
      marginPerUnit,
      pctOver: ((unitCost - bench.unit) / bench.unit) * 100,
      underwater: marginPerUnit < 0,
    };
  }

  // Confirmed sell log-entry types (numeric details.id, read off the live log):
  // 1113 Item market sell, 1104 its legacy variant, 1226 Bazaar sell, 1221 its
  // legacy variant, 5011 Points market sell, 4210 Item shop sell (city shops),
  // 4211 Item abroad sell (type id confirmed from /torn/logtypes 2026-12-11).
  // 4210/4211 are the sell counterparts of the shop BUY types (4200 city / 4201
  // abroad): a FLAT single-item entry { item, quantity, value_each, total_value,
  // area }, handled by the 'shop' branch in processSaleEntry. NPC shops take no
  // tax, so proceeds == total_value and there is no fee. Field names differ from a
  // shop BUY (value_each/total_value here, vs cost_each/cost_total for a buy).
  // 4211's data shape has NOT been sampled yet, so the shop branch also accepts
  // the buy-style names and an items[] array - never guess in a way that drops a
  // real sale, and an unparsed 4211 gives its log id back (see processLogEntries).
  const SALE_TYPE_SHOP_ABROAD = 4211;
  const SALE_LOG_TYPE_IDS = new Set([1113, 1104, 1226, 1221, 5011, 4210, SALE_TYPE_SHOP_ABROAD]);
  const SALE_TYPE_MARKET = { 1113: 'item', 1104: 'item', 1226: 'bazaar', 1221: 'bazaar', 5011: 'points', 4210: 'shop', [SALE_TYPE_SHOP_ABROAD]: 'shop' };

  // Turn one confirmed sale log entry into a ledger record, then refresh the panel
  // and toast it. Returns the record (truthy) so the caller can count it, or null if
  // the payload did not parse. Idempotency is the caller's job (log-id ledger).
  function processSaleEntry(entry, typeId) {
    const market = SALE_TYPE_MARKET[typeId] || 'item';
    const d = entry.data || {};
    const ts = entry.timestamp;
    // Second line of defence behind the processed-id ledger: if this exact log entry's
    // sale is already in the recent list, do not record it again. Catches a lost or
    // evicted ledger (and keeps the async "claim saved, record didn't" gap harmless).
    // Rows written before logId existed have none, so they are unaffected.
    if (entry && entry.id != null) {
      const logId = String(entry.id);
      if ((salesData.recent || []).some((r) => r && String(r.logId) === logId)) {
        log('sale entry already in recent, skipping', logId);
        return null;
      }
    }

    let rec = null;
    if (market === 'points') {
      // Points market sell is flat (quantity/cost_each/cost_total, no items[]), same
      // shape as a points BUY. No confirmed points sales tax, so proceeds == gross.
      const qty = Number(d.quantity) || 0;
      const proceeds = Number(d.cost_total ?? (d.cost_each != null && qty ? d.cost_each * qty : NaN));
      if (!(qty > 0) || !Number.isFinite(proceeds)) return null;
      rec = recordSale('Points', qty, proceeds, 0, 'points', ts, null, null, entry.id);
    } else if (market === 'shop') {
      // City shop sell (type 4210): FLAT shape { item, quantity, value_each,
      // total_value, area }, the sell counterpart of a shop BUY. NPC shops take
      // no tax, so proceeds == total_value and the fee is 0. Note the field names
      // differ from a shop BUY (value_each/total_value here, vs cost_each/
      // cost_total for a buy). There is no uid, so the cost basis matches by name
      // (FIFO over this item's lots), exactly like a stackable market sell.
      // Abroad (4211) shares this branch, but its data shape has never been
      // sampled: accept the buy-style names and an items[] array as well, rather
      // than dropping a real sale on a guess about one field name.
      const items = Array.isArray(d.items) ? d.items : [];
      const itemId = d.item != null ? d.item : (items[0] ? items[0].id : null);
      const qty = Number(d.quantity) || items.reduce((s, it) => s + (Number(it.qty) || 0), 0);
      const each = d.value_each != null ? d.value_each : d.cost_each;
      const total = d.total_value != null ? d.total_value : d.cost_total;
      const proceeds = Number(total ?? (each != null && qty ? each * qty : NaN));
      if (!(qty > 0) || !Number.isFinite(proceeds) || itemId == null) return null;
      rec = recordSale(resolveItemName(itemId), qty, proceeds, 0, 'shop', ts, null, null, entry.id);
    } else {
      // Item market / bazaar: items[] holds {id, qty} but the MONEY is at entry level
      // (cost_total is NET, `fee` is the tax) - NOT inside items[]. Every sampled sell
      // was single-item; if one ever carries multiple distinct ids we cannot split the
      // entry-level proceeds per item, so fold to the first item's name with the summed
      // qty (best effort, logged) rather than invent a per-item price.
      const items = Array.isArray(d.items) ? d.items : [];
      if (!items.length) return null;
      const totalQty = items.reduce((s, it) => s + (Number(it.qty) || 0), 0);
      if (!(totalQty > 0)) return null;
      const proceeds = Number(d.cost_total ?? (d.cost_each != null ? d.cost_each * totalQty : NaN));
      if (!Number.isFinite(proceeds)) return null;
      const fee = market === 'item' ? Number(d.fee) || 0 : 0;
      if (items.length > 1) {
        // Counted in the durable diagnostics too: this fold leaves the other items'
        // lots behind (their qty is booked against items[0]), so an export can prove
        // whether Torn ever really emits a multi-item sell entry.
        Diag.bump('saleMultiItem');
        log('sale entry has multiple item ids, folding to first', entry.id, items);
      }
      // items[0].uid enables exact per-copy basis matching (null for stackables).
      rec = recordSale(resolveItemName(items[0].id), totalQty, proceeds, fee, market, ts, items[0].uid, undefined, entry.id);
    }

    if (rec) {
      log('auto-logged sale via api-log', entry.id, rec);
      renderAll();
      showToast(saleToastText(rec)); // informational, no Undo (a sale already consumed its lots)
    }
    return rec;
  }

  function saleToastText(rec) {
    const q = rec.qty.toLocaleString('en-US');
    const sign = rec.profit >= 0 ? '+' : '';
    if (rec.matchedQty >= rec.qty && rec.matchedQty > 0) {
      return `FLIPR sold: ${q}\u00D7 ${rec.itemName} \u00B7 ${sign}${money(rec.profit)} profit`;
    }
    if (rec.matchedQty > 0) {
      return `FLIPR sold: ${q}\u00D7 ${rec.itemName} \u00B7 ${sign}${money(rec.profit)} on ${rec.matchedQty}, rest no basis`;
    }
    return `FLIPR sold: ${q}\u00D7 ${rec.itemName} \u00B7 ${money(rec.proceeds)} (no cost basis)`;
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  PROFIT MATH
  ////////////////////////////////////////////////////////////////////////////

  function breakeven(unitCost, fee) {
    return unitCost / (1 - fee);
  }

  function netProceedsPerUnit(price, fee) {
    return price * (1 - fee);
  }

  function profitTotal(price, unitCost, fee, qty) {
    return (netProceedsPerUnit(price, fee) - unitCost) * qty;
  }

  const money = (n) => '$' + Math.round(n).toLocaleString('en-US');
  const pct = (n) => (n >= 0 ? '+' : '') + n.toFixed(1) + '%';
  // " (+12.3%)" of `cost`, or '' when cost is 0 (a free / zero-basis lot would
  // otherwise print "Infinity%" or "NaN%").
  const pctOfCost = (profit, cost) => (cost > 0 ? ` (${pct((profit / cost) * 100)})` : '');

  ////////////////////////////////////////////////////////////////////////////
  ////  UI - STYLES
  ////////////////////////////////////////////////////////////////////////////

  const style = document.createElement('style');
  style.textContent = `
    /* Default look (2.54+): dark #1c1c1c,
       teal #7cc accent, grey buttons, 6px radius, system font). Structure and
       class names match the classic look - only the palette differs. */
    /* 300 -> 380. A Holdings row now carries name, quantity, unit price and
       a whole-lot profit figure; at 300px that could not fit without ellipsis eating
       something that mattered. */
    /* ----------------------------------------------------------------------
       DESIGN TOKENS (A1 - foundation). One palette, tuned in one place.
       Every value here equals the prior hardcoded colour, so this pass is
       VISUALLY IDENTICAL - a safe base. The accent-unify, contrast and motion
       polish come next as deliberate token-value tweaks. Namespaced --flipr-*
       on :root so only our own rules consume them; nothing of Torn's is touched.
       The docked bottom-bar button keeps its own Torn-bar blue on purpose
       (--flipr-dock*, see #flipr-dock-btn). A single :root here also feeds the
       other three IIFEs' rules once we migrate them, since :root inherits. */
    :root {
      --flipr-bg: #1c1c1c;            /* panel / toast / popover background */
      --flipr-surface: #262626;       /* header, tab rest */
      --flipr-surface-2: #333;        /* tab hover */
      --flipr-sunken: #111;           /* inputs, result box, textarea */
      --flipr-border: #3a3a3a;        /* panel + control borders */
      --flipr-divider: #2a2a2a;       /* section / row dividers */
      --flipr-input-border: #555;     /* text input outline */
      --flipr-text: #eee;             /* primary text */
      --flipr-label: #bbb;            /* field labels */
      --flipr-dim: #999;              /* meta / secondary */
      --flipr-faint: #8a8a8a;         /* hints (A4: lifted from #777 -> ~4.9:1 on bg) */
      --flipr-accent: #7cc;           /* teal - headers, tabs, section titles */
      --flipr-status: #8cc;           /* status line */
      --flipr-grip: var(--flipr-accent); /* resize grip stripes -> teal (A2 unify) */
      --flipr-profit: #6c6;           /* green - gains, accents */
      --flipr-profit-hover: #cfc;     /* meta hover */
      --flipr-loss: #e5534b;          /* red - losses, warnings */
      --flipr-x: #a55;                /* remove (x) button */
      --flipr-btn: #3a3a3a;           /* grey button */
      --flipr-btn-hover: #4a4a4a;
      --flipr-danger: #5a2d2d;        /* danger button */
      --flipr-danger-hover: #6e3838;
      --flipr-dock: #2f6fbf;          /* Torn bottom-bar tile (intentional blue) */
      --flipr-dock-hover: #3a80d6;
      --flipr-dock-border: #1d477e;
      --flipr-shadow: 0 6px 20px rgba(0,0,0,0.5);
      --flipr-r-sm: 3px;              /* inputs, small buttons */
      --flipr-r-md: 4px;              /* result box, dock tile */
      --flipr-r-lg: 6px;              /* panel, toast, popover */
    }
    #flipr-panel { position: fixed; top: 0; right: 10px; width: 380px;
      background: var(--flipr-bg); color: var(--flipr-text); border: 1px solid var(--flipr-border);
      border-radius: var(--flipr-r-lg); font: 12px/1.4 -apple-system, Segoe UI, Roboto, sans-serif; z-index: 999999;
      box-shadow: var(--flipr-shadow); }
    #flipr-panel.flipr-collapsed .flipr-body { display: none; }
    /* Collapsed = a small round draggable button instead of the full-width bar.
       width/height are !important so they beat the inline width the resize grip
       leaves on the panel (otherwise a resized-then-collapsed panel keeps that
       wide inline width and border-radius:50% renders it as a flat ellipse). */
    #flipr-panel.flipr-collapsed { width: 44px !important; height: 44px !important; border-radius: 50%; overflow: hidden; }
    /* Manual resize grip (bottom-right corner). Pointer-driven, not CSS resize,
       so it behaves the same on the PDA as on desktop (see makePanelResizable).
       The width is set on the panel and the scroll height on .flipr-body; both
       persist in settings.panelSize. Hidden while collapsed - a puck has nothing
       to resize. The stripes are just a diagonal grip hint. */
    #flipr-resize { position: absolute; right: 3px; bottom: 3px; width: 15px; height: 15px;
      cursor: nwse-resize; z-index: 3; opacity: 0.45; touch-action: none;
      background: linear-gradient(135deg, transparent 0 45%, var(--flipr-grip) 45% 55%, transparent 55% 68%, var(--flipr-grip) 68% 78%, transparent 78%); }
    #flipr-resize:hover { opacity: 0.85; }
    #flipr-panel.flipr-collapsed #flipr-resize { display: none; }
    #flipr-header { display: flex; justify-content: space-between; align-items: center;
      padding: 7px 9px; background: var(--flipr-surface); border-bottom: 1px solid var(--flipr-border); border-radius: var(--flipr-r-lg) var(--flipr-r-lg) 0 0; cursor: grab;
      user-select: none; touch-action: none; }
    /* touch-action: none lets a touch drag on the handle move the panel instead of
       the webview claiming the gesture for scrolling. */
    #flipr-header:active { cursor: grabbing; }
    #flipr-panel.flipr-collapsed #flipr-header { width: 100%; height: 100%; border-radius: 50%;
      justify-content: center; padding: 0; border-bottom: 0; }
    #flipr-header b { color: var(--flipr-accent); font-size: 13px; }
    .flipr-header-mini { display: none; color: var(--flipr-accent); font-weight: bold; font-size: 16px; }
    #flipr-panel.flipr-collapsed .flipr-header-full { display: none; }
    #flipr-panel.flipr-collapsed .flipr-header-mini { display: inline; }
    /* Docked launcher (settings.launcherMode === 'docked', see DOCKED LAUNCHER).
       In this mode "closed" means the whole panel is hidden and reopened from a
       button in Torn's bottom bar, instead of shrinking to a floating round
       puck. Two classes beat the single-class .flipr-collapsed rule above, so
       display:none wins over the 44px circle. The expanded panel is unchanged. */
    #flipr-panel.flipr-docked.flipr-collapsed { display: none; }
    /* The button dropped into Torn's bottom bar. It borrows the Notes/People
       button's own class list (see ensureDockButton) so it lands in the bar's
       slot and takes taps the same way they do; these rules restyle it into a
       filled blue "F" tile - FLIPR's own Flip-tab blue and white - so it reads
       as a real bar icon alongside the others rather than bare text. Its box is
       sized in JS to sit level with the neighbouring icons. An #id selector beats
       Torn's single-class rules, so our colours win even over the borrowed class. */
    #flipr-dock-btn { display: inline-flex; align-items: center; justify-content: center;
      box-sizing: border-box; width: 24px; height: 24px; padding: 0; border-radius: var(--flipr-r-md);
      background: var(--flipr-dock); color: #fff; border: 1px solid var(--flipr-dock-border); box-shadow: none;
      font-weight: bold; font-size: 14px; line-height: 1; text-indent: 0;
      cursor: pointer; user-select: none; touch-action: none; vertical-align: middle; }
    /* touch-action: none so a touch-drag to reorder moves the button instead of
       the webview grabbing the gesture to scroll. A plain tap still opens it. */
    #flipr-dock-btn:hover { background: var(--flipr-dock-hover); color: #fff; }
    #flipr-dock-btn.flipr-dock-dragging { opacity: 0.55; cursor: grabbing; }
    #flipr-status-line { margin-bottom: 10px; color: var(--flipr-status); font-size: 10px; }
    #flipr-status-line:empty { display: none; }
    #flipr-status-line.flipr-status-warn { color: var(--flipr-loss); }
    .flipr-body { padding: 9px; max-height: min(520px, calc(100vh - 110px)); overflow-y: auto;
      box-sizing: border-box; }
    .flipr-section { margin-bottom: 12px; border-top: 1px solid var(--flipr-divider); padding-top: 10px; }
    .flipr-section:first-child { border-top: none; padding-top: 0; }
    #flipr-panel .flipr-section h4 { margin: 2px 0 6px; color: var(--flipr-accent); font-size: 9px; font-weight: bold;
      text-transform: uppercase; letter-spacing: 0.03em; }
    .flipr-row { display: flex; gap: 6px; margin-bottom: 6px; align-items: center; }
    .flipr-row label { flex: 1; color: var(--flipr-label); }
    .flipr-row input, .flipr-row select { flex: 1; min-width: 0; height: 24px; box-sizing: border-box;
      background: var(--flipr-sunken); color: var(--flipr-text); border: 1px solid var(--flipr-input-border); border-radius: var(--flipr-r-sm); padding: 1px 7px;
      font: inherit; }
    .flipr-row input.flipr-input-price { flex: 0 0 110px; text-align: center; }
    .flipr-sale-del { flex: 0 0 auto; margin-left: 6px; color: #777; cursor: pointer; font-size: 11px; padding: 0 2px; }
    .flipr-sale-del:hover { color: #e66; }
    .flipr-row input.flipr-input-qty { flex: 0 0 90px; text-align: center; }
    .flipr-checkbox-row { display: flex; align-items: center; gap: 6px; color: var(--flipr-label); cursor: pointer; }
    .flipr-checkbox-row input { margin: 0; }
    .flipr-btn { background: var(--flipr-btn); color: var(--flipr-text); border: 0; border-radius: var(--flipr-r-sm);
      height: 24px; padding: 0 10px; cursor: pointer; font: inherit; font-size: 11px; }
    .flipr-btn:hover { background: var(--flipr-btn-hover); }
    .flipr-sortlink { background: none; border: 0; padding: 0 6px 0 0; color: var(--flipr-link, #7cc);
      cursor: pointer; font: inherit; font-size: 11px; }
    .flipr-moves { margin-left: auto; display: inline-flex; gap: 2px; }
    .flipr-move { background: none; border: 0; padding: 0 4px; color: inherit; opacity: 0.6; cursor: pointer;
      font: inherit; font-size: 11px; line-height: 1; text-shadow: none; }
    .flipr-move:hover { opacity: 1; }
    .flipr-foldable > h4 { cursor: pointer; user-select: none; }
    .flipr-chev { display: inline-block; width: 1em; opacity: 0.7; }
    .flipr-section.flipr-sec-closed > :not(h4) { display: none !important; }
    #flipr-panel .flipr-section.flipr-sec-closed { padding-bottom: 0; }
    #flipr-panel .flipr-section.flipr-sec-closed > h4 { margin-bottom: 0; }
    .flipr-sortlink.flipr-on { font-weight: bold; text-decoration: underline; }
    .flipr-btn.flipr-btn-danger { background: var(--flipr-danger); }
    .flipr-btn.flipr-btn-danger:hover { background: var(--flipr-danger-hover); }
    .flipr-btn.flipr-btn-block { display: block; width: 100%; height: auto; padding: 7px; margin-top: 4px; }
    #flipr-holdings { max-height: 180px; overflow-y: auto; overflow-x: hidden; } /* rows use margin 0 -5px; without this they force a sideways scrollbar */
    .flipr-holding { display: flex; justify-content: space-between; align-items: center;
      padding: 4px 0; border-bottom: 1px solid var(--flipr-divider); gap: 4px; }
    .flipr-holding:last-child { border-bottom: none; }
    /* min-width stops the name being crushed to nothing. It is the only flex:1 item, so
       it absorbed every squeeze: once a row carried price + a cost figure + the
       break-even flag + the X, "Drug Pack" rendered as "Drug ..." in a 302px panel.
       The meta may now shrink and ellipsis too (its full text is on hover), because a
       readable item name matters more than the tail of the cost string. */
    .flipr-holding-name { flex: 1 1 auto; min-width: 76px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--flipr-text); }
    .flipr-holding-meta { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis;
      white-space: nowrap; color: var(--flipr-dim); font-size: 10px; }
    .flipr-holding-meta:hover { color: var(--flipr-profit-hover); text-decoration: underline dotted; }
    .flipr-price-edit { width: 96px; background: var(--flipr-sunken); color: var(--flipr-text); border: 1px solid var(--flipr-profit);
      border-radius: var(--flipr-r-sm); font: 11px monospace; padding: 1px 4px; }
    .flipr-x { background: none; border: none; color: var(--flipr-x); cursor: pointer; font: inherit;
      padding: 0 3px; }
    .flipr-empty { color: var(--flipr-dim); font-style: italic; }
    .flipr-result { margin-top: 6px; padding: 8px; border-radius: var(--flipr-r-md); background: var(--flipr-sunken); }
    .flipr-result .flipr-verdict { font-weight: bold; }
    .flipr-result.flipr-profit .flipr-verdict { color: var(--flipr-profit); }
    .flipr-result.flipr-loss .flipr-verdict { color: var(--flipr-loss); }
    .flipr-result div:last-child { color: var(--flipr-dim); font-size: 10px; margin-top: 2px; }
    .flipr-toast { position: fixed; top: 0; right: 320px; max-width: 260px;
      background: var(--flipr-bg); color: var(--flipr-text); border: 1px solid var(--flipr-border); border-left: 3px solid var(--flipr-profit);
      border-radius: var(--flipr-r-lg); padding: 8px 22px 8px 10px; font: 12px/1.4 -apple-system, Segoe UI, Roboto, sans-serif; z-index: 999999;
      box-shadow: var(--flipr-shadow); cursor: pointer; }
    .flipr-toast button { margin-top: 6px; }
    .flipr-toast-close { position: absolute; top: 4px; right: 6px; color: var(--flipr-dim); font-size: 13px;
      line-height: 1; cursor: pointer; }
    .flipr-toast-close:hover { color: var(--flipr-text); }
    /* Phones: the 320px offset leaves a ~70px sliver on a 390px screen, so span the width. */
    @media (max-width: 640px) { .flipr-toast { top: 6px; left: 6px; right: 6px; max-width: none; } }
    .flipr-fee-toggle { display: flex; flex-wrap: wrap; gap: 6px 10px; font-size: 11px; color: var(--flipr-label); margin-bottom: 8px; }
    .flipr-fee-toggle label { display: flex; align-items: center; gap: 4px; cursor: pointer; }
    .flipr-hint { color: var(--flipr-faint); font-size: 10px; margin: 2px 0 8px; }
    /* "?" help chips: the panel keeps one short line per control; the full
       explanation opens in one shared card (#flipr-help) on tap. A chip sits
       BESIDE a checkbox label, never inside it, so tapping it can't toggle the box. */
    .flipr-opt { display: flex; align-items: center; gap: 4px; }
    .flipr-opt .flipr-checkbox-row { flex: 1; min-width: 0; }
    .flipr-q { display: inline-flex; align-items: center; justify-content: center;
      width: 14px; height: 14px; margin-left: 5px; border-radius: 50%; flex: 0 0 auto;
      background: #34557a; color: #fff; font-size: 9px; font-weight: bold; font-style: normal;
      text-transform: none; letter-spacing: 0; cursor: pointer; user-select: none;
      vertical-align: middle; }
    .flipr-q:hover { background: #2f6fbf; }
    .flipr-q.flipr-q-on { background: #6fa8dc; color: #1a1a1a; }
    #flipr-help { position: fixed; z-index: 1000001; display: none; width: 250px;
      max-height: 70vh; overflow-y: auto; -webkit-overflow-scrolling: touch;
      overscroll-behavior: contain; background: #333; color: #ddd; border: 1px solid #111;
      border-radius: 8px; box-shadow: 0 8px 28px rgba(0,0,0,0.7); padding: 0 12px 12px;
      font-size: 11px; line-height: 1.45; box-sizing: border-box; }
    #flipr-help.flipr-open { display: block; }
    #flipr-help h4 { position: sticky; top: 0; background: #333; z-index: 1;
      margin: 0 -12px 5px; padding: 10px 12px 6px; font-size: 11px; color: #6fa8dc;
      text-transform: uppercase; letter-spacing: 0.03em;
      display: flex; justify-content: space-between; align-items: center; }
    #flipr-help .flipr-help-close { cursor: pointer; color: #999; font-size: 20px; line-height: 1;
      padding: 0 4px; margin: -4px -4px -4px 8px; }
    #flipr-help .flipr-help-close:hover { color: #fff; }
    #flipr-help p { margin: 0 0 6px; }
    #flipr-help p:last-child { margin-bottom: 0; }
    .flipr-debug-textarea { width: 100%; height: 90px; margin-top: 6px; background: var(--flipr-sunken); color: var(--flipr-text);
      border: 1px solid var(--flipr-input-border); border-radius: var(--flipr-r-sm); font-size: 10px; padding: 6px; box-sizing: border-box; }
    .flipr-tabs { display: flex; gap: 4px; margin-bottom: 16px; }
    .flipr-tab-btn { flex: 1; background: var(--flipr-surface); color: var(--flipr-dim); border: 1px solid var(--flipr-border); border-radius: var(--flipr-r-sm);
      height: 26px; cursor: pointer; font: inherit; font-size: 11px; }
    .flipr-tab-btn:hover { background: var(--flipr-surface-2); color: var(--flipr-text); }
    .flipr-tab-btn.flipr-tab-active { background: var(--flipr-btn); color: var(--flipr-accent); border-color: var(--flipr-accent); }
    #flipr-tax-popover { position: fixed; z-index: 1000000; background: var(--flipr-bg); color: var(--flipr-text);
      border: 1px solid var(--flipr-border); border-left: 3px solid var(--flipr-profit); border-radius: var(--flipr-r-lg);
      padding: 8px 26px 8px 10px; font: 12px/1.5 -apple-system, Segoe UI, Roboto, sans-serif; max-width: 220px;
      box-shadow: var(--flipr-shadow); }
    #flipr-tax-popover .flipr-tax-orig { color: var(--flipr-dim); font-size: 11px; }
    #flipr-tax-popover .flipr-tax-net b { color: var(--flipr-profit); }
    #flipr-tax-popover .flipr-tax-copy { margin-top: 6px; }
    #flipr-tax-popover .flipr-tax-close { position: absolute; top: 3px; right: 7px; color: var(--flipr-dim);
      cursor: pointer; font-size: 14px; line-height: 1; }
    #flipr-tax-popover .flipr-tax-close:hover { color: var(--flipr-text); }
    /* ----------------------------------------------------------------------
       A3 - restrained micro-interactions. Short (140-160ms) ease-out fades on
       interactive chrome only (buttons, tabs, grip, remove-x, meta-hover, close
       glyphs) + a subtle toast slide-in. No layout/collapse animation (the puck
       swap is display:none and would risk the resized-ellipse bug). All of it is
       switched off under prefers-reduced-motion for PDA / accessibility. */
    .flipr-btn, .flipr-tab-btn, .flipr-x, #flipr-dock-btn, .flipr-holding-meta,
    #flipr-resize, .flipr-toast-close, #flipr-tax-popover .flipr-tax-close {
      transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease, opacity 140ms ease; }
    @keyframes flipr-toast-in { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
    .flipr-toast { animation: flipr-toast-in 160ms ease-out; }
    @media (prefers-reduced-motion: reduce) {
      .flipr-btn, .flipr-tab-btn, .flipr-x, #flipr-dock-btn, .flipr-holding-meta,
      #flipr-resize, .flipr-toast-close, #flipr-tax-popover .flipr-tax-close { transition: none; }
      .flipr-toast { animation: none; }
    }
  `;
  // Guarded for the same reason as the panel append below: at document-end <head> is
  // always parsed in practice, but appending to null would throw and take the whole
  // script down, and a style element works parented to <html> either way.
  (document.head || document.documentElement).appendChild(style);

  // FLIPR's classic look (2.53 and earlier), loaded AFTER the default stylesheet so the
  // panel takes it when Settings > Look is ticked. Off by default.
  // shortcut: a frozen copy of the 2.53 CSS; restyles of the default look don't flow into it.
  const publicLookStyle = document.createElement('style');
  publicLookStyle.id = 'flipr-public-look-css';
  publicLookStyle.textContent = `
    #flipr-panel { position: fixed; top: 0; right: 10px; width: 300px;
      background: #2b2b2b; color: #ccc; border: 1px solid #111;
      border-radius: 8px; font-size: 12px; line-height: 1.4; z-index: 999999;
      box-shadow: 0 8px 28px rgba(0,0,0,0.7);
      /* border-box so a manual resize width read from getBoundingClientRect
         round-trips through inline style.width without drifting by the border. */
      box-sizing: border-box; }
    #flipr-panel.flipr-collapsed .flipr-body { display: none; }
    /* Collapsed = a small round draggable button instead of the full-width
       bar, so it can sit out of the way anywhere on screen (still the same
       #flipr-header element/handlers either way - see the drag-to-move
       section in the script for why). */
    /* !important so a manual resize width set inline on the panel (see PANEL
       RESIZE) can never stop the collapsed puck from shrinking back to 44px. */
    #flipr-panel.flipr-collapsed { width: 44px !important; height: 44px !important; border-radius: 50%; overflow: hidden; }
    /* Manual resize grip (bottom-right corner). Pointer-driven, not CSS resize,
       so it behaves the same on the PDA as on desktop (see makePanelResizable).
       The width is set on the panel and the scroll height on .flipr-body; both
       persist in settings.panelSize. Hidden while collapsed - a puck has nothing
       to resize. The stripes are just a diagonal grip hint. */
    #flipr-resize { position: absolute; right: 3px; bottom: 3px; width: 15px; height: 15px;
      cursor: nwse-resize; z-index: 3; opacity: 0.45; touch-action: none;
      background: linear-gradient(135deg, transparent 0 45%, #4da3ff 45% 55%, transparent 55% 68%, #4da3ff 68% 78%, transparent 78%); }
    #flipr-resize:hover { opacity: 0.85; }
    #flipr-panel.flipr-collapsed #flipr-resize { display: none; }
    #flipr-header { display: flex; justify-content: space-between; align-items: center;
      padding: 8px 10px; background: #1f1f1f; border-radius: 8px 8px 0 0; cursor: grab;
      user-select: none; touch-action: none; }
    /* touch-action: none lets a touch drag on the handle move the panel instead of
       the PDA/mobile webview claiming the gesture for scrolling (see pointer-event
       drag handlers below). */
    #flipr-header:active { cursor: grabbing; }
    #flipr-panel.flipr-collapsed #flipr-header { width: 100%; height: 100%; border-radius: 50%;
      justify-content: center; padding: 0; }
    #flipr-header b { color: #4da3ff; font-size: 13px; }
    .flipr-header-mini { display: none; color: #4da3ff; font-weight: bold; font-size: 16px; }
    #flipr-panel.flipr-collapsed .flipr-header-full { display: none; }
    #flipr-panel.flipr-collapsed .flipr-header-mini { display: inline; }
    /* Docked launcher (settings.launcherMode === 'docked', see DOCKED LAUNCHER).
       In this mode "closed" means the whole panel is hidden and reopened from a
       button in Torn's bottom bar, instead of shrinking to a floating round
       puck. Two classes beat the single-class .flipr-collapsed rule above, so
       display:none wins over the 44px circle. The expanded panel is unchanged. */
    #flipr-panel.flipr-docked.flipr-collapsed { display: none; }
    /* The button dropped into Torn's bottom bar. It borrows the Notes/People
       button's own class list (see ensureDockButton) so it lands in the bar's
       slot and takes taps the same way they do; these rules restyle it into a
       filled blue "F" tile - FLIPR's own Flip-tab blue and white - so it reads
       as a real bar icon alongside the others rather than bare text. Its box is
       sized in JS to sit level with the neighbouring icons. An #id selector beats
       Torn's single-class rules, so our colours win even over the borrowed class. */
    #flipr-dock-btn { display: inline-flex; align-items: center; justify-content: center;
      box-sizing: border-box; width: 24px; height: 24px; padding: 0; border-radius: 4px;
      background: #2f6fbf; color: #fff; border: 1px solid #1d477e; box-shadow: none;
      font-weight: bold; font-size: 14px; line-height: 1; text-indent: 0;
      cursor: pointer; user-select: none; touch-action: none; vertical-align: middle; }
    /* touch-action: none so a touch-drag to reorder moves the button instead of
       the webview grabbing the gesture to scroll. A plain tap still opens it. */
    #flipr-dock-btn:hover { background: #3a80d6; color: #fff; }
    #flipr-dock-btn.flipr-dock-dragging { opacity: 0.55; cursor: grabbing; }
    #flipr-status-line { margin-bottom: 10px; color: #6fa8dc; font-size: 10px; }
    #flipr-status-line:empty { display: none; }
    #flipr-status-line.flipr-status-warn { color: #e5534b; }
    .flipr-body { padding: 10px; max-height: min(520px, calc(100vh - 110px)); overflow-y: auto;
      box-sizing: border-box; }
    .flipr-section { margin-bottom: 12px; border-top: 1px solid #3c3c3c; padding-top: 10px; }
    .flipr-section:first-child { border-top: none; padding-top: 0; }
    #flipr-panel .flipr-section h4 { margin: 2px 0 6px; color: #6fa8dc; font-size: 9px; font-weight: bold;
      text-transform: uppercase; letter-spacing: 0.03em; }
    .flipr-row { display: flex; gap: 6px; margin-bottom: 6px; align-items: center; }
    .flipr-row label { flex: 1; color: #bbb; }
    .flipr-row input, .flipr-row select { flex: 1; min-width: 0; height: 24px; box-sizing: border-box;
      background: #1a1a1a; color: #ddd; border: 1px solid #444; border-radius: 4px; padding: 1px 7px;
      font: inherit; }
    .flipr-row input.flipr-input-price { flex: 0 0 110px; text-align: center; }
    .flipr-sale-del { flex: 0 0 auto; margin-left: 6px; color: #777; cursor: pointer; font-size: 11px; padding: 0 2px; }
    .flipr-sale-del:hover { color: #e66; }
    .flipr-row input.flipr-input-qty { flex: 0 0 90px; text-align: center; }
    .flipr-checkbox-row { display: flex; align-items: center; gap: 6px; color: #bbb; cursor: pointer; }
    .flipr-checkbox-row input { margin: 0; }
    .flipr-btn { background: #2f6fbf; color: #fff; border: 1px solid #1d477e; border-radius: 4px;
      height: 24px; padding: 0 10px; cursor: pointer; font: inherit; font-size: 11px; }
    .flipr-btn:hover { background: #3a80d6; }
    .flipr-sortlink { background: none; border: 0; padding: 0 6px 0 0; color: var(--flipr-link, #7cc);
      cursor: pointer; font: inherit; font-size: 11px; }
    .flipr-moves { margin-left: auto; display: inline-flex; gap: 2px; }
    .flipr-move { background: none; border: 0; padding: 0 4px; color: inherit; opacity: 0.6; cursor: pointer;
      font: inherit; font-size: 11px; line-height: 1; text-shadow: none; }
    .flipr-move:hover { opacity: 1; }
    .flipr-foldable > h4 { cursor: pointer; user-select: none; }
    .flipr-chev { display: inline-block; width: 1em; opacity: 0.7; }
    .flipr-section.flipr-sec-closed > :not(h4) { display: none !important; }
    #flipr-panel .flipr-section.flipr-sec-closed { padding-bottom: 0; }
    #flipr-panel .flipr-section.flipr-sec-closed > h4 { margin-bottom: 0; }
    .flipr-sortlink.flipr-on { font-weight: bold; text-decoration: underline; }
    .flipr-btn.flipr-btn-danger { background: #5a2d2d; border-color: #3c1f1f; }
    .flipr-btn.flipr-btn-danger:hover { background: #6e3838; }
    .flipr-btn.flipr-btn-block { display: block; width: 100%; height: auto; padding: 7px; margin-top: 4px; }
    #flipr-holdings { max-height: 180px; overflow-y: auto; overflow-x: hidden; } /* rows use margin 0 -5px; without this they force a sideways scrollbar */
    .flipr-holding { display: flex; justify-content: space-between; align-items: center;
      padding: 4px 0; border-bottom: 1px solid #3c3c3c; gap: 4px; }
    .flipr-holding:last-child { border-bottom: none; }
    .flipr-holding-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #ddd; }
    .flipr-holding-meta { color: #888; font-size: 10px; }
    .flipr-holding-meta:hover { color: #cfc; text-decoration: underline dotted; }
    .flipr-price-edit { width: 96px; background: #111; color: #eee; border: 1px solid #6c6;
      border-radius: 3px; font: 11px monospace; padding: 1px 4px; }
    .flipr-x { background: none; border: none; color: #a55; cursor: pointer; font: inherit;
      padding: 0 3px; }
    .flipr-empty { color: #777; font-style: italic; }
    .flipr-result { margin-top: 6px; padding: 8px; border-radius: 4px; background: #1a1a1a; }
    .flipr-result .flipr-verdict { font-weight: bold; }
    .flipr-result.flipr-profit .flipr-verdict { color: #3fb950; }
    .flipr-result.flipr-loss .flipr-verdict { color: #e5534b; }
    .flipr-result div:last-child { color: #999; font-size: 10px; margin-top: 2px; }
    .flipr-toast { position: fixed; top: 0; right: 320px; max-width: 260px;
      background: #2b2b2b; color: #ccc; border: 1px solid #111; border-left: 3px solid #3fb950;
      border-radius: 4px; padding: 8px 22px 8px 10px; font-size: 12px; line-height: 1.4; z-index: 999999;
      box-shadow: 0 8px 28px rgba(0,0,0,0.7); cursor: pointer; }
    .flipr-toast button { margin-top: 6px; }
    .flipr-toast-close { position: absolute; top: 4px; right: 6px; color: #888; font-size: 13px;
      line-height: 1; cursor: pointer; }
    .flipr-toast-close:hover { color: #ccc; }
    /* PDA / narrow viewports: the desktop "right: 320px" (clears the side panel) pushes
       a 260px toast off the LEFT edge on a ~390px screen - only a sliver shows top-left.
       On small screens span the width with small margins so the toast is fully visible. */
    @media (max-width: 640px) {
      .flipr-toast { top: 6px; left: 6px; right: 6px; max-width: none; }
    }
    .flipr-fee-toggle { display: flex; flex-wrap: wrap; gap: 6px 10px; font-size: 11px; color: #bbb; margin-bottom: 8px; }
    .flipr-fee-toggle label { display: flex; align-items: center; gap: 4px; cursor: pointer; }
    .flipr-hint { color: #888; font-size: 10px; margin: 2px 0 8px; }
    /* "?" help chips: the panel keeps one short line per control; the full
       explanation opens in one shared card (#flipr-help) on tap. A chip sits
       BESIDE a checkbox label, never inside it, so tapping it can't toggle the box. */
    .flipr-opt { display: flex; align-items: center; gap: 4px; }
    .flipr-opt .flipr-checkbox-row { flex: 1; min-width: 0; }
    .flipr-q { display: inline-flex; align-items: center; justify-content: center;
      width: 14px; height: 14px; margin-left: 5px; border-radius: 50%; flex: 0 0 auto;
      background: #34557a; color: #fff; font-size: 9px; font-weight: bold; font-style: normal;
      text-transform: none; letter-spacing: 0; cursor: pointer; user-select: none;
      vertical-align: middle; }
    .flipr-q:hover { background: #2f6fbf; }
    .flipr-q.flipr-q-on { background: #6fa8dc; color: #1a1a1a; }
    #flipr-help { position: fixed; z-index: 1000001; display: none; width: 250px;
      max-height: 70vh; overflow-y: auto; -webkit-overflow-scrolling: touch;
      overscroll-behavior: contain; background: #333; color: #ddd; border: 1px solid #111;
      border-radius: 8px; box-shadow: 0 8px 28px rgba(0,0,0,0.7); padding: 0 12px 12px;
      font-size: 11px; line-height: 1.45; box-sizing: border-box; }
    #flipr-help.flipr-open { display: block; }
    #flipr-help h4 { position: sticky; top: 0; background: #333; z-index: 1;
      margin: 0 -12px 5px; padding: 10px 12px 6px; font-size: 11px; color: #6fa8dc;
      text-transform: uppercase; letter-spacing: 0.03em;
      display: flex; justify-content: space-between; align-items: center; }
    #flipr-help .flipr-help-close { cursor: pointer; color: #999; font-size: 20px; line-height: 1;
      padding: 0 4px; margin: -4px -4px -4px 8px; }
    #flipr-help .flipr-help-close:hover { color: #fff; }
    #flipr-help p { margin: 0 0 6px; }
    #flipr-help p:last-child { margin-bottom: 0; }
    .flipr-debug-textarea { width: 100%; height: 90px; margin-top: 6px; background: #1a1a1a; color: #ddd;
      border: 1px solid #444; border-radius: 4px; font-size: 10px; padding: 6px; box-sizing: border-box; }
    .flipr-tabs { display: flex; gap: 4px; margin-bottom: 16px; }
    .flipr-tab-btn { flex: 1; background: #1a1a1a; color: #999; border: 1px solid #444; border-radius: 4px;
      height: 26px; cursor: pointer; font: inherit; font-size: 11px; }
    .flipr-tab-btn:hover { background: #232323; color: #ccc; }
    .flipr-tab-btn.flipr-tab-active { background: #2f6fbf; color: #fff; border-color: #1d477e; }
    #flipr-tax-popover { position: fixed; z-index: 1000000; background: #2b2b2b; color: #ddd;
      border: 1px solid #111; border-left: 3px solid #3fb950; border-radius: 6px;
      padding: 8px 26px 8px 10px; font-size: 12px; line-height: 1.5; max-width: 220px;
      box-shadow: 0 8px 28px rgba(0,0,0,0.7); }
    #flipr-tax-popover .flipr-tax-orig { color: #999; font-size: 11px; }
    #flipr-tax-popover .flipr-tax-net b { color: #3fb950; }
    #flipr-tax-popover .flipr-tax-copy { margin-top: 6px; }
    #flipr-tax-popover .flipr-tax-close { position: absolute; top: 3px; right: 7px; color: #888;
      cursor: pointer; font-size: 14px; line-height: 1; }
    #flipr-tax-popover .flipr-tax-close:hover { color: #ccc; }


    /* ================= THEME: Torn Native (teal palette) ================= */
    :root { --flipr-pos: #8fc63f; --flipr-neg: #e5534b; --flipr-link: #74c0fc; }
    #flipr-panel { background: #2e2e2e; color: #ccc; border: 1px solid #161616; border-radius: 5px;
      font-family: Arial, Helvetica, sans-serif; font-variant-numeric: tabular-nums;
      box-shadow: inset 0 0 0 1px rgba(255,255,255,0.04), 0 6px 22px rgba(0,0,0,0.65); }
    #flipr-panel.flipr-collapsed { box-shadow: 0 0 0 2px rgba(58,128,214,0.45), 0 4px 14px rgba(0,0,0,0.6); }
    #flipr-header { background: linear-gradient(180deg, #5c5c5c 0%, #3d3d3d 55%, #333 100%);
      border-bottom: 1px solid #161616; border-radius: 5px 5px 0 0; padding: 7px 10px;
      color: #a8a8a8; font-size: 11px; text-shadow: 0 1px 0 rgba(0,0,0,0.65); }
    #flipr-header b { color: #4da3ff; font-size: 13px; letter-spacing: 0.05em; margin-right: 2px; }
    .flipr-header-mini { color: #4da3ff; text-shadow: 0 1px 0 #000; }
    #flipr-toggle { color: #ddd; }
    #flipr-status-line { color: #6fa8dc; }
    .flipr-tabs { gap: 3px; margin-bottom: 12px; padding: 3px; background: #232323;
      border: 1px solid #191919; border-radius: 5px; }
    .flipr-tab-btn { background: linear-gradient(180deg, #4b4b4b 0%, #3a3a3a 50%, #2f2f2f 100%);
      color: #bdbdbd; border: 1px solid #171717; border-radius: 4px; font-weight: bold;
      text-shadow: 0 1px 0 rgba(0,0,0,0.65); transition: background 0.15s, color 0.15s, box-shadow 0.15s; }
    .flipr-tab-btn:hover { background: linear-gradient(180deg, #595959 0%, #444 50%, #383838 100%); color: #fff; }
    .flipr-tab-btn.flipr-tab-active { background: linear-gradient(180deg, #4d8fdc 0%, #2f6fbf 45%, #24599b 100%);
      color: #fff; border-color: #1d477e; box-shadow: 0 0 8px rgba(58,128,214,0.35); }
    .flipr-section { margin-bottom: 10px; padding: 0 8px 8px; background: #292929;
      border: 1px solid #1b1b1b; border-radius: 5px; overflow: hidden; }
    .flipr-section:first-child { border-top: 1px solid #1b1b1b; padding-top: 0; }
    .flipr-section > :first-child:not(h4) { margin-top: 8px; }
    #flipr-panel .flipr-section h4 { display: flex; align-items: center; margin: 0 -8px 8px; padding: 5px 9px;
      background: linear-gradient(180deg, #505050 0%, #373737 100%); border-bottom: 1px solid #191919;
      color: #f0f0f0; font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase;
      text-shadow: 0 1px 0 rgba(0,0,0,0.75); }
    .flipr-row label, .flipr-checkbox-row, .flipr-fee-toggle { color: #c2c2c2; }
    .flipr-row input, .flipr-row select, .flipr-debug-textarea { background: #1f1f1f; color: #e0e0e0;
      border: 1px solid #484848; border-radius: 4px; box-shadow: inset 0 1px 2px rgba(0,0,0,0.5);
      transition: border-color 0.15s, box-shadow 0.15s; }
    .flipr-row input:focus, .flipr-row select:focus, .flipr-debug-textarea:focus { outline: none; border-color: #3a80d6;
      box-shadow: inset 0 1px 2px rgba(0,0,0,0.5), 0 0 0 2px rgba(58,128,214,0.25); }
    .flipr-row select option { background: #232323; color: #ddd; }
    #flipr-panel input[type="checkbox"], #flipr-panel input[type="radio"] { accent-color: #3a80d6; }
    .flipr-price-edit { background: #161616; border-color: #3a80d6; }
    .flipr-holding { padding: 5px 5px; margin: 0 -5px; border-bottom: 1px solid #353535; border-radius: 3px;
      transition: background 0.12s; }
    .flipr-holding:hover { background: #333; }
    .flipr-holding-name { color: #e4e4e4; }
    .flipr-holding-meta { color: #9b9b9b; }
    .flipr-holding-meta:hover { color: #4da3ff; }
    .flipr-hint { color: #868686; }
    .flipr-empty { color: #7a7a7a; }
    .flipr-btn { background: linear-gradient(180deg, #5b5b5b 0%, #454545 40%, #333 100%); color: #eee;
      border: 1px solid #111; border-radius: 4px; font-weight: bold; text-shadow: 0 1px 0 rgba(0,0,0,0.7);
      box-shadow: inset 0 1px 0 rgba(255,255,255,0.09); }
    .flipr-btn:hover { background: linear-gradient(180deg, #6b6b6b 0%, #4f4f4f 40%, #3c3c3c 100%); color: #fff; }
    .flipr-btn:active { background: linear-gradient(180deg, #2c2c2c, #3c3c3c); }
    .flipr-btn.flipr-btn-danger { background: linear-gradient(180deg, #a63c33 0%, #7e2b25 50%, #5f1f1b 100%); border-color: #3a1210; }
    .flipr-btn.flipr-btn-danger:hover { background: linear-gradient(180deg, #bb483e 0%, #8e322b 50%, #6b2420 100%); }
    .flipr-result { background: #232323; border: 1px solid #1a1a1a; border-radius: 4px; }
    .flipr-result.flipr-profit { background: linear-gradient(90deg, rgba(143,198,63,0.13), #232323 65%); }
    .flipr-result.flipr-loss { background: linear-gradient(90deg, rgba(229,83,75,0.13), #232323 65%); }
    .flipr-result.flipr-profit .flipr-verdict { color: var(--flipr-pos); }
    .flipr-result.flipr-loss .flipr-verdict { color: var(--flipr-neg); }
    .flipr-q { background: #565656; color: #eee; box-shadow: inset 0 1px 0 rgba(255,255,255,0.14); }
    .flipr-q:hover { background: #3a80d6; }
    .flipr-q.flipr-q-on { background: #4da3ff; color: #1a1a1a; }
    .flipr-toast, #flipr-tax-popover { background: #2e2e2e; color: #ddd; border: 1px solid #161616;
      border-left: 3px solid #3a80d6; border-radius: 5px; box-shadow: 0 6px 22px rgba(0,0,0,0.65); }
    #flipr-tax-popover .flipr-tax-net b { color: var(--flipr-pos); }
    #flipr-help { background: #2e2e2e; color: #ccc; border: 1px solid #161616; border-radius: 5px; }
    #flipr-help h4 { margin: 0 -12px 8px; padding: 7px 12px; color: #f0f0f0; border-bottom: 1px solid #191919;
      background: linear-gradient(180deg, #505050 0%, #373737 100%); text-shadow: 0 1px 0 rgba(0,0,0,0.75); }
    #flipr-dock-btn { background: linear-gradient(180deg, #4d8fdc 0%, #2f6fbf 50%, #24599b 100%);
      border-color: #1d477e; color: #fff; text-shadow: 0 1px 0 rgba(0,0,0,0.5); }
    #flipr-dock-btn:hover { background: linear-gradient(180deg, #5b9ee6 0%, #3a80d6 50%, #2b66ad 100%); }
    #flipr-resize { background: linear-gradient(135deg, transparent 0 45%, #3a80d6 45% 55%, transparent 55% 68%, #3a80d6 68% 78%, transparent 78%); }
    .flipr-body, #flipr-holdings, #flipr-help { scrollbar-width: thin; scrollbar-color: #4c4c4c transparent; }
    .flipr-body::-webkit-scrollbar, #flipr-holdings::-webkit-scrollbar, #flipr-help::-webkit-scrollbar { width: 8px; }
    .flipr-body::-webkit-scrollbar-thumb, #flipr-holdings::-webkit-scrollbar-thumb, #flipr-help::-webkit-scrollbar-thumb {
      background: #4c4c4c; border-radius: 4px; border: 2px solid #2e2e2e; }
    /* ---- palette: teal ---- */
    :root { --flipr-pos: #6c6; --flipr-neg: #e5534b; --flipr-link: #7cc; }
    #flipr-panel { background: #1c1c1c; color: #eee; border-color: #3a3a3a;
      box-shadow: inset 0 0 0 1px rgba(255,255,255,0.03), 0 6px 20px rgba(0,0,0,0.6); }
    #flipr-panel.flipr-collapsed { box-shadow: 0 0 0 2px rgba(119,204,204,0.45), 0 4px 14px rgba(0,0,0,0.6); }
    #flipr-header { background: linear-gradient(180deg, #3e3e3e 0%, #2c2c2c 55%, #262626 100%); border-bottom-color: #111; }
    #flipr-header b, .flipr-header-mini { color: #7cc; }
    #flipr-status-line { color: #8cc; }
    .flipr-tabs { background: #141414; border-color: #2a2a2a; }
    .flipr-tab-btn { background: linear-gradient(180deg, #363636 0%, #2c2c2c 50%, #262626 100%); color: #999; border-color: #111; }
    .flipr-tab-btn:hover { background: linear-gradient(180deg, #424242 0%, #353535 50%, #2e2e2e 100%); color: #eee; }
    .flipr-tab-btn.flipr-tab-active { background: linear-gradient(180deg, #474747 0%, #3a3a3a 50%, #303030 100%);
      color: #7cc; border-color: #7cc; box-shadow: 0 0 8px rgba(119,204,204,0.25); }
    .flipr-section { background: #222; border-color: #2a2a2a; }
    .flipr-section:first-child { border-top-color: #2a2a2a; }
    #flipr-panel .flipr-section h4 { background: linear-gradient(180deg, #363636 0%, #2a2a2a 100%); border-bottom-color: #161616; color: #7cc; }
    .flipr-row label, .flipr-checkbox-row, .flipr-fee-toggle { color: #bbb; }
    .flipr-row input, .flipr-row select, .flipr-debug-textarea { background: #111; color: #eee; border-color: #555; }
    .flipr-row input:focus, .flipr-row select:focus, .flipr-debug-textarea:focus { border-color: #7cc;
      box-shadow: inset 0 1px 2px rgba(0,0,0,0.5), 0 0 0 2px rgba(119,204,204,0.22); }
    .flipr-row select option { background: #1c1c1c; color: #eee; }
    #flipr-panel input[type="checkbox"], #flipr-panel input[type="radio"] { accent-color: #7cc; }
    .flipr-price-edit { background: #111; border-color: #7cc; }
    .flipr-holding { border-bottom-color: #2a2a2a; }
    .flipr-holding:hover { background: #262626; }
    .flipr-holding-name { color: #eee; }
    .flipr-holding-meta { color: #999; }
    .flipr-holding-meta:hover { color: #cfc; }
    .flipr-hint { color: #8a8a8a; }
    .flipr-empty { color: #8a8a8a; }
    .flipr-btn { background: linear-gradient(180deg, #4a4a4a 0%, #3a3a3a 45%, #2e2e2e 100%); }
    .flipr-btn:hover { background: linear-gradient(180deg, #575757 0%, #4a4a4a 45%, #3a3a3a 100%); }
    .flipr-btn.flipr-btn-danger { background: linear-gradient(180deg, #6e3838 0%, #5a2d2d 55%, #4a2424 100%); border-color: #2a1414; }
    .flipr-btn.flipr-btn-danger:hover { background: linear-gradient(180deg, #824343 0%, #6e3838 55%, #5a2d2d 100%); }
    .flipr-result { background: #111; border-color: #2a2a2a; }
    .flipr-result.flipr-profit { background: linear-gradient(90deg, rgba(102,204,102,0.12), #111 65%); }
    .flipr-result.flipr-loss { background: linear-gradient(90deg, rgba(229,83,75,0.12), #111 65%); }
    .flipr-q { background: #3a3a3a; }
    .flipr-q:hover { background: #4f9e9e; }
    .flipr-q.flipr-q-on { background: #7cc; color: #111; }
    .flipr-toast, #flipr-tax-popover { background: #1c1c1c; color: #eee; border-color: #3a3a3a; border-left-color: #7cc; }
    #flipr-help { background: #1c1c1c; color: #eee; border-color: #3a3a3a; }
    #flipr-help h4 { background: linear-gradient(180deg, #363636 0%, #2a2a2a 100%); color: #7cc; border-bottom-color: #161616; }
    #flipr-resize { background: linear-gradient(135deg, transparent 0 45%, #7cc 45% 55%, transparent 55% 68%, #7cc 68% 78%, transparent 78%); }
    .flipr-body, #flipr-holdings, #flipr-help { scrollbar-color: #3a3a3a transparent; }
    .flipr-body::-webkit-scrollbar-thumb, #flipr-holdings::-webkit-scrollbar-thumb, #flipr-help::-webkit-scrollbar-thumb {
      background: #3a3a3a; border-color: #1c1c1c; }
    /* ---- light mode (Torn light theme only; dark mode unchanged) ---- */
    body:not(.dark-mode) { --flipr-pos: #3a8a1e; --flipr-neg: #c8352d; --flipr-link: #1f7a7a; }
    body:not(.dark-mode) #flipr-panel { background: #f2f2f2; color: #333; border-color: #c4c4c4; box-shadow: inset 0 0 0 1px rgba(255,255,255,0.6), 0 6px 20px rgba(0,0,0,0.22); }
    body:not(.dark-mode) #flipr-panel.flipr-collapsed { box-shadow: 0 0 0 2px rgba(42,138,138,0.45), 0 4px 14px rgba(0,0,0,0.25); }
    body:not(.dark-mode) #flipr-header { background: linear-gradient(180deg, #fdfdfd 0%, #e6e6e6 55%, #dadada 100%); border-bottom-color: #c4c4c4; color: #666; text-shadow: 0 1px 0 rgba(255,255,255,0.85); }
    body:not(.dark-mode) #flipr-header b, body:not(.dark-mode) .flipr-header-mini { color: #1f7a7a; text-shadow: 0 1px 0 rgba(255,255,255,0.85); }
    body:not(.dark-mode) #flipr-toggle { color: #555; }
    body:not(.dark-mode) #flipr-status-line { color: #2a7f7f; }
    body:not(.dark-mode) #flipr-status-line.flipr-status-warn { color: #c8352d; }
    body:not(.dark-mode) .flipr-tabs { background: #e2e2e2; border-color: #cdcdcd; }
    body:not(.dark-mode) .flipr-tab-btn { background: linear-gradient(180deg, #ffffff 0%, #efefef 50%, #e3e3e3 100%); color: #555; border-color: #c2c2c2; text-shadow: 0 1px 0 #fff; }
    body:not(.dark-mode) .flipr-tab-btn:hover { background: linear-gradient(180deg, #ffffff 0%, #f6f6f6 50%, #ebebeb 100%); color: #222; }
    body:not(.dark-mode) .flipr-tab-btn.flipr-tab-active { background: linear-gradient(180deg, #ffffff 0%, #eef7f7 50%, #dcefef 100%); color: #1f7a7a; border-color: #3a9a9a; box-shadow: 0 0 6px rgba(42,138,138,0.25); }
    body:not(.dark-mode) .flipr-section { background: #fff; border-color: #d2d2d2; }
    body:not(.dark-mode) .flipr-section:first-child { border-top-color: #d2d2d2; }
    body:not(.dark-mode) #flipr-panel .flipr-section h4 { background: linear-gradient(180deg, #f8f8f8 0%, #e3e3e3 100%); border-bottom-color: #d0d0d0; color: #1f7a7a; text-shadow: 0 1px 0 #fff; }
    body:not(.dark-mode) .flipr-row label, body:not(.dark-mode) .flipr-checkbox-row, body:not(.dark-mode) .flipr-fee-toggle { color: #444; }
    body:not(.dark-mode) .flipr-row input, body:not(.dark-mode) .flipr-row select, body:not(.dark-mode) .flipr-debug-textarea { background: #fff; color: #222; border-color: #bdbdbd; box-shadow: inset 0 1px 2px rgba(0,0,0,0.08); }
    body:not(.dark-mode) .flipr-row input:focus, body:not(.dark-mode) .flipr-row select:focus, body:not(.dark-mode) .flipr-debug-textarea:focus { border-color: #2a8a8a; box-shadow: inset 0 1px 2px rgba(0,0,0,0.08), 0 0 0 2px rgba(42,138,138,0.2); }
    body:not(.dark-mode) .flipr-row select option { background: #fff; color: #222; }
    body:not(.dark-mode) #flipr-panel input[type="checkbox"], body:not(.dark-mode) #flipr-panel input[type="radio"] { accent-color: #2a8a8a; }
    body:not(.dark-mode) .flipr-price-edit { background: #fff; color: #222; border-color: #2a8a8a; }
    body:not(.dark-mode) .flipr-holding { border-bottom-color: #e4e4e4; }
    body:not(.dark-mode) .flipr-holding:hover { background: #f1f7f7; }
    body:not(.dark-mode) .flipr-holding-name { color: #222; }
    body:not(.dark-mode) .flipr-holding-meta { color: #777; }
    body:not(.dark-mode) .flipr-holding-meta:hover { color: #1f7a7a; }
    body:not(.dark-mode) .flipr-hint { color: #777; }
    body:not(.dark-mode) .flipr-empty { color: #888; }
    body:not(.dark-mode) .flipr-btn { background: linear-gradient(180deg, #ffffff 0%, #ededed 45%, #e0e0e0 100%); color: #333; border-color: #b9b9b9; text-shadow: 0 1px 0 #fff; box-shadow: inset 0 1px 0 #fff; }
    body:not(.dark-mode) .flipr-btn:hover { background: linear-gradient(180deg, #ffffff 0%, #f5f5f5 45%, #e8e8e8 100%); color: #111; }
    body:not(.dark-mode) .flipr-btn:active { background: linear-gradient(180deg, #dcdcdc, #ececec); }
    body:not(.dark-mode) .flipr-btn.flipr-btn-danger { background: linear-gradient(180deg, #d9534f 0%, #c43a35 55%, #a92f2a 100%); color: #fff; border-color: #8f1f1b; text-shadow: 0 1px 0 rgba(0,0,0,0.3); box-shadow: none; }
    body:not(.dark-mode) .flipr-btn.flipr-btn-danger:hover { background: linear-gradient(180deg, #e0605c 0%, #cc433e 55%, #b2332e 100%); color: #fff; }
    body:not(.dark-mode) .flipr-result { background: #f7f7f7; border-color: #dcdcdc; }
    body:not(.dark-mode) .flipr-result.flipr-profit { background: linear-gradient(90deg, rgba(58,138,30,0.12), #f7f7f7 65%); }
    body:not(.dark-mode) .flipr-result.flipr-loss { background: linear-gradient(90deg, rgba(200,53,45,0.12), #f7f7f7 65%); }
    body:not(.dark-mode) .flipr-result div:last-child { color: #666; }
    body:not(.dark-mode) .flipr-q { background: #d4d4d4; color: #333; box-shadow: inset 0 1px 0 rgba(255,255,255,0.6); }
    body:not(.dark-mode) .flipr-q:hover { background: #2a8a8a; color: #fff; }
    body:not(.dark-mode) .flipr-q.flipr-q-on { background: #2a8a8a; color: #fff; }
    body:not(.dark-mode) .flipr-toast, body:not(.dark-mode) #flipr-tax-popover { background: #fff; color: #333; border-color: #c4c4c4; border-left-color: #2a8a8a; box-shadow: 0 6px 20px rgba(0,0,0,0.2); }
    body:not(.dark-mode) .flipr-toast-close, body:not(.dark-mode) #flipr-tax-popover .flipr-tax-close { color: #999; }
    body:not(.dark-mode) .flipr-toast-close:hover, body:not(.dark-mode) #flipr-tax-popover .flipr-tax-close:hover { color: #333; }
    body:not(.dark-mode) #flipr-tax-popover .flipr-tax-orig { color: #777; }
    body:not(.dark-mode) #flipr-help { background: #fff; color: #333; border-color: #c4c4c4; }
    body:not(.dark-mode) #flipr-help h4 { background: linear-gradient(180deg, #f8f8f8 0%, #e3e3e3 100%); color: #1f7a7a; border-bottom-color: #d0d0d0; text-shadow: 0 1px 0 #fff; }
    body:not(.dark-mode) #flipr-resize { background: linear-gradient(135deg, transparent 0 45%, #2a8a8a 45% 55%, transparent 55% 68%, #2a8a8a 68% 78%, transparent 78%); }
    body:not(.dark-mode) .flipr-body, body:not(.dark-mode) #flipr-holdings, body:not(.dark-mode) #flipr-help { scrollbar-color: #c4c4c4 transparent; }
    body:not(.dark-mode) .flipr-body::-webkit-scrollbar-thumb, body:not(.dark-mode) #flipr-holdings::-webkit-scrollbar-thumb, body:not(.dark-mode) #flipr-help::-webkit-scrollbar-thumb { background: #c4c4c4; border-color: #f2f2f2; }
  `;
  (document.head || document.documentElement).appendChild(publicLookStyle);
  publicLookStyle.disabled = true;

  ////////////////////////////////////////////////////////////////////////////
  ////  UI - PANEL
  ////////////////////////////////////////////////////////////////////////////

  // "?" help. Each control keeps a one-line hint in the panel; the longer "what is
  // this / what do the symbols mean" lives here and opens in one shared card when
  // its chip is tapped (same idea as BUSTR's help chips). Values are [title, html].
  // Pure-ASCII: symbols are HTML entities.
  const FLIPR_HELP = {
    holdings: ['Holdings', '<p>Everything FLIPR saw you buy and still hold, with what you paid.</p>'
      + '<p>Tap the price or &times;qty to correct it. Row buttons: <b>$</b> record a sale by hand (price each, no tax) &middot; '
      + '<b>&#x21C4;</b> used / traded in for points (moves it to Profits) &middot; <b>&#x2715;</b> remove.</p>'
      + '<p><b>Lump</b> merges the same item into one row at the average price.</p>'
      + '<p><b>+ Add a holding by hand</b> adds something FLIPR never saw you buy (older stock, or a missed buy): item, qty and what you paid each. Its sales then show a real profit.</p>'],
    sellcheck: ['Sell Check', '<p>Pick something you hold, type a listing price and qty, and see your profit after tax.</p>'
      + '<p>Tax: Bazaar 0%, Item Market 5%, Anonymous 15%.</p>'],
    realized: ['Realized profit', '<p>Logged automatically when your listing sells (needs your API key). Profit = what you got after tax, minus what you paid.</p>'
      + '<p><b>No basis</b> = FLIPR never saw you buy it (loot, old stock). Tap that sale in Recent Sales to enter what it cost you and it counts here.</p>'],
    unrealized: ['Unrealized profit', '<p>Paper profit on what is still in Holdings: Torn&#39;s market value minus what you paid.</p>'
      + '<p>An estimate. Market value is refreshed once a day and is before any selling tax. Weapons and armour are left out because market value ignores their rolls.</p>'],
    daily: ['Profit by day', '<p>Each day&#39;s profit or loss, newest first. &#x2605; = best day, &#x26A0; = worst.</p>'
      + '<p>Hover a day for its sale count and amount sold. Kept permanently from now on; older days aren&#39;t shown.</p>'],
    items: ['Profit by item', '<p>Your profit or loss on each item you have sold, counting only sales where FLIPR knows what you paid.</p>'
      + '<p><b>Profit</b> = biggest earners first. <b>Return</b> = profit &divide; what you spent, so you can see which items pay best for the money they tie up. <b>Losses</b> = worst first.</p>'
      + '<p>Kept permanently from now on. Sales from before this update only count if they were still in Recent Sales.</p>'],
    disposals: ['Traded for Points / Used','<p>Items you used or traded in instead of selling, so they stop sitting in Holdings as unsold. Move one here with <b>&#x21C4;</b> on its Holdings row; Museum set exchanges move automatically.</p>'
      + '<p>Its cost is kept but not counted as a sale. Tap a row to note points received; <b>&#x2715;</b> puts it back in Holdings.</p>'],
    recent: ['Recent Sales', '<p>Your latest sales, newest first. Green = profit, red = loss.</p>'
      + '<p><b>no basis</b> = no recorded buy price - tap it to enter one. <b>&#x2715;</b> deletes a wrong sale and returns the items to Holdings (Undo on the popup).</p>'],
    points: ['Points Held', '<p>Points you bought on the Points Market, with what they cost you. Museum exchanges add their points here at the cost of the items you traded in.</p>'],
    pointscheck: ['Points Sell Check', '<p>Type a listing price and qty to see profit against what your points cost.</p>'
      + '<p>The Points Market has no confirmed sales tax, so this assumes 0%. Flag it if that&#39;s wrong.</p>'],
    sets: ['Plushie &amp; Flower Sets', '<p>Is it worth trading a full set in at the Museum for points?</p>'
      + '<p><b>Cost</b> = one of each set item at your buy price (or the abroad shop price). <b>Payout</b> = set points &times; your points sell price.</p>'
      + '<p>Also shows how many set items you hold, full sets ready, and what&#39;s still to buy abroad. Hover a row for the breakdown.</p>'],
    abroad: ['Xanax &amp; abroad stock', '<p>Live abroad shop stock and prices from YATA&#39;s public travel feed, refreshed about every 10 minutes.</p>'
      + '<p>Green = cheapest country in stock. Dimmed = out of stock.</p>'],
    instant: ['Instant purchase detection', '<p>Watches the Bazaar, Item Market and Points Market pages and logs a buy the moment it happens.</p>'
      + '<p>Turn off to rely only on the slower API log check.</p>'],
    manualscan: ['Manual scan', '<p><b>On</b> (PDA default): no background API polling. Instant detection still catches buys, and <b>Scan now</b> runs a full log check when you want one.</p>'
      + '<p><b>Off</b> (desktop default): FLIPR also checks your log every few seconds.</p><p>Applies straight away. Each device keeps its own setting.</p>'],
    minbuy: ['Ignore cheap buys', '<p>A buy cheaper than this (per item) is not recorded at all: no Holdings row and no popup. Useful for stock you never flip, or $1 junk.</p>'
      + '<p>0 records every buy. Applies to buys caught on the page and by the API log.</p>'],
    markettax: ['After-tax price', '<p>On the Item Market, tap a listing to see its price minus Torn&#39;s 5% sales tax, with a Copy button.</p>'
      + '<p>Read-only - it never fills or clicks anything.</p>'],
    quality: ['Quality &amp; bonuses', '<p>Adds a <b>Q %</b> quality badge and bonus percentages to weapons and armour on the Item Market, Bazaar, your Items page, Display Cases and Faction Armory.</p>'
      + '<p>Reads only what the page shows - no API calls. Steps aside if another quality script already tagged a listing.</p>'],
    trades: ['Track player trades', '<p>When you open a finished trade&#39;s log, FLIPR records money-for-one-item as a buy (into Holdings) or a sale (into Profits, no tax). Each trade is recorded once.</p>'
      + '<p>Multi-item or item-for-item trades are skipped - there&#39;s no fair way to split the money. Missed one? Use <b>$</b> on its Holdings row.</p>'],
    dock: ['Dock button', '<p><b>Off</b> (default): a floating button you drag anywhere.</p>'
      + '<p><b>On</b>: a fixed <b>F</b> sits next to Notes/People in Torn&#39;s bottom bar - easier on the PDA. The panel works the same either way.</p>'],
    apikey: ['API key', '<p>Needed to read your buy/sell log. <b>Make a FLIPR-only key</b> opens Torn with just three boxes ticked: user &gt; basic (your player id), user &gt; log (your buys and sells), torn &gt; items (item names).</p>'
      + '<p>That key can&#39;t see your money, messages or faction. If the boxes aren&#39;t ticked, tick them by hand. The key is only ever sent to Torn&#39;s API, except once when you turn on Cloud sync (see Cloud sync).</p>'],
    cloud: ['Cloud sync', '<p>Optional. Backs up your FLIPR data (holdings, sales, points, settings) to a private copy tied to your Torn ID, so desktop and the Torn PDA stay in sync.</p>'
      + '<p>The backup is kept in the script maintainer&#39;s database. Your API key is never stored there: when you turn sync on, it is sent once to FLIPR&#39;s sign-in server, which checks it with Torn to confirm your Torn ID and then discards it. Scan mode stays per device. Turning this off deletes the backup.</p>'],
    debug: ['Debug export', '<p>Copies your settings, holdings and log-sync state so the script maintainer can debug a problem. Your API key is never included.</p><p>You can also send it to the maintainer\'s database instead of copying it - diagnostics only by default, holdings and sales only if you tick that box.</p><p>Made while your Items page is open, the export also carries a small sample of how each item tile is displayed (names, counts, stats), used only to build page-based checks.</p>'],
  };
  const q = (key) => `<span class="flipr-q" data-help="${key}" title="What is this?">?</span>`;

  const panel = document.createElement('div');
  panel.id = 'flipr-panel';
  if (settings.collapsed) panel.classList.add('flipr-collapsed');
  panel.innerHTML = `
    <div id="flipr-header">
      <span class="flipr-header-full"><b>FLIPR</b> v${SCRIPT_VERSION}</span>
      <span class="flipr-header-mini">F</span>
      <span id="flipr-toggle" class="flipr-header-full">${settings.collapsed ? '\u25B8' : '\u25BE'}</span>
    </div>
    <div class="flipr-body">
      <div id="flipr-status-line"></div>
      <div class="flipr-tabs">
        <button class="flipr-tab-btn flipr-tab-active" id="flipr-tab-btn-main">Flip</button>
        <button class="flipr-tab-btn" id="flipr-tab-btn-profits">Profits</button>
        <button class="flipr-tab-btn" id="flipr-tab-btn-points">Points</button>
        <button class="flipr-tab-btn" id="flipr-tab-btn-sets">Sets</button>
        <button class="flipr-tab-btn" id="flipr-tab-btn-settings">\u2699</button>
      </div>
      <div id="flipr-tab-main">
        <div class="flipr-section">
          <h4>Holdings${q('holdings')}</h4>
          <label class="flipr-checkbox-row">
            <input type="checkbox" id="flipr-holdings-lump">
            Lump same items together (avg price)
          </label>
          <div id="flipr-holdings"></div>
          <button type="button" id="flipr-add-holding-toggle" class="flipr-btn" style="margin-top:6px;">+ Add a holding by hand</button>
          <div id="flipr-add-holding" style="display:none; margin-top:6px;">
            <div class="flipr-row">
              <input type="text" id="flipr-add-name" placeholder="Item name" list="flipr-add-names" autocomplete="off" />
              <datalist id="flipr-add-names"></datalist>
            </div>
            <div class="flipr-row">
              <input type="text" id="flipr-add-qty" class="flipr-input-qty" placeholder="Qty" inputmode="decimal" autocomplete="off" />
              <input type="text" id="flipr-add-price" class="flipr-input-price" placeholder="Paid each (e.g. 15k)" inputmode="decimal" autocomplete="off" />
              <button type="button" id="flipr-add-holding-btn" class="flipr-btn">Add</button>
            </div>
            <div id="flipr-add-holding-msg" class="flipr-hint">For things you bought before FLIPR, or a buy it missed.</div>
          </div>
        </div>
        <div class="flipr-section">
          <h4>Sell Check${q('sellcheck')}</h4>
          <div class="flipr-fee-toggle">
            <label><input type="radio" name="flipr-fee" value="bazaar" /> Bazaar (0%)</label>
            <label><input type="radio" name="flipr-fee" value="standard" /> Market (5%)</label>
            <label><input type="radio" name="flipr-fee" value="anon" /> Anonymous (15%)</label>
          </div>
          <div class="flipr-row">
            <select id="flipr-check-item"></select>
          </div>
          <div class="flipr-row">
            <input type="text" id="flipr-check-price" class="flipr-input-price" placeholder="Price (e.g. 15k)" inputmode="decimal" autocomplete="off" />
            <input type="text" id="flipr-check-qty" class="flipr-input-qty" placeholder="Qty" inputmode="decimal" autocomplete="off" />
          </div>
          <div id="flipr-check-result"></div>
        </div>
      </div>
      <div id="flipr-tab-profits" style="display:none;">
        <div class="flipr-section" id="flipr-realized-section" data-profits-key="realized">
          <h4>Realized Profit${q('realized')}</h4>
          <div id="flipr-profits-summary"></div>
          <div class="flipr-hint">Sales minus what you paid. Needs your API key.</div>
        </div>
        <div class="flipr-section" id="flipr-unrealized-section" data-profits-key="unrealized" style="display:none;">
          <h4>Unrealized Profit${q('unrealized')}</h4>
          <div id="flipr-unrealized-summary"></div>
          <div id="flipr-unrealized-list"></div>
          <div class="flipr-hint">Holdings at Torn market value minus your cost. Estimate, before selling tax, refreshed daily.</div>
        </div>
        <div class="flipr-section" id="flipr-daily-section" data-profits-key="daily" style="display:none;">
          <h4>Profit by day${q('daily')}</h4>
          <div id="flipr-daily-list"></div>
          <div class="flipr-hint">&#x2605; best day &middot; &#x26A0; worst. Hover a day for details.</div>
        </div>
        <div class="flipr-section" id="flipr-items-section" data-profits-key="items" style="display:none;">
          <h4>Profit by item${q('items')}</h4>
          <div id="flipr-items-sort" class="flipr-holding-meta"></div>
          <div id="flipr-items-list"></div>
          <div class="flipr-hint">Return = profit &divide; what you spent. Hover an item for details.</div>
        </div>
        <div class="flipr-section" id="flipr-disposals-section" data-profits-key="disposals" style="display:none;">
          <h4>Traded for Points / Used${q('disposals')}</h4>
          <div id="flipr-disposals-summary" class="flipr-holding-meta"></div>
          <div id="flipr-disposals-list"></div>
          <div class="flipr-hint">Used or traded in, not sold. Tap a row to add points.</div>
        </div>
        <div class="flipr-section" id="flipr-recent-section" data-profits-key="recent">
          <h4>Recent Sales${q('recent')}</h4>
          <div class="flipr-row">
            <input type="text" id="flipr-sales-search" placeholder="Filter by item name" autocomplete="off" />
          </div>
          <div class="flipr-row">
            <select id="flipr-sales-market" title="Market">
              <option value="all">All markets</option>
              <option value="item">Item Market</option>
              <option value="bazaar">Bazaar</option>
              <option value="shop">Shop</option>
              <option value="trade">Trade</option>
              <option value="points">Points</option>
            </select>
            <select id="flipr-sales-result" title="Result">
              <option value="all">All results</option>
              <option value="profit">Profit</option>
              <option value="loss">Loss</option>
              <option value="nobasis">No basis</option>
            </select>
            <select id="flipr-sales-sort" title="Sort order">
              <option value="newest">Newest</option>
              <option value="oldest">Oldest</option>
              <option value="profit">Top profit</option>
              <option value="loss">Top loss</option>
            </select>
            <button type="button" id="flipr-sales-export" class="flipr-btn" title="Copy the sales shown below (after filters) to the clipboard as tab-separated text - paste straight into Excel or Google Sheets">Export</button>
          </div>
          <div id="flipr-sales-filter-summary" class="flipr-holding-meta" style="display:none;"></div>
          <div id="flipr-sales-list"></div>
          <div id="flipr-sales-more"></div>
        </div>
        <div class="flipr-section">
          <div style="display:flex;gap:6px;" id="flipr-clear-row">
            <button class="flipr-btn flipr-btn-danger" style="flex:1;" id="flipr-clear-recent-btn" title="Zero Realized Profit and empty Recent Sales. Profit by day and Profit by item are kept.">Clear sales, keep daily</button>
            <button class="flipr-btn flipr-btn-danger" style="flex:1;" id="flipr-clear-sales-btn" title="Clear every profit record, including Profit by day and Profit by item.">Clear all profit</button>
          </div>
          <div class="flipr-hint">"Clear sales, keep daily" keeps Profit by day and Profit by item. Holdings are never touched.</div>
        </div>
      </div>
      <div id="flipr-tab-sets" style="display:none;">
        <div class="flipr-section" id="flipr-setprofit-section">
          <h4>Plushie &amp; Flower Sets${q('sets')}</h4>
          <div class="flipr-row">
            <label for="flipr-setprofit-price" style="flex:1;white-space:nowrap;color:#8a8a8a;">Points sell price</label>
            <input type="text" id="flipr-setprofit-price" class="flipr-input-price" placeholder="$ each (e.g. 45k)" autocomplete="off" />
          </div>
          <div id="flipr-setprofit-list"></div>
          <div class="flipr-hint">Enter your points price to value each set.</div>
        </div>
        <div class="flipr-section" id="flipr-abroad-section" style="display:none;">
          <h4>Xanax &amp; abroad stock${q('abroad')}</h4>
          <div id="flipr-abroad-xanax"></div>
        </div>
      </div>
      <div id="flipr-tab-points" style="display:none;">
        <div class="flipr-section">
          <h4>Points Held${q('points')}</h4>
          <div id="flipr-points-summary" class="flipr-holding-meta"></div>
          <div id="flipr-points-lots"></div>
        </div>
        <div class="flipr-section">
          <h4>Sell Check${q('pointscheck')}</h4>
          <div class="flipr-row">
            <select id="flipr-points-check-tier"></select>
          </div>
          <div class="flipr-row">
            <input type="text" id="flipr-points-check-price" class="flipr-input-price" placeholder="Price (e.g. 34k)" inputmode="decimal" autocomplete="off" />
            <input type="text" id="flipr-points-check-qty" class="flipr-input-qty" placeholder="Qty" inputmode="decimal" autocomplete="off" />
          </div>
          <div class="flipr-hint">Assumes 0% tax.</div>
          <div id="flipr-points-check-result"></div>
        </div>
      </div>
      <div id="flipr-tab-settings" style="display:none;">
        <div class="flipr-section">
          <h4>Purchase detection</h4>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-scan-page-text" checked>
              Instant purchase detection
            </label>${q('instant')}
          </div>
          <div class="flipr-hint">Logs a buy the moment it happens on the page.</div>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-bzr-on">
              Bazaar Prices panel
            </label>
          </div>
          <div class="flipr-hint">On the Item Market, shows the cheapest bazaars for the item you are viewing (data from weav3r.dev). Only the item id is sent to weav3r, never your Torn key. Untick to switch it off completely.</div>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-manual-scan">
              Manual scan
            </label>${q('manualscan')}
          </div>
          <div class="flipr-hint">Check your log on a button instead of constantly.</div>
          <button type="button" id="flipr-scan-now" class="flipr-btn">Scan now</button>
          <div id="flipr-scan-now-status" class="flipr-hint"></div>
          <button type="button" id="flipr-import-missed" class="flipr-btn">Import missed logs</button>
          <div id="flipr-import-missed-status" class="flipr-hint"></div>
          <div class="flipr-hint">Re-reads the last 7 days of your Torn log. Entries FLIPR already stored are skipped, so only misses are added.</div>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row" for="flipr-min-buy-price">Ignore buys under $ each</label>${q('minbuy')}
          </div>
          <div class="flipr-row">
            <input type="number" id="flipr-min-buy-price" class="flipr-input-price" min="0" step="1" inputmode="numeric" placeholder="0" autocomplete="off">
          </div>
          <div class="flipr-hint">Buys cheaper than this are not recorded. 0 = record everything.</div>
          <button type="button" id="flipr-inventory-check" class="flipr-btn">Check holdings against inventory</button>
          <button type="button" id="flipr-page-check" class="flipr-btn">Check holdings against this page</button>
          <div id="flipr-inventory-status" class="flipr-hint"></div>
          <div id="flipr-inventory-list" class="flipr-hint"></div>
        </div>
        <div class="flipr-section">
          <h4>Notifications</h4>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-show-toasts">
              Show pop-up notifications
            </label>
          </div>
          <div class="flipr-hint">Turn off to stop the pop-ups. You can still undo a sale from Recent Sales.</div>
        </div>
        <div class="flipr-section" id="flipr-idb-section" style="display:none;">
          <h4>Storage</h4>
          <label class="flipr-checkbox-row">
            <input type="checkbox" id="flipr-use-idb">
            Use extra storage (Torn PDA, experimental)
          </label>
          <div class="flipr-hint">Stores FLIPR data in a bigger space. Try this if FLIPR says it can't save. Experimental.</div>
          <div class="flipr-hint" id="flipr-idb-status"></div>
        </div>
        <div class="flipr-section">
          <h4>Market tools</h4>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-market-tax">
              After-tax price on Item Market click
            </label>${q('markettax')}
          </div>
          <div class="flipr-hint">Tap a listing to see it minus the 5% tax.</div>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-market-quality">
              Show weapon/armour quality and bonuses
            </label>${q('quality')}
          </div>
          <div class="flipr-hint">Q% badge and bonuses on weapons and armour.</div>
        </div>
        <div class="flipr-section">
          <h4>Look</h4>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-public-look">
              Classic FLIPR styling
            </label>
          </div>
          <div class="flipr-hint">Switch back to the look FLIPR had before 2.54. Saved on this device.</div>
        </div>
        <div class="flipr-section">
          <h4>Player trades</h4>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-track-trades">
              Track completed player trades
            </label>${q('trades')}
          </div>
          <div class="flipr-hint">Logs money-for-item trades as buys or sales.</div>
          <div class="flipr-opt">
            <label>Price multi-item trades from a weav3r pricelist
              <select id="flipr-trade-pricelist">
                <option value="ask">Ask each time</option>
                <option value="self">My pricelist</option>
                <option value="partner">Trade partner's pricelist</option>
                <option value="off">Never</option>
              </select>
            </label>
          </div>
          <div class="flipr-hint">For trades with several item types. Splits the money across the items using that player's weav3r prices (a swap with no money is logged at $0 cost instead, for you to set by hand), and shows those prices on the pending trade page. Only the pricelist owner's player ID is sent to weav3r.dev; the prices are their buy prices, so check them if they look off.</div>
        </div>
        <div class="flipr-section">
          <h4>Launcher</h4>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-launcher-dock">
              Dock button to Torn's bottom bar
            </label>${q('dock')}
          </div>
          <div class="flipr-hint">Puts the F button next to Notes/People.</div>
        </div>
        <div class="flipr-section">
          <h4>API key${q('apikey')}</h4>
          <div id="flipr-api-key-section"></div>
          <div id="flipr-log-status" class="flipr-holding-meta"></div>
        </div>
        <div class="flipr-section">
          <h4>Cloud sync${q('cloud')}</h4>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-cloud-sync">
              Sync my FLIPR data across devices
            </label>
          </div>
          <div class="flipr-hint">Optional backup that keeps desktop and PDA in step. Your API key is never stored - it is sent once to confirm your Torn ID.</div>
          <div id="flipr-cloud-status" class="flipr-holding-meta"></div>
          <button class="flipr-btn flipr-btn-danger" id="flipr-cloud-delete" style="display:none;">Delete my cloud data</button>
        </div>
        <div class="flipr-section">
          <h4>Debug export${q('debug')}</h4>
          <div class="flipr-hint">For the script maintainer. Never includes your API key.</div>
          <button class="flipr-btn flipr-btn-block" id="flipr-debug-export-btn">Copy debug export</button>
          <textarea id="flipr-debug-export-area" readonly class="flipr-debug-textarea" style="display:none;"></textarea>
          <div class="flipr-opt" style="margin-top:8px;">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-debug-upload-auto">
              Send debug automatically when FLIPR hits an error
            </label>
          </div>
          <div class="flipr-opt">
            <label class="flipr-checkbox-row">
              <input type="checkbox" id="flipr-debug-upload-full">
              Include my holdings and sales (last day) in manual sends
            </label>
          </div>
          <div class="flipr-hint">Uploads go to the same private database as Cloud sync, keyed to your Torn ID: diagnostics only by default, and the extra holdings/sales data (the last day only) only if you tick the second box. Auto sends are always diagnostics only, at most once an hour.</div>
          <button class="flipr-btn flipr-btn-block" id="flipr-debug-upload-btn">Send debug to The_Baron</button>
          <button class="flipr-btn flipr-btn-danger flipr-btn-block" id="flipr-debug-upload-delete" style="display:none;">Delete my uploaded debug data</button>
          <div id="flipr-debug-upload-status" class="flipr-holding-meta"></div>
        </div>
        <div class="flipr-section">
          <button class="flipr-btn flipr-btn-danger flipr-btn-block" id="flipr-reset-btn">Reset all data</button>
        </div>
      </div>
    </div>
    <div id="flipr-resize" title="Drag to resize FLIPR"></div>
  `;
  // Defensive, not a known fix: <body> is expected to exist by the time this runs on
  // both targets (at document-end it is parsed, and the PDA injects after
  // window.onload). But appending to a null body throws and would take the whole
  // script down before the panel ever renders, which is indistinguishable from
  // "FLIPR is invisible" - the exact symptom reported on the PDA - so it is not worth
  // leaving unguarded. documentElement (<html>) always exists, and the panel is
  // position:fixed so it lays out identically parented to either one.
  (document.body || document.documentElement).appendChild(panel);

  // Shared "?" help card. Appended to body (not the panel) so it is never clipped by
  // the panel's scroll box; placed beside the panel when there's room, else centred
  // (PDA/phone). Chips are a toggle: tap again, tap the x, or tap anywhere else closes.
  const helpCard = document.createElement('div');
  helpCard.id = 'flipr-help';
  (document.body || document.documentElement).appendChild(helpCard);
  function hideFliprHelp() {
    helpCard.classList.remove('flipr-open');
    panel.querySelectorAll('.flipr-q.flipr-q-on').forEach((el) => el.classList.remove('flipr-q-on'));
  }
  function placeFliprHelp(chip) {
    const W = 250, gap = 8, vw = window.innerWidth, vh = window.innerHeight;
    const pr = panel.getBoundingClientRect();
    const cr = chip.getBoundingClientRect();
    const h = helpCard.offsetHeight;
    let left;
    if (vw - pr.right >= W + gap * 2) left = pr.right + gap;
    else if (pr.left >= W + gap * 2) left = pr.left - W - gap;
    else left = Math.max(gap, (vw - W) / 2);
    let top = Math.min(Math.max(gap, cr.top - 10), Math.max(gap, vh - h - gap));
    helpCard.style.left = Math.round(left) + 'px';
    helpCard.style.top = Math.round(top) + 'px';
  }
  function showFliprHelp(key, chip) {
    const entry = FLIPR_HELP[key];
    if (!entry) return;
    const wasOpen = helpCard.classList.contains('flipr-open') && chip.classList.contains('flipr-q-on');
    hideFliprHelp();
    if (wasOpen) return;
    helpCard.innerHTML = `<h4>${entry[0]}<span class="flipr-help-close" title="Close">&times;</span></h4><div>${entry[1]}</div>`;
    helpCard.classList.add('flipr-open');
    chip.classList.add('flipr-q-on');
    placeFliprHelp(chip);
  }
  // Capture phase + preventDefault so a chip near a label/button can never also
  // toggle a checkbox or fire a button (BUSTR v2.11.0 lesson).
  panel.addEventListener('click', (e) => {
    const chip = e.target.closest ? e.target.closest('.flipr-q') : null;
    if (!chip) return;
    e.preventDefault();
    e.stopPropagation();
    showFliprHelp(chip.dataset.help, chip);
  }, true);
  helpCard.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('.flipr-help-close')) hideFliprHelp();
  });
  document.addEventListener('click', (e) => {
    if (!helpCard.classList.contains('flipr-open')) return;
    const t = e.target;
    if (helpCard.contains(t) || (t.closest && t.closest('.flipr-q'))) return;
    hideFliprHelp();
  }, true);

  const $ = (sel) => panel.querySelector(sel);

  const FLIPR_TAB_NAMES = ['main', 'profits', 'points', 'sets', 'settings'];
  // Persists the choice to settings so a page refresh (which re-runs this
  // whole script from scratch, with no memory of what was open a moment
  // ago) reopens on whichever tab was last active instead of always
  // resetting back to Flip.
  function showFliprTab(activeName, skipRender) {
    for (const name of FLIPR_TAB_NAMES) {
      $(`#flipr-tab-${name}`).style.display = name === activeName ? '' : 'none';
      $(`#flipr-tab-btn-${name}`).classList.toggle('flipr-tab-active', name === activeName);
    }
    settings.activeTab = activeName;
    saveSettings(settings);
    if (!skipRender) renderAll(); // the newly shown tab may be stale - renderAll only draws this one
  }
  for (const name of FLIPR_TAB_NAMES) {
    $(`#flipr-tab-btn-${name}`).addEventListener('click', () => showFliprTab(name));
  }
  // Restore whichever tab was open before the last refresh - visibility ONLY. Drawing it
  // here ran the tab's renderer before its state further down the script existed (Sets
  // read `yataStock` in its TDZ), and the throw killed the script before the drag/click
  // handlers below were wired: a dead button stuck top-right on every load while Sets was
  // the saved tab. The init renderAll() after the renderers draws it once all state exists.
  showFliprTab(settings.activeTab, true);

  ////////////////////////////////////////////////////////////////////////////
  ////  DRAGGABLE POSITIONING
  ////////////////////////////////////////////////////////////////////////////
  // The header doubles as a drag handle in both the expanded panel and the
  // collapsed round-button state (same element either way - see the
  // .flipr-collapsed CSS above), so the whole widget can be moved anywhere
  // on screen instead of staying fixed top-right. Position is saved to
  // settings so it survives a reload. Uses POINTER events (not mouse), so the
  // same drag works with a mouse on desktop AND a finger on the Torn PDA /
  // mobile - pointer events unify both and carry the same clientX/clientY, and
  // `touch-action: none` on the handle (see CSS) stops the webview claiming a
  // touch-drag as a scroll. A plain click/tap still has to keep working to
  // expand/collapse it, so a completed drag and a click are told apart by
  // movement distance: pointerup only counts as a drag if the pointer moved
  // more than DRAG_CLICK_THRESHOLD_PX from where the pointerdown started;
  // anything smaller falls through to the click handler below exactly as before.
  const DRAG_CLICK_THRESHOLD_PX = 4;
  let dragState = null;
  let justDragged = false;

  // The window and the collapsed button share ONE saved position, so the panel opens
  // exactly where you left the button rather than jumping to some other remembered
  // spot.
  //
  // These were SEPARATE until now, and for a real reason: reported on Firefox for
  // Android, a button parked at the right edge for easy reach opened the 300px window
  // mostly off-screen, because the button had only ever been clamped to its own 44px
  // width. That is no longer possible - applyPanelPosition re-clamps against the
  // panel's CURRENT size every time it runs, so restoring the window from a
  // right-edge button pulls it back fully on-screen instead of stranding it. The
  // clamp is what fixed that case; the separate positions were belt-and-braces.
  //
  // settings.collapsedPos is still read and written by loadSettings/saveSettings so
  // an existing install's stored value is preserved rather than thrown away, it just
  // no longer decides anything.
  function currentPanelPos() {
    return settings.panelPos;
  }

  function applyPanelPosition() {
    const pos = currentPanelPos();
    if (!pos) {
      // Never dragged in this state: clear the inline styles and let the stylesheet's
      // default top-right anchoring take over again (it is right-anchored, so it fits
      // any screen width on its own).
      panel.style.top = '';
      panel.style.left = '';
      panel.style.right = '';
      return;
    }
    // Re-clamped on every apply, not just on drop: the panel is being measured at the
    // size it is NOW, so a spot saved while collapsed gets pulled back on-screen when
    // the bigger window restores it. That is also what repairs the single shared
    // position saved by earlier versions, and what survives a rotate/resize.
    const { top, left } = clampPanelPosition(pos.top, pos.left);
    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
    panel.style.right = 'auto';
  }

  // Keeps the panel fully on-screen no matter where it's dragged to -
  // letting it go half off an edge would make it hard to grab again.
  function clampPanelPosition(top, left) {
    const rect = panel.getBoundingClientRect();
    const maxTop = Math.max(window.innerHeight - rect.height, 0);
    const maxLeft = Math.max(window.innerWidth - rect.width, 0);
    return { top: Math.min(Math.max(top, 0), maxTop), left: Math.min(Math.max(left, 0), maxLeft) };
  }

  function onPanelDragMove(e) {
    if (!dragState) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (!dragState.moved && (Math.abs(dx) > DRAG_CLICK_THRESHOLD_PX || Math.abs(dy) > DRAG_CLICK_THRESHOLD_PX)) {
      dragState.moved = true;
    }
    if (!dragState.moved) return;
    const { top, left } = clampPanelPosition(dragState.originTop + dy, dragState.originLeft + dx);
    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
    panel.style.right = 'auto';
  }

  function onPanelDragEnd() {
    document.removeEventListener('pointermove', onPanelDragMove);
    document.removeEventListener('pointerup', onPanelDragEnd);
    document.removeEventListener('pointercancel', onPanelDragEnd);
    if (!dragState) return;
    if (dragState.moved) {
      const rect = panel.getBoundingClientRect();
      // One shared position (see currentPanelPos) - whichever state was dragged writes
      // the same spot, so the window opens where the button was left.
      settings.panelPos = { top: rect.top, left: rect.left };
      saveSettings(settings);
      justDragged = true; // suppresses the click-driven collapse toggle that follows a real drag
    }
    dragState = null;
  }

  $('#flipr-header').addEventListener('pointerdown', (e) => {
    if (e.button != null && e.button !== 0) return; // left/primary or touch only, not right-click
    const rect = panel.getBoundingClientRect();
    dragState = { startX: e.clientX, startY: e.clientY, originTop: rect.top, originLeft: rect.left, moved: false };
    // pointercancel fires if the webview aborts the gesture (e.g. it decides to
    // scroll); treat it exactly like pointerup so a half-finished drag cleans up.
    document.addEventListener('pointermove', onPanelDragMove);
    document.addEventListener('pointerup', onPanelDragEnd);
    document.addEventListener('pointercancel', onPanelDragEnd);
  });

  ////////////////////////////////////////////////////////////////////////////
  ////  PANEL RESIZE
  ////////////////////////////////////////////////////////////////////////////
  //
  // A pointer-driven grip in the bottom-right corner sets the panel WIDTH (inline on
  // #flipr-panel) and the scroll-area HEIGHT (inline on .flipr-body). Both are saved in
  // settings.panelSize and re-applied on load, so a size survives refresh until the
  // user drags it again. Same reasons as the drag code above for using pointer events
  // rather than the CSS `resize` property: `resize` is unreliable inside the PDA
  // webview and gives no way to persist or clamp the result.
  //
  // Width lives on the panel; height lives on the body (not the panel) so the header
  // stays its natural height and only the scrolling content grows - matching what the
  // default max-height already did. Both values are clamped on the way in AND on the
  // way out (applyPanelSize) so a size saved on a big screen cannot strand the panel
  // off a small one.
  const PANEL_MIN_W = 280;
  const PANEL_MAX_W = 720;
  const PANEL_MIN_BODY_H = 120;
  let resizeState = null;

  function panelMaxWidth() {
    return Math.max(Math.min(PANEL_MAX_W, window.innerWidth - 20), PANEL_MIN_W);
  }
  function panelMaxBodyHeight() {
    // Leave room for the header and a margin so the panel never taller than the screen.
    return Math.max(window.innerHeight - 120, PANEL_MIN_BODY_H);
  }

  function applyPanelSize() {
    const size = settings.panelSize;
    const body = $('.flipr-body');
    if (!size) {
      // Never resized in this install: clear the inline overrides and let the
      // stylesheet's 300px width / max-height take over again.
      panel.style.width = '';
      if (body) { body.style.height = ''; body.style.maxHeight = ''; }
      return;
    }
    panel.style.width = Math.min(Math.max(size.width, PANEL_MIN_W), panelMaxWidth()) + 'px';
    if (body) {
      const h = Math.min(Math.max(size.bodyHeight, PANEL_MIN_BODY_H), panelMaxBodyHeight());
      body.style.height = h + 'px';
      body.style.maxHeight = h + 'px';
    }
  }

  function onResizeMove(e) {
    if (!resizeState) return;
    const dx = e.clientX - resizeState.startX;
    const dy = e.clientY - resizeState.startY;
    const w = Math.min(Math.max(resizeState.startW + dx, PANEL_MIN_W), panelMaxWidth());
    const h = Math.min(Math.max(resizeState.startH + dy, PANEL_MIN_BODY_H), panelMaxBodyHeight());
    resizeState.curW = w;
    resizeState.curH = h;
    panel.style.width = w + 'px';
    resizeState.body.style.height = h + 'px';
    resizeState.body.style.maxHeight = h + 'px';
  }

  function onResizeEnd() {
    document.removeEventListener('pointermove', onResizeMove);
    document.removeEventListener('pointerup', onResizeEnd);
    document.removeEventListener('pointercancel', onResizeEnd);
    if (!resizeState) return;
    settings.panelSize = { width: resizeState.curW, bodyHeight: resizeState.curH };
    saveSettings(settings);
    resizeState = null;
    // Growing toward the right/bottom edge can push the panel partly off-screen;
    // re-clamp its position against the new size, exactly as a rotate/resize does.
    applyPanelPosition();
  }

  $('#flipr-resize').addEventListener('pointerdown', (e) => {
    if (e.button != null && e.button !== 0) return; // left/primary or touch only
    e.preventDefault();
    e.stopPropagation(); // the grip overlaps the panel; don't also start a header/panel drag
    const body = $('.flipr-body');
    if (!body) return;
    const panelRect = panel.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    resizeState = {
      startX: e.clientX, startY: e.clientY,
      startW: panelRect.width, startH: bodyRect.height,
      curW: panelRect.width, curH: bodyRect.height,
      body: body
    };
    document.addEventListener('pointermove', onResizeMove);
    document.addEventListener('pointerup', onResizeEnd);
    document.addEventListener('pointercancel', onResizeEnd);
  });

  applyPanelSize();     // restore a saved manual size first, so the position clamp below
  applyPanelPosition(); // measures the restored size and keeps it fully on-screen

  // Rotating a phone (or resizing a window) can leave a saved spot beyond the new
  // viewport - re-applying re-clamps it back into view. Skipped entirely when this
  // state has no saved spot, so the default-position case costs nothing on the
  // resize storm a mobile browser fires while its address bar hides and shows.
  window.addEventListener('resize', () => {
    // Re-clamp a saved manual size first (a size that fit a big screen may be too wide
    // or tall for the new viewport), then re-clamp the position against that size.
    if (settings.panelSize) applyPanelSize();
    if (currentPanelPos()) applyPanelPosition();
  });

  // A drag that ended without a click must not eat the next tap.
  $('#flipr-header').addEventListener('pointerdown', () => { justDragged = false; });
  $('#flipr-header').addEventListener('click', () => {
    if (justDragged) {
      justDragged = false;
      return;
    }
    panel.classList.toggle('flipr-collapsed');
    settings.collapsed = panel.classList.contains('flipr-collapsed');
    $('#flipr-toggle').textContent = settings.collapsed ? '\u25B8' : '\u25BE';
    // Must run AFTER the class toggle: the new state has a different width/height,
    // and applyPanelPosition both picks that state's own saved spot and measures the
    // panel at its new size to keep it on-screen.
    applyPanelPosition();
    saveSettings(settings);
  });

  ////////////////////////////////////////////////////////////////////////////
  ////  DOCKED LAUNCHER (bottom-bar open/close button)
  ////////////////////////////////////////////////////////////////////////////
  // An alternative to the floating round puck: a small "F" wedged into Torn's
  // bottom bar next to the Notes/People icons, so the panel opens and closes
  // from a fixed, easy-to-hit target instead of a button you have to drag
  // around. Asked for by -IBY- [3603459] as a PDA convenience (chasing a
  // floating button around a phone screen is fiddly). Same anchor + re-attach
  // idea the Supply Pack Analyzer uses. Only built while launcherMode is
  // 'docked'; in 'float' mode none of this runs and nothing is added to the bar.
  let dockObserver = null;
  let dockRecheckQueued = false;
  let dockDrag = null;         // in-progress reorder drag of the docked button, or null
  let dockJustDragged = false; // true between a drag ending and the click it spawns

  // Torn's bottom bar is thrown away and rebuilt on its SPA navigations, taking
  // our button with it; the observer below puts it back. Notes and People are
  // the two stable ids in that bar, so we anchor to whichever exists.
  function findDockAnchor() {
    return document.getElementById('notes_panel_button') ||
           document.getElementById('people_panel_button');
  }

  // Pure open/close toggle for the panel, mirroring the header click. "Closed"
  // in docked mode is fully hidden (see the .flipr-docked.flipr-collapsed CSS),
  // so this just flips collapsed and re-applies position/label the same way.
  function toggleFromDock() {
    panel.classList.toggle('flipr-collapsed');
    settings.collapsed = panel.classList.contains('flipr-collapsed');
    const tgl = $('#flipr-toggle');
    if (tgl) tgl.textContent = settings.collapsed ? String.fromCharCode(0x25B8) : String.fromCharCode(0x25BE);
    applyPanelPosition();
    saveSettings(settings);
  }

  function ensureDockButton() {
    if (settings.launcherMode !== 'docked') return;
    if (document.getElementById('flipr-dock-btn')) return; // already in place
    const anchor = findDockAnchor();
    if (!anchor || !anchor.parentNode) return; // bar not built yet - observer retries
    // Build it as a real <button> that borrows the Notes/People button's own
    // class list, so ours drops into Torn's bottom bar as a first-class member -
    // same slot, same sizing, same hit area - and a tap registers exactly the
    // way theirs does. The earlier version inserted a bare <span>: it rendered
    // in the bar and looked right, but the bar's own layout left it without a
    // working tap target, so pressing it did nothing (no listener, plain or
    // delegated, ever saw the click). This is how the Supply Pack Analyzer's
    // docked button is built, and it is reliable on the PDA. Click is bound
    // straight on the button; if Torn ever rebuilds the bar the observer
    // re-creates it and re-binds.
    const btn = document.createElement('button');
    btn.id = 'flipr-dock-btn';
    btn.type = 'button';
    btn.className = anchor.className; // inherit Torn's bar-button styling + hit area
    btn.title = 'FLIPR - open/close (drag to reorder)';
    btn.textContent = 'F';
    // Size the blue tile to sit level with the neighbouring bar icons instead of
    // guessing - measured off the anchor and clamped so an odd box never makes it
    // huge or tiny. Falls back to the CSS 24px if the bar has not laid out yet.
    const ar = anchor.getBoundingClientRect();
    const side = Math.round(Math.min(ar.width || 24, ar.height || 24));
    if (side >= 16 && side <= 40) { btn.style.width = side + 'px'; btn.style.height = side + 'px'; }
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (dockJustDragged) { dockJustDragged = false; return; } // that click ended a drag, not a tap
      toggleFromDock();
    });
    makeDockButtonDraggable(btn);
    anchor.parentNode.appendChild(btn);
    applyDockIndex(btn); // drop it back at the slot it was last dragged to
  }

  // Lets the docked button be dragged left/right to sit anywhere among the other
  // buttons in Torn's bottom bar, instead of always at the end. Pointer events,
  // not HTML5 drag-and-drop (which the PDA handles poorly), so it behaves the
  // same on desktop and in the app; the same movement-threshold trick the
  // floating puck uses tells a reorder drag apart from a plain open/close tap.
  function makeDockButtonDraggable(btn) {
    btn.addEventListener('pointerdown', (e) => {
      if (e.button != null && e.button !== 0) return; // primary button / touch only
      dockJustDragged = false; // clear any stale flag so a fresh tap is never eaten
      dockDrag = { startX: e.clientX, startY: e.clientY, moved: false };
      document.addEventListener('pointermove', onDockDragMove);
      document.addEventListener('pointerup', onDockDragEnd);
      document.addEventListener('pointercancel', onDockDragEnd);
    });
  }

  function onDockDragMove(e) {
    if (!dockDrag) return;
    const dx = e.clientX - dockDrag.startX;
    const dy = e.clientY - dockDrag.startY;
    if (!dockDrag.moved && (Math.abs(dx) > DRAG_CLICK_THRESHOLD_PX || Math.abs(dy) > DRAG_CLICK_THRESHOLD_PX)) {
      dockDrag.moved = true;
      const b = document.getElementById('flipr-dock-btn');
      if (b) b.classList.add('flipr-dock-dragging');
    }
    if (!dockDrag.moved) return;
    const btn = document.getElementById('flipr-dock-btn');
    if (!btn || !btn.parentNode) return;
    const parent = btn.parentNode;
    // Reorder live: sort the sibling buttons by their on-screen x (so a flex row
    // that is not in DOM order still reorders correctly), find the first whose
    // centre is past the pointer, and slot in ahead of it; past the last, go last.
    const sibs = [...parent.children].filter((s) => {
      if (s === btn) return false;
      const r = s.getBoundingClientRect();
      return r.width > 0 || r.height > 0; // skip hidden siblings
    }).sort((a, b2) => a.getBoundingClientRect().left - b2.getBoundingClientRect().left);
    let target = null;
    for (const sib of sibs) {
      const r = sib.getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) { target = sib; break; }
    }
    if (target) {
      if (btn.nextElementSibling !== target) parent.insertBefore(btn, target);
    } else if (parent.lastElementChild !== btn) {
      parent.appendChild(btn);
    }
  }

  function onDockDragEnd() {
    document.removeEventListener('pointermove', onDockDragMove);
    document.removeEventListener('pointerup', onDockDragEnd);
    document.removeEventListener('pointercancel', onDockDragEnd);
    if (!dockDrag) return;
    if (dockDrag.moved) {
      const btn = document.getElementById('flipr-dock-btn');
      if (btn && btn.parentNode) {
        btn.classList.remove('flipr-dock-dragging');
        // Save as an index among the bar's buttons (see loadSettings.dockIndex).
        settings.dockIndex = [...btn.parentNode.children].indexOf(btn);
        saveSettings(settings);
      }
      dockJustDragged = true; // stop the trailing click from also toggling the panel
    }
    dockDrag = null;
  }

  // Puts the button back at its saved slot after it is (re)created - on load and
  // whenever Torn rebuilds the bar. Index-based and clamped: if the bar now holds
  // fewer buttons than when the index was saved, it just lands at the end.
  function applyDockIndex(btn) {
    if (settings.dockIndex == null || !btn.parentNode) return;
    const others = [...btn.parentNode.children].filter((c) => c !== btn);
    const ref = others[settings.dockIndex] || null; // out of range => null => append at end
    btn.parentNode.insertBefore(btn, ref);
  }

  function removeDockButton() {
    const btn = document.getElementById('flipr-dock-btn');
    if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
  }

  // Throttled to one re-check per frame: Torn churns the DOM constantly, and a
  // rebuild scan on every single mutation would be wasteful - a check on the
  // next frame after a burst catches the bar getting swapped out just as well.
  function startDockObserver() {
    if (dockObserver) return;
    dockObserver = new MutationObserver(() => {
      if (dockRecheckQueued) return;
      dockRecheckQueued = true;
      requestAnimationFrame(() => {
        dockRecheckQueued = false;
        ensureDockButton();
      });
    });
    dockObserver.observe(document.body || document.documentElement, { childList: true, subtree: true });
  }

  function stopDockObserver() {
    if (!dockObserver) return;
    dockObserver.disconnect();
    dockObserver = null;
  }

  // Switches the widget between the two launcher styles. Safe to call any time -
  // at startup and live from the settings toggle: it sets the panel's docked
  // class, then either stands up the bottom-bar button and its re-attach
  // observer, or tears them down and lets the floating puck take over again.
  function applyLauncherMode() {
    const docked = settings.launcherMode === 'docked';
    panel.classList.toggle('flipr-docked', docked);
    if (docked) {
      ensureDockButton();
      startDockObserver();
    } else {
      stopDockObserver();
      removeDockButton();
    }
    applyPanelPosition();
  }

  applyLauncherMode(); // stand up whichever launcher the saved setting asks for

  $('#flipr-launcher-dock').checked = settings.launcherMode === 'docked';
  $('#flipr-launcher-dock').addEventListener('change', (e) => {
    settings.launcherMode = e.target.checked ? 'docked' : 'float';
    saveSettings(settings);
    applyLauncherMode();
  });

  const bzrOnBox = $('#flipr-bzr-on');
  if (bzrOnBox) {
    try { bzrOnBox.checked = localStorage.getItem('flipr_bzr_on') !== '0'; } catch (e) { bzrOnBox.checked = true; }
    bzrOnBox.addEventListener('change', () => {
      try { localStorage.setItem('flipr_bzr_on', bzrOnBox.checked ? '1' : '0'); } catch (e) { /* ignore */ }
    });
  }

  $('#flipr-scan-page-text').checked = settings.scanPageText;
  $('#flipr-scan-page-text').addEventListener('change', (e) => {
    settings.scanPageText = e.target.checked;
    saveSettings(settings);
    refreshStatusLine();
  });

  const minBuyInput = $('#flipr-min-buy-price');
  minBuyInput.value = settings.minBuyPrice ? String(settings.minBuyPrice) : '';
  const commitMinBuyPrice = () => {
    settings.minBuyPrice = parseMinBuyPrice(minBuyInput.value);
    minBuyInput.value = settings.minBuyPrice ? String(settings.minBuyPrice) : '';
    saveSettings(settings);
  };
  minBuyInput.addEventListener('change', commitMinBuyPrice);
  minBuyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); minBuyInput.blur(); } });

  // Inventory check: a read-only preview (see planInventoryCleanup), then an
  // explicit remove button. Never runs on its own - each run is up to a dozen
  // API calls, all cached 15 min by Torn.
  const inventoryBtn = $('#flipr-inventory-check');
  const inventoryStatusEl = $('#flipr-inventory-status');
  const inventoryListEl = $('#flipr-inventory-list');
  function renderInventoryCheck() {
    if (!inventoryStatusEl || !inventoryListEl) return;
    inventoryListEl.textContent = '';
    const r = inventoryCheckResult;
    if (!r) { inventoryStatusEl.textContent = ''; return; }
    const isPage = r.mode === 'page';
    const missed = !isPage && r.failedCats.length ? ` Could not read: ${r.failedCats.map((x) => `${x.cat} (${x.msg})`).join(', ')}.` : '';
    if (!r.plan.length) {
      inventoryStatusEl.textContent = isPage
        ? `Holdings match the Items page for the ${r.names} item type${r.names === 1 ? '' : 's'} it shows.`
        : `Holdings match your inventory (${r.readCats.length} categories read).${missed}`;
      return;
    }
    const allUnits = r.plan.reduce((s, p) => s + p.qty, 0);
    const allCost = r.plan.reduce((s, p) => s + p.cost, 0);
    inventoryStatusEl.textContent = isPage
      ? `${allUnits} unit${allUnits === 1 ? '' : 's'} worth ${money(allCost)} not found on the Items page (${r.names} item type${r.names === 1 ? '' : 's'} seen).`
      : `${allUnits} unit${allUnits === 1 ? '' : 's'} worth ${money(allCost)} not found in inventory (${r.readCats.length} categories read).${missed}`;
    // Every lot is listed with a tick box, ticked by default; the remove button
    // only takes what is still ticked, so listed items can be left alone.
    if (!r.picked) r.picked = new Set(r.plan.map((p) => p.lotId));
    const rows = r.plan.slice().sort((a, b) => b.cost - a.cost);
    const note = document.createElement('div');
    note.textContent = 'These may be listed, in a trade or in a display case - untick anything you still have, then remove the rest.';
    inventoryListEl.appendChild(note);
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'flipr-btn';
    const refreshRemove = () => {
      const sel = r.plan.filter((p) => r.picked.has(p.lotId));
      const u = sel.reduce((s, p) => s + p.qty, 0);
      removeBtn.textContent = `Remove ${u} unit${u === 1 ? '' : 's'} from Holdings`;
      removeBtn.disabled = !u;
    };
    const tools = document.createElement('div');
    for (const [label, on] of [['Select all', true], ['Select none', false]]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'flipr-btn';
      b.textContent = label;
      b.addEventListener('click', () => {
        r.picked = new Set(on ? r.plan.map((p) => p.lotId) : []);
        renderInventoryCheck();
      });
      tools.appendChild(b);
    }
    inventoryListEl.appendChild(tools);
    const box = document.createElement('div');
    box.style.cssText = 'max-height:260px;overflow-y:auto;';
    for (const p of rows) {
      const lab = document.createElement('label');
      lab.style.cssText = 'display:block;cursor:pointer;';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = r.picked.has(p.lotId);
      cb.addEventListener('change', () => {
        if (cb.checked) r.picked.add(p.lotId); else r.picked.delete(p.lotId);
        refreshRemove();
      });
      lab.appendChild(cb);
      lab.appendChild(document.createTextNode(` ${p.qty}\u00D7 ${p.itemName} - ${money(p.cost)}`));
      box.appendChild(lab);
    }
    inventoryListEl.appendChild(box);
    removeBtn.addEventListener('click', () => {
      const sel = r.plan.filter((p) => r.picked.has(p.lotId));
      const u = sel.reduce((s, p) => s + p.qty, 0);
      const c = sel.reduce((s, p) => s + p.cost, 0);
      if (!u) return;
      if (!confirm(`Remove ${u} unit${u === 1 ? '' : 's'} (${money(c)}) from Holdings?\n\nOnly if you know they are gone: listed items, trades in progress and display cases are not in your inventory either.`)) return;
      applyInventoryCleanup();
      inventoryCheckResult = null;
      renderInventoryCheck();
    });
    refreshRemove();
    inventoryListEl.appendChild(removeBtn);
  }
  if (inventoryBtn) inventoryBtn.addEventListener('click', async () => {
    if (inventoryBtn.disabled) return;
    inventoryBtn.disabled = true;
    inventoryCheckResult = null;
    renderInventoryCheck();
    inventoryStatusEl.textContent = 'Reading inventory...';
    try {
      const { rows, readCats, failedCats } = await fetchInventoryForCheck((msg) => { inventoryStatusEl.textContent = msg; });
      // This reading is also the anchor for the logged item-use deduction (a used
      // drug must leave Holdings, but only stock this reading proved is not in
      // inventory may be spent for free). Saved even on a partial read - a missing
      // category then counts as "all tracked", the safe direction.
      if (readCats.length) saveInventorySnapshot(buildInventorySnapshot(rows));
      const readTypes = new Set(readCats.map((c) => c.toLowerCase()));
      inventoryCheckResult = { plan: planInventoryCleanup(lots, rows, readTypes, INVENTORY_CHECK_MIN_AGE_MS), readCats, failedCats };
      renderInventoryCheck();
    } catch (e) {
      inventoryStatusEl.textContent = (e && e.tornCode === 16)
        ? 'Your API key cannot read your inventory. Make a new FLIPR key (the link in the API key section adds the inventory selection) and save it below.'
        : String((e && e.message) || e);
    } finally {
      inventoryBtn.disabled = false;
    }
  });

  // The Items-page variant: no API call at all, it reads the tiles the page is
  // already showing (see collectPageItemsForCheck). Only names on the page are
  // compared, so it can never flag an item just because it is not rendered.
  const pageCheckBtn = $('#flipr-page-check');
  if (pageCheckBtn) pageCheckBtn.addEventListener('click', () => {
    const pageItems = collectPageItemsForCheck();
    if (!pageItems) { inventoryStatusEl.textContent = 'Open your Items page first, then press this.'; return; }
    if (!pageItems.length) { inventoryStatusEl.textContent = 'No item tiles found yet - let the page finish loading and try again.'; return; }
    inventoryCheckResult = {
      mode: 'page',
      names: new Set(pageItems.map((i) => normalize(i.name))).size,
      plan: planPageInventoryCleanup(lots, pageItems, INVENTORY_CHECK_MIN_AGE_MS),
      readCats: [],
      failedCats: [],
    };
    renderInventoryCheck();
  });

  $('#flipr-manual-scan').checked = settings.manualScan;
  $('#flipr-manual-scan').addEventListener('change', (e) => {
    settings.manualScan = e.target.checked;
    saveSettings(settings);
    refreshStatusLine();
    // Turning manual scan off resumes the auto-poll now, not on next reload.
    if (!settings.manualScan) startLogPolling();
  });

  // One-tap full reconcile for manual-scan mode: fetch the API log now, read the
  // open trade if we are on trade.php, and (if cloud sync is on) pull the cloud
  // copy now, bypassing the load throttle. pollLog/readTradeLog/CloudSync are all
  // defined in this IIFE and in scope by the time this click can fire.
  $('#flipr-scan-now').addEventListener('click', async () => {
    const statusEl = $('#flipr-scan-now-status');
    if (!getApiKey()) {
      if (statusEl) statusEl.textContent = 'Save your Torn API key (below) first, then Scan now.';
      return;
    }
    if (statusEl) statusEl.textContent = 'Scanning...';
    // pollLog never throws: it returns the reason when the scan failed.
    const failed = await pollLog(true);
    if (failed) {
      if (statusEl) statusEl.textContent = 'Scan failed: ' + failed;
      return;
    }
    try { if (/\/trade\.php/i.test(location.pathname)) readTradeLog(); } catch (e) { log('manual Scan now: readTradeLog failed', e); }
    try { if (CloudSync && CloudSync.pullNow) await CloudSync.pullNow(); } catch (e) { log('manual Scan now: cloud pull failed', e); }
    if (statusEl) statusEl.textContent = 'Last scan: ' + new Date().toLocaleTimeString();
  });

  // On-demand re-read of the last week. Safe to repeat: processLogEntries never
  // records an entry id that is already in the processed-id ledger, so anything
  // FLIPR already captured is skipped and only misses are added.
  $('#flipr-import-missed').addEventListener('click', async () => {
    const statusEl = $('#flipr-import-missed-status');
    const btn = $('#flipr-import-missed');
    const apiKey = getApiKey();
    if (!apiKey) { if (statusEl) statusEl.textContent = 'Save your Torn API key first, then try again.'; return; }
    if (statusEl) statusEl.textContent = `Re-reading the last ${BACKFILL_DAYS} days...`;
    if (btn) btn.disabled = true;
    try {
      const res = await runFirstRunBackfill(apiKey, true);
      if (!statusEl) { /* nothing to show */ }
      else if (!res) statusEl.textContent = 'Nothing to import.';
      else if (res.busy) statusEl.textContent = 'Another FLIPR tab is already importing. Try again in a minute.';
      else if (res.paused) statusEl.textContent = "Paused: storage is full. Nothing was recorded.";
      else if (res.error) statusEl.textContent = 'Import failed: ' + res.error;
      else statusEl.textContent = `Done: ${res.imported} missed entries imported` + (res.sales ? ` (${res.sales} sales).` : '.');
    } catch (e) {
      if (statusEl) statusEl.textContent = 'Import failed: ' + (e && e.message ? e.message : e);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  publicLookStyle.disabled = !settings.publicLook;
  $('#flipr-public-look').checked = settings.publicLook;
  $('#flipr-public-look').addEventListener('change', (e) => {
    settings.publicLook = e.target.checked;
    saveSettings(settings);
    publicLookStyle.disabled = !settings.publicLook;
  });
  $('#flipr-market-tax').checked = settings.marketTaxHelper;
  $('#flipr-market-tax').addEventListener('change', (e) => {
    settings.marketTaxHelper = e.target.checked;
    saveSettings(settings);
    if (!settings.marketTaxHelper) hideTaxPopover();
  });

  $('#flipr-market-quality').checked = settings.marketQuality;
  $('#flipr-market-quality').addEventListener('change', (e) => {
    settings.marketQuality = e.target.checked;
    saveSettings(settings);
    applyMarketQuality(); // draw the overlay now, or strip it back off, live
  });

  $('#flipr-track-trades').checked = settings.trackTrades;
  $('#flipr-track-trades').addEventListener('change', (e) => {
    settings.trackTrades = e.target.checked;
    saveSettings(settings);
    if (settings.trackTrades) scanTradeLog(); // re-read the trade currently open, if any
  });

  const plSel = $('#flipr-trade-pricelist');
  if (plSel) {
    plSel.value = settings.tradePricelist;
    plSel.addEventListener('change', () => { settings.tradePricelist = plSel.value; saveSettings(settings); });
  }

  $('#flipr-show-toasts').checked = settings.showToasts !== false;
  $('#flipr-show-toasts').addEventListener('change', (e) => {
    settings.showToasts = e.target.checked;
    saveSettings(settings);
  });

  // Optional IndexedDB storage (Torn PDA, experimental). PDA only, default off. The
  // flag is read before the settings blob loads, so toggling it needs a reload.
  (function initIdbSetting() {
    const section = $('#flipr-idb-section');
    const box = $('#flipr-use-idb');
    const status = $('#flipr-idb-status');
    if (!section || !box) return;
    if (!isPDA()) return; // PDA only; the section stays hidden everywhere else
    section.style.display = '';
    box.checked = idbFlagOn();
    const paint = (msg) => { if (status) status.textContent = msg || idbStatusText(); };
    paint();
    box.addEventListener('change', async () => {
      if (box.checked === idbFlagOn()) return;
      if (box.checked) {
        if (typeof indexedDB === 'undefined' || !indexedDB) { box.checked = false; paint('IndexedDB is not available in this browser.'); return; }
        paint('Turning extra storage on... reloading.');
        box.disabled = true;
        try { await idbWipe(); } // fresh start: never mistake an old store for newer data
        catch (e) { box.disabled = false; box.checked = false; paint('Could not prepare extra storage.'); return; }
        try { localStorage.setItem(IDB_FLAG_KEY, '1'); } catch (e) { box.disabled = false; box.checked = false; paint('Could not save the setting.'); return; }
        setTimeout(() => location.reload(), 600);
      } else {
        box.disabled = true;
        paint('Moving data back to browser storage...');
        const res = await idbRestore().catch((e) => ({ ok: false, message: 'Could not move data back: ' + (e && e.message) }));
        box.disabled = false;
        if (!res.ok) { box.checked = true; paint(res.message); return; }
        try { localStorage.removeItem(IDB_FLAG_KEY); } catch (e) { /* ignore */ }
        paint('Turning extra storage off... reloading.');
        setTimeout(() => location.reload(), 400);
      }
    });
  })();

  // Add a holding by hand - for stock bought before FLIPR (or with a
  // key that had no log access), and buys it missed. Same addLot() the detectors
  // use, so the row merges, edits and sells like any other. The name snaps to
  // Torn's own spelling when the item catalog knows it, because a sale only finds
  // its cost when the names match; with a catalog loaded, unknown names are refused.
  (function initAddHolding() {
    const toggle = $('#flipr-add-holding-toggle');
    const box = $('#flipr-add-holding');
    const nameIn = $('#flipr-add-name');
    const qtyIn = $('#flipr-add-qty');
    const priceIn = $('#flipr-add-price');
    const msg = $('#flipr-add-holding-msg');
    if (!toggle || !box || !nameIn || !qtyIn || !priceIn || !msg) return;
    const HINT = 'For things you bought before FLIPR, or a buy it missed.';
    const catalogNames = () => [...new Set(Object.values((itemCatalog && itemCatalog.names) || {}).filter((n) => typeof n === 'string'))];
    toggle.addEventListener('click', () => {
      const open = box.style.display === 'none';
      box.style.display = open ? '' : 'none';
      toggle.textContent = open ? '− Close' : '+ Add a holding by hand';
      if (open) {
        const dl = $('#flipr-add-names');
        if (dl && !dl.childElementCount) {
          const frag = document.createDocumentFragment();
          for (const n of catalogNames().sort()) { const o = document.createElement('option'); o.value = n; frag.appendChild(o); }
          dl.appendChild(frag);
        }
        msg.textContent = HINT;
        nameIn.focus();
      }
    });
    const submit = () => {
      const raw = String(nameIn.value || '').trim();
      const qty = parseMoneyInput(qtyIn.value);
      const unit = parseMoneyInput(priceIn.value);
      if (!raw) { msg.textContent = 'Type the item name.'; nameIn.focus(); return; }
      if (!(Number.isInteger(qty) && qty > 0)) { msg.textContent = 'Qty must be a whole number above 0.'; qtyIn.focus(); return; }
      if (!(Number.isFinite(unit) && unit >= 0)) { msg.textContent = 'Type what you paid each, e.g. 15k or 1.5m.'; priceIn.focus(); return; }
      const names = catalogNames();
      let name = raw;
      if (names.length) {
        const hit = names.find((n) => normalize(n) === normalize(raw));
        if (!hit) { msg.textContent = `"${raw}" isn't a Torn item name - pick it from the list.`; nameIn.focus(); return; }
        name = hit;
      }
      const lotsBackup = JSON.parse(JSON.stringify(lots));
      const lot = addLot(name, qty, Math.round(unit), 'manual-add', null, null);
      if (!lot) { msg.textContent = 'Could not add that - check the values.'; return; }
      nameIn.value = ''; qtyIn.value = ''; priceIn.value = '';
      msg.textContent = HINT;
      renderAll();
      showToast(`Added ${name} ×${qty} at ${money(Math.round(unit))} each.`, () => {
        lots = lotsBackup; saveLots(lots);
        renderAll();
      });
    };
    const btn = $('#flipr-add-holding-btn');
    if (btn) btn.addEventListener('click', submit);
    for (const el of [nameIn, qtyIn, priceIn]) {
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    }
  })();

  $('#flipr-holdings-lump').checked = settings.holdingsMode === 'lump';
  $('#flipr-holdings-lump').addEventListener('change', (e) => {
    settings.holdingsMode = e.target.checked ? 'lump' : 'separate';
    saveSettings(settings);
    unbindPriceInput(); // the bound entry's id (lot id vs "lump:item") no longer matches the new mode
    renderAll();
  });

  // `link` (optional) = { href, text } appended after the message as a real link.
  function setLogStatus(text, link) {
    const el = $('#flipr-log-status');
    if (!el) return;
    el.textContent = text;
    if (link && link.href) {
      const a = document.createElement('a');
      a.href = link.href;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = link.text || link.href;
      a.style.color = 'var(--flipr-link, #4da3ff)';
      el.appendChild(document.createTextNode(' '));
      el.appendChild(a);
    }
  }

  // Instant detection being off is easy to lose track of - it's a checkbox
  // tucked away in the Settings tab, nothing else in the panel reflects its
  // state, and with it off FLIPR silently falls back to the slower API poll
  // alone (or logs nothing at all if no API key is set either) - reported:
  // a real purchase went untracked with the toggle off and no visible sign
  // anywhere that this was why. Surfaced here in the one place always
  // visible regardless of which tab is open, and in a warning color when
  // instant detection is off so it can't blend in with the normal status.
  function refreshStatusLine() {
    const el = $('#flipr-status-line');
    if (!el) return;
    const openLots = getOpenLots();
    const itemCount = openLots.length;
    const hasKey = !!getApiKey();
    let syncLabel;
    // manual-scan mode: the API log is only checked on "Scan now", so say so.
    if (hasKey && apiKeyRejected) syncLabel = (apiKeyRejected === 16 ? 'API key can\'t read your log' : 'API key rejected') + ' - see Settings';
    else if (settings.manualScan && hasKey) syncLabel = (settings.scanPageText ? 'instant' : 'instant detection OFF') + ' · API on "Scan now" only';
    else if (settings.scanPageText && hasKey) syncLabel = 'instant + API sync on';
    else if (settings.scanPageText) syncLabel = 'instant detection only';
    else if (hasKey) syncLabel = 'instant detection OFF \u00B7 API sync only';
    else syncLabel = 'instant detection OFF \u00B7 no API key - nothing will log';
    el.classList.toggle('flipr-status-warn', !settings.scanPageText || !!(hasKey && apiKeyRejected));
    el.textContent = itemCount
      ? `${itemCount} open purchase${itemCount === 1 ? '' : 's'} \u00B7 ${syncLabel}`
      : `Nothing tracked yet \u00B7 ${syncLabel}`;
  }

  // Once a key is saved there's no reason to ever show the entry form again
  // (or the key itself) until the user explicitly clears it - so this section
  // has exactly two states, and never both: an empty entry form, or a
  // "saved" status line with a way to clear it. No key is ever re-displayed
  // once saved.
  function renderApiKeySection() {
    const container = $('#flipr-api-key-section');
    container.innerHTML = '';
    if (getApiKey()) {
      const row = document.createElement('div');
      row.className = 'flipr-row';
      const status = document.createElement('span');
      status.className = 'flipr-holding-meta';
      status.style.flex = '1';
      status.textContent = 'API key saved.';
      const clearBtn = document.createElement('button');
      clearBtn.className = 'flipr-btn flipr-btn-danger';
      clearBtn.textContent = 'Clear key';
      clearBtn.addEventListener('click', () => {
        setApiKey('');
        setLogStatus('No API key set - on-page detection still runs, the API poll just will not.');
        renderApiKeySection();
        refreshStatusLine();
      });
      row.appendChild(status);
      row.appendChild(clearBtn);
      container.appendChild(row);
    } else {
      const row = document.createElement('div');
      row.className = 'flipr-row';
      const input = document.createElement('input');
      input.type = 'password';
      input.id = 'flipr-api-key-input';
      input.placeholder = 'Torn API key';
      input.autocomplete = 'off';
      const saveBtn = document.createElement('button');
      saveBtn.className = 'flipr-btn';
      saveBtn.textContent = 'Save';
      saveBtn.addEventListener('click', async () => {
        const key = input.value.trim();
        if (!API_KEY_REGEX.test(key)) {
          setLogStatus('That does not look like a valid API key.');
          return;
        }
        setApiKey(key);
        logState = { lastTimestamp: 0 }; // re-arm "first poll" so it starts watching from now
        saveLogState(logState);
        logPollFatalError = false; // a freshly-entered key re-arms the auto-poll if a previous key was rejected
        apiKeyRejected = 0;
        renderApiKeySection();
        refreshStatusLine();
        setLogStatus('Checking...');
        pollLog(true); // sets its own status line, failures included
      });
      row.appendChild(input);
      row.appendChild(saveBtn);
      container.appendChild(row);

      // A one-click link to Torn's Custom Key Builder, pre-filled with ONLY the three
      // selections FLIPR needs (basic for sync identity, log for buys/sells, items for
      // names). Torn's own guidance is to request as little as possible, and a key
      // scoped to these cannot be used to read your money, battle stats, messages,
      // faction data or anything else - so if it ever leaks, the blast radius is your
      // own buy/sell history, your player id and a public item list.
      const keyHint = document.createElement('div');
      keyHint.className = 'flipr-hint';
      const keyLink = document.createElement('a');
      keyLink.href = CUSTOM_KEY_URL;
      keyLink.target = '_blank';
      keyLink.rel = 'noopener';
      keyLink.textContent = 'Make a FLIPR-only key';
      keyLink.style.color = 'var(--flipr-link, #4da3ff)';
      keyHint.appendChild(keyLink);
      keyHint.appendChild(document.createTextNode(
        ' - only the 3 boxes FLIPR needs come pre-ticked (tap ? above for details).'
      ));
      container.appendChild(keyHint);

      setLogStatus('No API key set - on-page detection still runs, the API poll just will not.');
    }
  }
  renderApiKeySection();

  // Cloud sync controls. The enabled flag is per-device (never synced), so turning
  // it on here only ever affects THIS device, and always behind an explicit prompt.
  function cloudRefreshStatus() {
    const statusEl = $('#flipr-cloud-status');
    const cb = $('#flipr-cloud-sync');
    const del = $('#flipr-cloud-delete');
    if (!statusEl || !cb) return;
    if (!CloudSync.available()) {
      cb.checked = false; cb.disabled = true;
      statusEl.textContent = isPDA()
        ? 'Not available in this PDA build (no network bridge).'
        : 'Not available here (needs a userscript manager with GM_xmlhttpRequest).';
      if (del) del.style.display = 'none';
      return;
    }
    cb.disabled = false;
    const on = CloudSync.enabled() && CloudSync.signedIn();
    cb.checked = on;
    if (on) {
      const pid = CloudSync.playerId;
      statusEl.textContent = pid ? ('On. Synced as player ' + pid + '.') : 'On.';
      if (cloudAuthStale() && cloudMigrateError) {
        statusEl.textContent = 'Sync paused: ' + cloudMigrateError + ' ';
        const a = document.createElement('a');
        a.href = CUSTOM_KEY_URL; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Make a FLIPR key';
        statusEl.appendChild(a);
      }
      if (del) del.style.display = '';
    } else {
      statusEl.textContent = 'Off.';
      if (del) del.style.display = 'none';
    }
  }
  (function wireCloudSync() {
    const cb = $('#flipr-cloud-sync');
    const del = $('#flipr-cloud-delete');
    if (!cb) return;
    cb.addEventListener('change', async () => {
      const statusEl = $('#flipr-cloud-status');
      if (cb.checked) {
        const ok = confirm(
          'Turn on cloud sync?\n\n'
          + 'FLIPR will back up your tracked data (holdings, sales, points, settings) '
          + 'to a private copy tied to your Torn ID, so your desktop and the Torn PDA '
          + 'stay in sync automatically.\n\n'
          + 'To confirm your Torn ID, your API key is sent once to the FLIPR sign-in server, '
          + 'which checks it with Torn and discards it - it is never stored. '
          + 'The backup is deleted when you turn sync off.'
        );
        if (!ok) { cb.checked = false; return; }
        if (statusEl) statusEl.textContent = 'Connecting...';
        try {
          await CloudSync.enable();
        } catch (e) {
          cb.checked = false;
          if (statusEl) statusEl.textContent = 'Could not turn on sync: ' + (e && e.message ? e.message : 'failed');
          return;
        }
        cloudRefreshStatus();
      } else {
        if (statusEl) statusEl.textContent = 'Turning off and deleting cloud copy...';
        try { await CloudSync.disableAndDelete(); } catch (e) { /* failed delete: sync stays on, toast already shown */ }
        cloudRefreshStatus();
      }
    });
    if (del) {
      del.addEventListener('click', async () => {
        if (!confirm('Delete your cloud backup? This also turns sync off on this device.')) return;
        try { await CloudSync.disableAndDelete(); } catch (e) { /* best effort */ }
        cloudRefreshStatus();
      });
    }
    cloudRefreshStatus();
  })();
  // Update banner: amber when a newer version exists, red when this one is below the minimum.
  function cloudShowUpdate() {
    const body = panel.querySelector('.flipr-body');
    if (!body) return;
    let el = $('#flipr-update-banner');
    const i = updateInfo();
    const blocked = cloudBlocked();
    const outdated = !!(i.latest && verCmp(SCRIPT_VERSION, i.latest) < 0);
    if (!cloudEnabled() || !cloudSignedIn() || !(blocked || outdated)) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'flipr-update-banner';
      body.insertBefore(el, body.firstChild);
    }
    el.style.cssText = 'margin:0 0 8px;padding:6px 8px;border-radius:4px;font-size:11px;color:#fff;background:' + (blocked ? '#8a2a2a' : '#7a5a14');
    // A stale sign-in (old project) is not a version problem: say what is actually wrong.
    const staleOnly = blocked && !(i.min && verCmp(SCRIPT_VERSION, i.min) < 0);
    el.textContent = (staleOnly
      ? 'FLIPR cloud sync is paused: ' + (cloudMigrateError || 'it could not sign in again. Turn Cloud sync off and on, and paste a FLIPR key (Settings > Make a FLIPR key).') + ' '
      : blocked
        ? 'This FLIPR (v' + SCRIPT_VERSION + ') is too old - cloud sync is paused until you update. '
        : 'FLIPR v' + i.latest + ' is out (you have v' + SCRIPT_VERSION + '). ') + (i.message ? i.message + ' ' : '');
    const a = document.createElement('a');
    a.href = staleOnly ? CUSTOM_KEY_URL : 'https://raw.githubusercontent.com/WhereIsBaron/flipr/main/flipr.user.js';
    a.target = '_blank'; a.rel = 'noopener';
    a.textContent = staleOnly ? 'Make a FLIPR key' : 'Update now';
    a.style.cssText = 'color:#fff;font-weight:700;text-decoration:underline';
    el.appendChild(a);
  }
  cloudShowUpdate();

  // Snapshot of non-sensitive state, meant to be pasted to the script
  // maintainer for debugging - never includes the API key itself, only
  // whether one is set. See the COMPLIANCE NOTE at the top of the file.
  // PERF: in-memory timing of FLIPR's own hot jobs, so a 'the page lags' debug export
  // says which one is slow. Never saved, never uploaded: it rides only in the manual
  // export. Sync functions are timed exactly; async ones (pollLog) are wall time and
  // include their network wait. longTasks = main-thread stalls >50 ms from ANY script
  // on the page, to tell FLIPR apart from everything else.
  const Perf = (() => {
    const m = {};
    const lt = { n: 0, totalMs: 0, maxMs: 0 };
    const startedAt = Date.now();
    function rec(name, ms) {
      const e = m[name] || (m[name] = { n: 0, totalMs: 0, maxMs: 0, over50: 0, lastMs: 0 });
      e.n += 1; e.totalMs += ms; e.lastMs = ms;
      if (ms > e.maxMs) e.maxMs = ms;
      if (ms > 50) e.over50 += 1;
    }
    try {
      new PerformanceObserver((l) => { for (const x of l.getEntries()) { lt.n += 1; lt.totalMs += x.duration; if (x.duration > lt.maxMs) lt.maxMs = x.duration; } }).observe({ entryTypes: ['longtask'] });
    } catch (e) { /* not supported (some PDA webviews) */ }
    function wrap(name, fn) {
      return function () {
        const t = performance.now();
        let r;
        try { r = fn.apply(this, arguments); } catch (e) { rec(name, performance.now() - t); throw e; }
        if (r && typeof r.then === 'function') return r.finally(() => rec(name + ' (async wall)', performance.now() - t));
        rec(name, performance.now() - t);
        return r;
      };
    }
    function snapshot() {
      const jobs = {};
      Object.keys(m).sort((a, b) => m[b].totalMs - m[a].totalMs).forEach((k) => {
        const e = m[k];
        jobs[k] = { n: e.n, totalMs: Math.round(e.totalMs), avgMs: +(e.totalMs / e.n).toFixed(1), maxMs: Math.round(e.maxMs), over50: e.over50, lastMs: Math.round(e.lastMs) };
      });
      return { sinceMin: Math.round((Date.now() - startedAt) / 60000), lots: lots.length, openLots: lots.filter((l) => l.qty > 0).length, longTasks: { n: lt.n, totalMs: Math.round(lt.totalMs), maxMs: Math.round(lt.maxMs) }, jobs };
    }
    return { rec, wrap, snapshot };
  })();

  function buildDebugExport() {
    return {
      scriptVersion: SCRIPT_VERSION,
      exportedAt: new Date().toISOString(),
      hasApiKey: !!getApiKey(),
      // Which environment/storage code path this install actually took. Booleans
      // only - never the key itself. Without this, a PDA bug report can only be
      // guessed at: isPDA tells us the PDA replaced its token (so the script really
      // is running under the PDA at all), and useGM tells us whether persistence is
      // going through GM_* or localStorage.
      platform: { isPDA: isPDA(), useGM: USE_GM_STORAGE, viewport: `${window.innerWidth}x${window.innerHeight}` },
      logSyncStatus: ($('#flipr-log-status') || {}).textContent || '',
      logState,
      // Durable dedup diagnostics - the log-id ledger size, and how many DOM/API
      // reconciliation tickets are currently outstanding (awaiting the other path).
      processedLogIdCount: processedLogIds.length,
      pendingTickets: (() => { const t = loadTickets(); return { dom: Object.keys(t.dom).length, api: Object.keys(t.api).length }; })(),
      // Diagnostic snapshot of the most recent API log poll: how many raw
      // entries came back, how many matched as purchases, and (if any were
      // skipped) their title/category so a miss can be root-caused directly
      // from this export.
      lastPollDebug,
      backfill: loadBackfillState(),
      saveFailures,
      freedKeys,
      storage: storageUsage(),
      // Optional IndexedDB storage (Torn PDA, experimental): which backend this page
      // actually uses, why it fell back, the one-time migration state, and the
      // IndexedDB side's key count / total chars when it is active.
      storageBackend: storageBackendName(),
      idbFallbackReason,
      idbMigration: { status: idbMigrationStatus, keys: idbMigrationKeys },
      idb: idbActive && idbMap
        ? { keys: idbMap.size, chars: [...idbMap.values()].reduce((n, v) => n + String(v).length, 0) }
        : null,
      // why the auto-poll might not be running.
      pollState: { manualScan: !!settings.manualScan, scanPageText: !!settings.scanPageText, timerStarted: logPollTimerStarted, inFlight: logPollInFlight, fatalKeyError: logPollFatalError, cloudOn: !!(CloudSync.enabled() && CloudSync.signedIn()) },
      itemCatalog: {
        fetchedAt: itemCatalog.fetchedAt,
        cachedItemCount: Object.keys(itemCatalog.names).length,
        // how many items carry type+abroad-price meta (0 = a pre-meta cache
        // that ensureItemCatalog hasn't refetched yet - the Set exchange tool stays hidden).
        metaCount: Object.keys(itemCatalog.meta || {}).length,
      },
      // Set exchange value readout, so a debug export shows exactly what the
      // tool priced each set at (members, your/Torn/no-price split, cost, payout, profit).
      setExchange: (function () {
        try {
          const price = Number(settings.pointsSellPrice) || 0;
          const out = { pointsSellPrice: price, sets: {} };
          for (const name of ['Plushie Set', 'Flower Set']) {
            const members = catalogSetMembers(name);
            const r = computeSetProfit(name, price);
            out.sets[name] = {
              memberCount: r.memberCount, pricedMine: r.pricedMine, pricedTorn: r.pricedTorn,
              missingCount: r.missing.length, missing: r.missing.slice(0, 20),
              setCost: r.setCost, payout: r.payout, payoutEst: r.payoutEst,
              proceeds: r.proceeds, profit: r.profit,
              // Per-member abroad buy price (catalog), to spot a rogue price fast.
              members: members.map((m) => ({ name: m.name, buy: m.buy })),
            };
          }
          return out;
        } catch (e) { return { error: String(e) }; }
      })(),
      settings: {
        feeMode: settings.feeMode,
        feeValue: currentFee(),
        collapsed: settings.collapsed,
        scanPageText: settings.scanPageText,
        holdingsMode: settings.holdingsMode,
        marketTaxHelper: settings.marketTaxHelper,
        marketQuality: settings.marketQuality,
        trackTrades: settings.trackTrades,
        minBuyPrice: settings.minBuyPrice,
        activeTab: settings.activeTab,
        // Read alongside platform.viewport above: a panel reported as missing or
        // half off-screen is usually a saved spot that no longer fits the screen.
        panelPos: settings.panelPos,
        collapsedPos: settings.collapsedPos,
      },
      // Raw Museum-exchange / player-trade log entries (type id + data
      // shape) captured from the API log, to build auto-detection of plushies/
      // flowers -> points and completed trades. See captureLogShape.
      tradeMuseumLogShapes: logShapeSamples,
      // The disposals ledger ("Traded for Points / Used"), so a museum
      // auto-detect (or a manual disposal) is verifiable straight from an export.
      // Each `museum` record carries the set name, qty consumed, points, and snapshot
      // lots for undo; `auto:true` marks the ones the museum poll created.
      disposals: { count: disposals.length, records: disposals },
      holdings: getHoldings(),
      // Each lot's `source` is either 'dom-text' (instant on-page confirmation
      // read) or 'api-log:<entryId>' (API poll fallback).
      lots,
      pointsLots,
      // Realized-profit ledger: the uncapped running totals plus how many detail
      // rows are currently retained (capped at RECENT_SALES_MAX). No per-sale rows
      // are dumped here - the totals are what diagnose a wrong profit number.
      sales: { totals: salesData.totals, recentCount: salesData.recent.length },
      // Permanent per-day profit ledger (YYYY-MM-DD -> {profit,proceeds,
      // cost,fee,count}). Small (one entry per active day) and verifies the daily view.
      salesDaily: salesData.daily || {},
      // Permanent per-item ledger (name -> {qty,count,proceeds,fee,mQty,mProceeds,
      // mCost,profit,firstTs,lastTs}). Verifies the Profit by item view.
      salesItems: salesData.items || {},
      // The last 30 sale records in full. Needed to diagnose a wrong profit figure:
      // proceeds/matchedQty/matchedCost/profit together show whether the fault was the
      // proceeds read, the basis match, or the same sale being recorded twice.
      salesRecent: salesData.recent.slice(-30),
      pointsLotsDetail: pointsLots,
      // Any "you bought" text the instant DOM-text scanner saw but couldn't
      // parse - see recordUnmatchedPurchaseText() for why this exists.
      recentUnmatchedPurchaseTexts,
      // Best-effort Damage/Accuracy DOM reads attempted around recent
      // purchases (found or not) - see resolveWeaponStats() for why this
      // exists; a run of `found: false` entries with real stat text sitting
      // in `snippet` means the regex/search-depth needs adjusting.
      recentStatsCaptureAttempts,
      // Click-time weapon-stat capture attempts (see captureWeaponStatsFromClick):
      // for each weapon-card-ish Item Market click, whether it stashed, the stat
      // pair it saw, and whether a weapon name matched in the SAME element text.
      // `weaponNameMatched: false` with a real `statPairSeen` means the name and the
      // numbers live in separate DOM branches (need the card outerHTML to pair them).
      recentClickCaptureAttempts,
      // Per-trade-id trace of the trade reader: the furthest stage readTradeLog
      // reached on each recent completed trade and why it stopped (see
      // recordTradeAttempt). A trade that "isn't tracked" shows its failing gate
      // here - e.g. `no-trade-cont` with a `hint.candidates` list points at a
      // changed/mobile trade.php DOM; `self-name-unmatched` points at getSelfIdentity.
      recentTradeAttempts,
      // The durable, synced diagnostics record (counters, caught-error ring, the
      // persisted trade trace, environment). Same data a maintainer can read from
      // the user's cloud doc - included here so a pasted export carries it too.
      diag: Diag.snapshot(),
      perf: Perf.snapshot(),
      // Only when this export is made while ON the Items page: a compact sample
      // of how inventory tiles are displayed (see captureItemsPageSample).
      itemsPageSample: captureItemsPageSample(),
    };
  }

  // One-way debug export only, no Import - there's nothing to restore since
  // settings/holdings are already edited live in this panel.
  $('#flipr-debug-export-btn').addEventListener('click', () => {
    const area = $('#flipr-debug-export-area');
    area.value = JSON.stringify(buildDebugExport(), null, 2);
    area.style.display = 'block';
    area.focus();
    area.select();
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(area.value).catch(() => {});
    } catch (err) {
      // clipboard API unavailable - textarea is already selected for manual copy
    }
  });

  ////////////////////////////////////////////////////////////////////////////
  ////  DEBUG UPLOAD (opt-in, manual + optional auto-on-error)
  ////////////////////////////////////////////////////////////////////////////
  // Instead of chasing a user for a pasted export, they can send it to their
  // own flipr_debug/<uid> document (see debugFsSet). Two payload levels:
  //   'diag' - the safe record: version, platform, storage sizes, save failures,
  //            the Diag counters/error ring. No holdings, no sale rows, no seller
  //            ids, no API key (the Diag trace may carry the user's own trade ids).
  //   'full' - the same thing Copy debug export produces, ONLY on a manual
  //            send with the second checkbox ticked. Auto sends are always
  //            'diag', so an error can never silently upload someone's books.
  // Consent lives in the device-local DEBUG_UPLOAD_KEY (never synced), and
  // nothing is sent unless the user ticked or tapped: same bar as cloud sync.
  // Row-level debug data from the last day only. `r.ts` is milliseconds in every row
  // type (lots, points lots, disposals, sale rows), so one cutoff covers them all.
  // `max` keeps the newest rows when a single day is huge: the upload must stay one
  // Firestore document, and the newest rows are the ones worth debugging.
  function recentDebugRows(rows, cutoff, max) {
    const kept = (Array.isArray(rows) ? rows : []).filter((r) => (Number(r && r.ts) || 0) >= cutoff);
    if (!max || kept.length <= max) return kept;
    return kept.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0)).slice(0, max);
  }

  function buildDebugUploadPayload(kind) {
    if (kind === 'full') {
      const full = buildDebugExport();
      const cutoff = Date.now() - DEBUG_FULL_MAX_AGE_MS;
      full.lots = recentDebugRows(full.lots, cutoff, DEBUG_FULL_MAX_ROWS);
      full.pointsLots = recentDebugRows(full.pointsLots, cutoff, DEBUG_FULL_MAX_ROWS);
      full.pointsLotsDetail = recentDebugRows(full.pointsLotsDetail, cutoff, DEBUG_FULL_MAX_ROWS);
      const disposalRows = recentDebugRows(full.disposals.records, cutoff, DEBUG_FULL_MAX_ROWS);
      full.disposals = { count: disposalRows.length, totalCount: full.disposals.count, records: disposalRows };
      full.salesRecent = recentDebugRows(full.salesRecent, cutoff);
      // Holdings is a grouped view of lots with no timestamps of its own: keep only
      // the items whose lots are still in the payload so the two cannot disagree.
      const kept = new Set(full.lots.map((l) => normalize(l.itemName)));
      if (Array.isArray(full.holdings)) full.holdings = full.holdings.filter((h) => kept.has(normalize(h && h.itemName)));
      full.trimmedTo = `last 24h of lots, points lots, disposals and sale rows, newest ${DEBUG_FULL_MAX_ROWS} per list; holdings follows lots`;
      return full;
    }
    return {
      scriptVersion: SCRIPT_VERSION,
      exportedAt: new Date().toISOString(),
      kind: 'diag',
      platform: { isPDA: isPDA(), useGM: USE_GM_STORAGE, viewport: `${window.innerWidth}x${window.innerHeight}` },
      storage: storageUsage(),
      saveFailures,
      diag: Diag.snapshot(),
    };
  }

  async function sendDebugUpload(kind, opts) {
    const manual = !!(opts && opts.manual);
    const statusEl = manual ? $('#flipr-debug-upload-status') : null;
    const say = (txt) => { if (statusEl) statusEl.textContent = txt; };
    try {
      if (!cloudAvailable()) { say('Not available here (needs a userscript manager or the Torn PDA bridge).'); return false; }
      let a = cloudLoadAuth();
      if (!a || !a.refreshToken) {
        if (!manual) return false; // auto never signs in - only a tap can consent
        const apiKey = getApiKey();
        if (!apiKey) { say('Save your Torn API key first.'); return false; }
        if (!confirm('Send debug data without turning on Cloud sync?\n\n'
          + 'To confirm your Torn ID, your API key is sent once to the FLIPR sign-in server, '
          + 'which checks it with Torn and discards it - it is never stored. '
          + 'This does not back up your FLIPR data.')) { say('Not sent.'); return false; }
        say('Connecting...');
        a = await cloudSignIn(apiKey);
      }
      const text = JSON.stringify(buildDebugUploadPayload(kind));
      if (text.length > DEBUG_UPLOAD_MAX_CHARS) {
        say('Too large to send - untick the holdings/sales box and try again.');
        return false;
      }
      say('Sending...');
      await debugFsSet(a.uid, kind, text);
      // A manual send can sign in, so the delete button may have been hidden at init.
      try { const del = $('#flipr-debug-upload-delete'); if (del) del.style.display = ''; } catch (e) { /* panel gone */ }
      say(kind === 'full' ? 'Sent (diagnostics + the last day of holdings/sales).' : 'Sent (diagnostics only).');
      return true;
    } catch (e) {
      say('Not sent: ' + (e && e.message ? e.message : 'failed'));
      return false;
    }
  }

  // Called from Diag.error. Does nothing unless the user opted in, is signed in
  // (auto never signs in) and an hour has passed since the last auto send. The
  // slot is claimed BEFORE the async work, so a burst of errors sends once.
  let debugAutoInFlight = false;
  function maybeAutoSendDebug() {
    try {
      const p = debugUploadPrefs();
      if (!p.auto || debugAutoInFlight) return;
      if (!cloudSignedIn() || !cloudAvailable()) return;
      if (Date.now() - p.lastAutoAt < DEBUG_UPLOAD_AUTO_MIN_GAP_MS) return;
      debugAutoInFlight = true;
      p.lastAutoAt = Date.now();
      saveDebugUploadPrefs(p);
      setTimeout(() => {
        sendDebugUpload('diag', { manual: false }).finally(() => { debugAutoInFlight = false; });
      }, 3000); // let the error path finish writing its own state first
    } catch (e) { /* diagnostics must never break anything */ }
  }

  (function wireDebugUpload() {
    const auto = $('#flipr-debug-upload-auto');
    const full = $('#flipr-debug-upload-full');
    const btn = $('#flipr-debug-upload-btn');
    const statusEl = $('#flipr-debug-upload-status');
    const say = (t) => { if (statusEl) statusEl.textContent = t; };
    const prefs = debugUploadPrefs();
    if (auto) auto.checked = prefs.auto;
    if (full) full.checked = prefs.full;
    if (auto) auto.addEventListener('change', () => {
      if (auto.checked && !confirm('Send diagnostics automatically when FLIPR hits an error?\n\n'
        + 'This uploads FLIPR\'s diagnostics (counters, recent errors, device info) to the '
        + 'maintainer\'s database, at most once an hour. It never includes your API key, '
        + 'holdings or sales, and only works while you are signed in to Cloud sync.')) {
        auto.checked = false;
        return;
      }
      const p = debugUploadPrefs(); p.auto = auto.checked; saveDebugUploadPrefs(p);
      say(auto.checked ? (cloudSignedIn() ? 'Auto-send on. Diagnostics only.' : 'Auto-send on. Turn on Cloud sync (or send once now) to sign in.') : 'Auto-send off.');
    });
    if (full) full.addEventListener('change', () => {
      const p = debugUploadPrefs(); p.full = full.checked; saveDebugUploadPrefs(p);
      say(full.checked ? 'Manual sends will include the last day of holdings and sales.' : 'Manual sends will be diagnostics only.');
    });
    if (btn) btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try { await sendDebugUpload(debugUploadPrefs().full ? 'full' : 'diag', { manual: true }); }
      finally { btn.disabled = false; }
    });
    // A visible way to take an upload back: shown whenever this device is signed
    // in, including when Cloud sync itself is off (a manual send can sign in).
    const del = $('#flipr-debug-upload-delete');
    if (del) {
      del.style.display = cloudSignedIn() ? '' : 'none';
      del.addEventListener('click', async () => {
        if (!confirm('Delete your uploaded debug data?')) return;
        const a = cloudLoadAuth();
        if (!a) return;
        try {
          await debugFsDelete(a.uid);
          say('Deleted.');
        } catch (e) {
          say('Not deleted: ' + (e && e.message ? e.message : 'failed'));
        }
      });
    }
  })();

  function currentFee() {
    const checked = panel.querySelector('input[name="flipr-fee"]:checked');
    if (!checked) return FEE_BAZAAR;
    if (checked.value === 'anon') return FEE_ANONYMOUS;
    if (checked.value === 'standard') return FEE_STANDARD;
    return FEE_BAZAAR;
  }
  const feeRadio = panel.querySelector(`input[name="flipr-fee"][value="${settings.feeMode}"]`);
  if (feeRadio) feeRadio.checked = true;
  panel.querySelectorAll('input[name="flipr-fee"]').forEach((r) =>
    r.addEventListener('change', () => {
      settings.feeMode = r.value;
      saveSettings(settings);
      renderSellCheckResult();
    })
  );

  // Best-effort Damage/Accuracy read (see findWeaponStatsNear) formatted for
  // display - blank for anything the scanner didn't find stats for (most
  // items, since only weapons/gear roll their own stats at all), so this
  // never shows up as a confusing "Dmg 0.00" on things that don't have it.
  function formatStats(stats) {
    if (!stats) return '';
    const parts = [];
    if (stats.dmg != null) parts.push(`Dmg ${Number(stats.dmg).toFixed(2)}`);
    if (stats.acc != null) parts.push(`Acc ${Number(stats.acc).toFixed(2)}`);
    if (stats.armor != null) parts.push(`Armor ${Number(stats.armor).toFixed(2)}`);
    // Quality/Bonus are intentionally not shown - only Damage/Accuracy are tracked
    // for weapons (armor shows Armor). See extractStatsFromText, which no longer
    // captures them either, so old rows may still carry values that stay hidden.
    return parts.length ? ` \u00B7 ${parts.join('/')}` : '';
  }

  // Shows either each purchase separately or one blended row per item,
  // depending on settings.holdingsMode - sharing the exact same entries the
  // Sell Check dropdown builds its options from either way, so clearing a
  // row here removes it from both places at once.
  function renderHoldings() {
    const container = $('#flipr-holdings');
    const entries = getDisplayEntries();
    const fee = currentFee();
    container.innerHTML = '';
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'flipr-empty';
      empty.textContent = 'Nothing logged yet.';
      container.appendChild(empty);
    } else {
      // Money tied up in everything still held (player request): the sum of what was
      // paid for every remaining unit - a quick overinvestment sanity check.
      const heldQty = entries.reduce((a, e) => a + (Number(e.qty) || 0), 0);
      const heldCost = entries.reduce((a, e) => a + (Number(e.qty) || 0) * (Number(e.unitCost) || 0), 0);
      const totalDiv = document.createElement('div');
      totalDiv.className = 'flipr-holding-meta';
      totalDiv.style.fontWeight = 'bold';
      totalDiv.style.marginBottom = '4px';
      totalDiv.textContent = `${money(heldCost)} invested in ${heldQty.toLocaleString('en-US')} held item(s)`;
      totalDiv.title = 'Total you paid for everything still in Holdings (points are on the Points tab)';
      container.appendChild(totalDiv);

      for (const entry of entries) {
        const row = document.createElement('div');
        row.className = 'flipr-holding';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'flipr-holding-name';
        // Meta text is computed once so it can appear both in the meta column and,
        // with the name and qty, in the name's hover title (below).
        const costLabel = entry.isLump ? 'avg' : '/unit';
        // At 0% fee (Bazaar), breakeven is mathematically identical to cost -
        // showing both is just noise, so only add it once a fee actually
        // pushes it above cost (Market/Anonymous).
        const metaText = (fee > 0
          ? `${money(entry.unitCost)} ${costLabel} \u00B7 b/e ${money(breakeven(entry.unitCost, fee))}`
          : `${money(entry.unitCost)} ${costLabel}`)
          + formatStats(entry.stats)
          + (!entry.isLump && Number(entry.w3) > 0 ? ' \u00B7 w3 ' + money(entry.w3) : '');

        // Name and the "\u00D7N" count are separate children so ONLY the count is
        // click-to-edit - clicking the item name does nothing, matching the price
        // column where just the number is live. The count is underlined so it reads
        // as an editable field rather than plain label text.
        nameSpan.appendChild(document.createTextNode(entry.itemName + ' '));
        const qtySpan = document.createElement('span');
        qtySpan.className = 'flipr-holding-qty';
        qtySpan.textContent = `\u00D7${entry.qty}`;
        qtySpan.style.cursor = 'pointer';
        qtySpan.style.textDecoration = 'underline dotted';
        qtySpan.title = entry.isLump
          ? 'Click to correct the count (down only) - e.g. an untracked sale reduced it'
          : 'Click to correct the count - e.g. you sold some and it was not caught';
        qtySpan.addEventListener('click', (e) => { e.stopPropagation(); startQtyEdit(qtySpan, entry); });
        nameSpan.appendChild(qtySpan);
        // The name column ellipsis-clips long item names, so the hover title carries
        // the whole row untruncated: full name, qty, and the same price/breakeven/
        // stats shown in the meta column - "hover to read all of it".
        nameSpan.title = `${entry.itemName} \u00D7${entry.qty} \u00B7 ${metaText}`;

        const metaSpan = document.createElement('span');
        metaSpan.className = 'flipr-holding-meta';
        metaSpan.textContent = metaText;

        // BREAK-EVEN GUARD. Compares what this cost against what you have actually
        // sold it for. Judged on the fee-adjusted breakeven, not the raw cost, so
        // an Item Market holding is measured against the money that would really
        // reach you. Silent when there is no sale history - an unknown must never
        // read as approval.
        let breakEvenFlag = null;
        const verdict = judgeBuyPrice(entry.itemName, breakeven(entry.unitCost, fee));
        if (verdict) {
          const flag = document.createElement('span');
          flag.className = 'flipr-holding-meta';
          flag.style.color = verdict.underwater ? 'var(--flipr-neg, #e5534b)' : 'var(--flipr-pos, #6c6)';
          flag.style.flex = '0 0 auto';
          flag.style.marginLeft = '6px';
          // WHOLE-LOT profit, not per-unit. A per-unit margin is the wrong headline for
          // a row that already states its quantity: on 15 Drug Packs, "+$170,871" reads
          // as the value of the position when the position is actually worth 15x that.
          // The per-unit figure is still in the tooltip, since it is what compares two
          // lots of different sizes.
          const lotQty = Math.max(1, Number(entry.qty) || 1);
          const lotProfit = verdict.marginPerUnit * lotQty;
          flag.textContent = (lotProfit < 0 ? '\u25BC ' : '\u25B2 ') + money(Math.abs(lotProfit));

          const paid = Number(entry.unitCost) * lotQty;
          flag.title =
            `If you sold all ${lotQty} at your realized ${money(verdict.bench.unit)} each `
            + `(${verdict.bench.qty} sold so far):\n`
            + `  sell   ${money(verdict.bench.unit * lotQty)}\n`
            + `  paid   ${money(paid)}\n`
            + `  cost   ${money(paid)}  (${money(entry.unitCost)} per unit)\n`
            + `  ------\n`
            + `  ${lotProfit < 0 ? 'LOSS' : 'PROFIT'}  ${money(Math.abs(lotProfit))}`
            + `  (${money(Math.abs(verdict.marginPerUnit))} per unit)\n\n`
            + 'Your actual sale price will vary; this uses what you have really been paid.'
            + (verdict.bench.thin ? '\nThin sample - based on a single sale.' : '');
          breakEvenFlag = flag;
        }

        // Click the price to correct it. The X deletes the row outright, which is a
        // blunt instrument when all that is wrong is the number.
        metaSpan.style.cursor = 'pointer';
        metaSpan.title = entry.isLump
          ? 'Click to edit - sets EVERY purchase of this item to the price you enter'
          : 'Click to edit the price you paid';
        metaSpan.addEventListener('click', () => startPriceEdit(metaSpan, entry));

        // Record a manual sale - the safety net for when auto-detect misses a
        // trade. Opens an inline sell-price box in the price cell (see startSellEntry).
        const sellBtn = document.createElement('button');
        sellBtn.className = 'flipr-x';
        sellBtn.textContent = '$';
        sellBtn.title = 'Sold this? Record the sale by hand (for trades the script did not catch)';
        sellBtn.addEventListener('click', () => startSellEntry(metaSpan, entry));

        // "Traded in for points / used" - move this holding into the
        // disposals ledger so it stops showing as never-sold. Read-only bookkeeping.
        const ptsBtn = document.createElement('button');
        ptsBtn.className = 'flipr-x';
        ptsBtn.textContent = '\u21c4'; // exchange arrows - "traded in", not sold
        ptsBtn.title = entry.isLump
          ? 'Move ALL of this item out of Holdings - traded in for points / used (not a market sale)'
          : 'Move this out of Holdings - traded in for points / used (not a market sale)';
        ptsBtn.addEventListener('click', () => {
          recordDisposal(entry.id, 'points');
          renderAll();
        });

        const delBtn = document.createElement('button');
        delBtn.className = 'flipr-x';
        delBtn.textContent = '\u2715';
        delBtn.title = entry.isLump ? 'Clear all purchases of this item (e.g. once sold)' : 'Clear this purchase (e.g. once sold)';
        delBtn.addEventListener('click', () => {
          const removed = clearEntry(entry.id);
          renderAll();
          if (removed.length) {
            const n = removed.reduce((a, l) => a + (Number(l.qty) || 0), 0);
            showToast(`Removed ${n.toLocaleString('en-US')} ${entry.itemName} from Holdings.`, () => {
              restoreLots(removed);
              renderAll();
            });
          }
        });

        row.appendChild(nameSpan);
        row.appendChild(metaSpan);
        if (breakEvenFlag) row.appendChild(breakEvenFlag);
        row.appendChild(sellBtn);
        row.appendChild(ptsBtn);
        row.appendChild(delBtn);
        container.appendChild(row);
      }
    }
    renderCheckItemOptions(entries);
  }

  // Purchases at different prices are shown as separate rows (never
  // averaged together) - only ever merged when the price actually matches,
  // same as addLot() does for regular items. Sorted most-recent-first.
  function renderPointsLots() {
    const summaryEl = $('#flipr-points-summary');
    const listEl = $('#flipr-points-lots');
    if (!summaryEl || !listEl) return;

    if (!pointsLots.length) {
      summaryEl.textContent = '';
      listEl.innerHTML = '';
      const empty = document.createElement('div');
      empty.className = 'flipr-empty';
      empty.textContent = 'No points purchases logged yet.';
      listEl.appendChild(empty);
      return;
    }

    const totalQty = pointsLots.reduce((sum, p) => sum + Number(p.qty), 0);
    const totalSpent = pointsLots.reduce((sum, p) => sum + p.qty * p.unitCost, 0);
    summaryEl.textContent = `${totalQty.toLocaleString('en-US')} pts held \u00B7 ${money(totalSpent)} cost`;

    listEl.innerHTML = '';
    const sorted = [...pointsLots].sort((a, b) => b.ts - a.ts);
    for (const p of sorted) {
      const row = document.createElement('div');
      row.className = 'flipr-holding';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'flipr-holding-name';
      nameSpan.textContent = `${p.qty.toLocaleString('en-US')} pts`;

      const metaSpan = document.createElement('span');
      metaSpan.className = 'flipr-holding-meta';
      metaSpan.textContent = `${money(p.unitCost)}/pt \u00B7 ${money(p.qty * p.unitCost)}`;

      const delBtn = document.createElement('button');
      delBtn.className = 'flipr-x';
      delBtn.textContent = '\u2715';
      delBtn.title = 'Clear this price entry';
      delBtn.addEventListener('click', () => {
        clearPointsLot(p.unitCost);
        renderAll();
      });

      row.appendChild(nameSpan);
      row.appendChild(metaSpan);
      row.appendChild(delBtn);
      listEl.appendChild(row);
    }
    renderPointsCheckTierOptions();
  }

  // Points' own Sell Check, mirroring the Flip tab's - same profit-math
  // helpers, just against pointsLots instead of getDisplayEntries(), and
  // with no fee toggle (see the hint text next to it in the panel for why:
  // no confirmed Points Market sales tax the way Item Market has one).
  function renderPointsCheckTierOptions() {
    const select = $('#flipr-points-check-tier');
    if (!select) return;
    const prev = select.value;
    select.innerHTML = '';
    if (!pointsLots.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '(no points purchases logged)';
      select.appendChild(opt);
      select.disabled = true;
    } else {
      select.disabled = false;
      const sorted = [...pointsLots].sort((a, b) => b.ts - a.ts);
      for (const p of sorted) {
        const opt = document.createElement('option');
        opt.value = String(Math.round(p.unitCost));
        opt.textContent = `${p.qty.toLocaleString('en-US')} pts @ ${money(p.unitCost)}`;
        select.appendChild(opt);
      }
      if (prev && [...select.options].some((o) => o.value === prev)) select.value = prev;
    }
    renderPointsCheckResult();
  }

  function findPointsLotByUnitCost(unitCostStr) {
    const target = Number(unitCostStr);
    return pointsLots.find((p) => Math.round(p.unitCost) === target) || null;
  }

  function renderPointsCheckResult() {
    const resultBox = $('#flipr-points-check-result');
    if (!resultBox) return;
    const entry = findPointsLotByUnitCost($('#flipr-points-check-tier').value);
    // Text inputs + parseMoneyInput so "34k" / "1.5m" work (type=number rejected them).
    const price = parseMoneyInput($('#flipr-points-check-price').value);
    const qty = Math.floor(parseMoneyInput($('#flipr-points-check-qty').value)) || 1;
    resultBox.innerHTML = '';
    if (!entry || !(price >= 0)) return;

    const profit = profitTotal(price, entry.unitCost, 0, qty);
    const isProfit = profit >= 0;

    const box = document.createElement('div');
    box.className = 'flipr-result ' + (isProfit ? 'flipr-profit' : 'flipr-loss');
    const verdict = document.createElement('div');
    verdict.className = 'flipr-verdict';
    verdict.textContent = `${isProfit ? 'PROFIT' : 'LOSS'} of ${money(Math.abs(profit))}${pctOfCost(profit, entry.unitCost * qty)}`;
    const detail = document.createElement('div');
    detail.textContent = `Cost ${money(entry.unitCost)}/pt \u00B7 sell ${money(price)}/pt`;
    box.appendChild(verdict);
    box.appendChild(detail);
    resultBox.appendChild(box);
  }

  // Reuses the entries renderHoldings() already computed instead of calling
  // getDisplayEntries() again, since it's always invoked right after.
  function renderCheckItemOptions(entries) {
    const select = $('#flipr-check-item');
    const prev = select.value;
    select.innerHTML = '';
    if (!entries.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '(no purchases logged)';
      select.appendChild(opt);
      select.disabled = true;
    } else {
      select.disabled = false;
      for (const entry of entries) {
        const opt = document.createElement('option');
        opt.value = entry.id;
        opt.textContent = `${entry.itemName} (\u00D7${entry.qty} @ ${money(entry.unitCost)})${formatStats(entry.stats)}`;
        select.appendChild(opt);
      }
      if (prev && [...select.options].some((o) => o.value === prev)) select.value = prev;
    }
    renderSellCheckResult();
  }

  function renderSellCheckResult() {
    const resultBox = $('#flipr-check-result');
    const entry = findEntryById($('#flipr-check-item').value);
    // Text inputs + parseMoneyInput so "15k" / "1.5m" work (type=number rejected them).
    const price = parseMoneyInput($('#flipr-check-price').value);
    const qty = Math.floor(parseMoneyInput($('#flipr-check-qty').value)) || 1;
    resultBox.innerHTML = '';
    if (!entry || !(price >= 0)) return;

    const fee = currentFee();
    const net = netProceedsPerUnit(price, fee);
    const profit = profitTotal(price, entry.unitCost, fee, qty);
    const be = breakeven(entry.unitCost, fee);
    const isProfit = profit >= 0;

    const box = document.createElement('div');
    box.className = 'flipr-result ' + (isProfit ? 'flipr-profit' : 'flipr-loss');
    const verdict = document.createElement('div');
    verdict.className = 'flipr-verdict';
    verdict.textContent = `${isProfit ? 'PROFIT' : 'LOSS'} of ${money(Math.abs(profit))}${pctOfCost(profit, entry.unitCost * qty)}`;
    const detail = document.createElement('div');
    detail.textContent = `Cost ${money(entry.unitCost)}/unit \u00B7 net ${money(net)}/unit after fee \u00B7 breakeven ${money(be)}`;
    box.appendChild(verdict);
    box.appendChild(detail);
    resultBox.appendChild(box);
  }

  $('#flipr-check-item').addEventListener('change', () => {
    const entry = findEntryById($('#flipr-check-item').value);
    if (entry) $('#flipr-check-qty').value = entry.qty; // default to "sell all of this batch", still editable
    renderSellCheckResult();
  });
  $('#flipr-check-price').addEventListener('input', renderSellCheckResult);
  $('#flipr-check-qty').addEventListener('input', renderSellCheckResult);

  // Scrolling over the closed dropdown cycles the selection like a spinner,
  // so picking a lot out of a long holdings list doesn't require opening it.
  function wheelCycleSelect(e) {
    const select = e.currentTarget;
    if (select.disabled || select.options.length < 2) return;
    const dir = e.deltaY > 0 ? 1 : -1;
    const next = select.selectedIndex + dir;
    if (next < 0 || next >= select.options.length) return; // at either end the page scrolls
    e.preventDefault();
    select.selectedIndex = next;
    select.dispatchEvent(new Event('change'));
  }
  $('#flipr-check-item').addEventListener('wheel', wheelCycleSelect, { passive: false });

  $('#flipr-points-check-tier').addEventListener('change', () => {
    const entry = findPointsLotByUnitCost($('#flipr-points-check-tier').value);
    if (entry) $('#flipr-points-check-qty').value = entry.qty; // default to "sell all of this batch", still editable
    renderPointsCheckResult();
  });
  $('#flipr-points-check-price').addEventListener('input', renderPointsCheckResult);
  $('#flipr-points-check-qty').addEventListener('input', renderPointsCheckResult);
  $('#flipr-points-check-tier').addEventListener('wheel', wheelCycleSelect, { passive: false });

  $('#flipr-reset-btn').addEventListener('click', () => {
    const cloudOn = CloudSync.enabled() && CloudSync.signedIn();
    const msg = cloudOn
      ? 'Clear all FLIPR purchase and sales history? This also empties your cloud backup and clears your other synced devices. This cannot be undone.'
      : 'Clear all FLIPR purchase and sales history? This cannot be undone.';
    if (!confirm(msg)) return;
    retireBackfill('reset');
    lots = [];
    saveLots(lots); // stored empty, not deleted: that is how a clear syncs
    resetPointsStats();
    clearSalesHistory();
    // The "Traded for Points / Used" ledger is history too, and its records point
    // at lots that no longer exist after this - clear it with everything else.
    disposals = [];
    saveDisposals(disposals);
    // The item-use reading anchors only Holdings that no longer exist after this.
    Store.del(INVENTORY_SNAPSHOT_KEY);
    // The processed-log-id ledger is deliberately KEPT, not cleared. The poll always
    // re-reads the last LOG_POLL_LOOKBACK_SECONDS of the log (since = min(watermark+1,
    // now-900)), so that ledger is the only thing that stops those entries being
    // re-imported after a reset - clearing it is what made recent buys/sells reappear.
    // The watermark is also moved to now so a reset after time away does not backfill
    // the whole gap.
    logState = { lastTimestamp: Math.floor(Date.now() / 1000) };
    saveLogState(logState);
    recentlyLoggedDomFingerprints.clear();
    saveTickets({ dom: {}, api: {} });
    // Debug-upload consent is a choice, not data - reset it too so a cleared
    // install never keeps silently uploading.
    Store.del(DEBUG_UPLOAD_KEY);
    { const cb = $('#flipr-debug-upload-auto'); if (cb) cb.checked = false; }
    { const cb = $('#flipr-debug-upload-full'); if (cb) cb.checked = false; }
    // If sync is on, wipe the cloud copy too so this reset is not silently
    // restored on the next load and the user's other devices clear as well.
    if (cloudOn) CloudSync.wipe().catch((e) => log('cloud wipe after reset failed', e));
    renderAll();
  });

  // Scoped to profit history only. Unlike Reset, this deliberately does NOT touch
  // the processed-log-id ledger, so already-counted sales are not re-imported by the
  // next poll's lookback - it just zeroes the profit numbers and the recent list.
  $('#flipr-clear-sales-btn').addEventListener('click', () => {
    if (!confirm('Clear ALL FLIPR profit history, including Profit by day and Profit by item? Holdings and purchases are kept.')) return;
    clearSalesHistory();
    retireBackfill('cleared');
    renderAll();
  });
  // Profits tab section order: ▲▼ on each header, saved per device.
  function applyProfitsOrder() {
    const tab = $('#flipr-tab-profits');
    const clearRow = $('#flipr-clear-row');
    const tail = clearRow && clearRow.closest('.flipr-section');
    if (!tab || !tail) return;
    for (const k of readProfitsOrder(settings.profitsOrder)) {
      const sec = tab.querySelector(`[data-profits-key="${k}"]`);
      if (sec) tab.insertBefore(sec, tail);
    }
  }
  function moveProfitsSection(key, dir) {
    // Step past hidden (empty) sections so one tap always visibly moves it.
    const order = readProfitsOrder(settings.profitsOrder);
    const shown = (k) => {
      const el = document.querySelector(`#flipr-tab-profits [data-profits-key="${k}"]`);
      return !!el && el.style.display !== 'none';
    };
    let i = order.indexOf(key);
    let j = i + dir;
    while (j >= 0 && j < order.length && !shown(order[j])) j += dir;
    if (i < 0 || j < 0 || j >= order.length) return;
    order.splice(i, 1);
    order.splice(j, 0, key);
    settings.profitsOrder = order;
    saveSettings(settings);
    applyProfitsOrder();
  }
  for (const sec of document.querySelectorAll('#flipr-tab-profits [data-profits-key]')) {
    const h4 = sec.querySelector('h4');
    if (!h4) continue;
    const key = sec.getAttribute('data-profits-key');
    const wrap = document.createElement('span');
    wrap.className = 'flipr-moves';
    for (const [dir, glyph, label] of [[-1, '\u25B2', 'Move this section up'], [1, '\u25BC', 'Move this section down']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'flipr-move';
      b.textContent = glyph;
      b.title = label;
      b.setAttribute('aria-label', label);
      b.addEventListener('click', (ev) => { ev.stopPropagation(); moveProfitsSection(key, dir); });
      wrap.appendChild(b);
    }
    h4.appendChild(wrap);
  }
  applyProfitsOrder();

  // Recent Sales filter: narrow by item name and page through matches. State is
  // ephemeral (resets on reload) and the input lives in the static template -
  // outside the rebuilt list - so an auto-logged sale re-rendering the list never
  // steals focus or wipes what is being typed.
  $('#flipr-sales-search').addEventListener('input', (e) => {
    salesQuery = e.target.value;
    salesShown = SALES_PAGE_SIZE; // a changed filter restarts at the first page
    renderProfits();
  });
  $('#flipr-sales-market').addEventListener('change', (e) => { salesMarket = e.target.value; salesShown = SALES_PAGE_SIZE; renderProfits(); });
  $('#flipr-sales-result').addEventListener('change', (e) => { salesResult = e.target.value; salesShown = SALES_PAGE_SIZE; renderProfits(); });
  $('#flipr-sales-sort').addEventListener('change', (e) => { salesSort = e.target.value; salesShown = SALES_PAGE_SIZE; renderProfits(); });
  $('#flipr-sales-export').addEventListener('click', () => {
    // Export exactly what the filters/sort leave on screen (salesExportRows is the
    // same array renderProfits just drew), read-only. Tab-separated, not comma: TSV
    // pastes straight into spreadsheet cells with no text-to-columns step. Numbers
    // stay raw (not money()-formatted) so cells remain numeric; times are ISO UTC,
    // which is Torn City Time and sorts lexicographically.
    const rows = salesExportRows;
    if (!rows.length) { showToast('No sales to export'); return; }
    const cols = ['Date (TCT)', 'Item', 'Qty', 'Market', 'Proceeds', 'Fee', 'Matched qty', 'Matched cost', 'Profit', 'Manual cost basis', 'Adjusted profit'];
    const clean = (v) => String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' ').trim();
    const tsDate = (ms) => { const d = new Date(ms); return isNaN(d.getTime()) ? '' : d.toISOString().replace('T', ' ').slice(0, 19); };
    const lines = [cols.join('\t')];
    for (const r of rows) {
      // Manual cost basis only applies to no-basis sales; blank cell otherwise.
      // Adjusted mirrors the on-screen row: proceeds - basis when a basis was
      // entered, else flip profit.
      const hasManual = r.matchedQty === 0 && Number.isFinite(Number(r.manualCost));
      const manual = hasManual ? Number(r.manualCost) : '';
      const adjusted = hasManual ? (r.proceeds - manual) : r.profit;
      lines.push([
        tsDate(r.ts), clean(r.itemName), r.qty, r.market, r.proceeds, r.fee,
        r.matchedQty, r.matchedCost, r.profit, manual, adjusted,
      ].join('\t'));
    }
    const tsv = lines.join('\n');
    const okMsg = `Copied ${rows.length.toLocaleString('en-US')} sale(s) - paste into a spreadsheet`;
    const fallback = () => {
      // Clipboard API blocked/absent (older PDA webviews): a hidden textarea +
      // execCommand('copy') still works under the click's user gesture.
      try {
        const ta = document.createElement('textarea');
        ta.value = tsv;
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        showToast(ok ? okMsg : 'Copy failed - try again');
      } catch (err) {
        showToast('Copy failed - try again');
      }
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(tsv).then(() => showToast(okMsg), fallback);
      } else {
        fallback();
      }
    } catch (err) {
      fallback();
    }
  });

  // Tap a Profits or Settings header to fold that section shut (player request).
  // Remembered per device in settings.closedSections. Profits keys are the reorder
  // keys; Settings sections are keyed by their header text.
  for (const sec of document.querySelectorAll('#flipr-tab-profits .flipr-section, #flipr-tab-settings .flipr-section')) {
    const h4 = sec.querySelector(':scope > h4');
    if (!h4) continue;
    const key = sec.getAttribute('data-profits-key') || 'set:' + h4.textContent.replace(/\?/g, '').trim().toLowerCase();
    const chev = document.createElement('span');
    chev.className = 'flipr-chev';
    h4.insertBefore(chev, h4.firstChild);
    sec.classList.add('flipr-foldable');
    const paint = () => {
      const closed = settings.closedSections.includes(key);
      sec.classList.toggle('flipr-sec-closed', closed);
      chev.textContent = closed ? '▸' : '▾';
      h4.setAttribute('aria-expanded', String(!closed));
    };
    h4.addEventListener('click', (ev) => {
      if (ev.target.closest('.flipr-q, .flipr-move')) return; // help and reorder keep their own job
      const list = settings.closedSections.filter((k) => k !== key);
      if (list.length === settings.closedSections.length) list.push(key);
      settings.closedSections = list;
      saveSettings(settings);
      paint();
    });
    paint();
  }

  $('#flipr-clear-recent-btn').addEventListener('click', () => {
    if (!confirm('Clear Realized Profit and Recent Sales? Profit by day, Profit by item and your holdings are kept.')) return;
    clearRecentSales();
    retireBackfill('cleared');
    renderAll();
  });

  // Reflects the shared settings (fee mode, holdings lump mode, instant-detection
  // toggle) onto the visible form controls. Used by the cross-tab settings
  // listener so this tab's panel shows the truth after another tab changes one of
  // them, instead of a stale radio/checkbox (currentFee() and getDisplayEntries()
  // read those controls/values directly, so they must be updated before re-render).
  function syncSettingsControls() {
    const feeRadio = panel.querySelector(`input[name="flipr-fee"][value="${settings.feeMode}"]`);
    if (feeRadio) feeRadio.checked = true;
    const lump = $('#flipr-holdings-lump');
    if (lump) lump.checked = settings.holdingsMode === 'lump';
    const scan = $('#flipr-scan-page-text');
    if (scan) scan.checked = settings.scanPageText;
    const tax = $('#flipr-market-tax');
    if (tax) tax.checked = settings.marketTaxHelper;
    const mq = $('#flipr-market-quality');
    if (mq) mq.checked = settings.marketQuality;
    const tt = $('#flipr-track-trades');
    if (tt) tt.checked = settings.trackTrades;
    const st = $('#flipr-show-toasts');
    if (st) st.checked = settings.showToasts !== false;
    const ib = $('#flipr-use-idb');
    if (ib) ib.checked = idbFlagOn();
    const dock = $('#flipr-launcher-dock');
    if (dock) dock.checked = settings.launcherMode === 'docked';
    const minBuy = $('#flipr-min-buy-price');
    if (minBuy && document.activeElement !== minBuy) minBuy.value = settings.minBuyPrice ? String(settings.minBuyPrice) : '';
  }

  // Realized-profit view: a summary block (the numbers RiotFrog asked for) plus a
  // capped list of recent sales. Reads salesData only - never recomputes from lots,
  // since each sale's profit was frozen at detection time (see recordSale).
  // Off-market disposals list on the Profits tab. Hidden when empty.
  // Paper profit on what is still in Holdings: Torn's catalog market value minus cost.
  // Display-only - never written to salesData.totals or lots.
  // shortcut: catalog market_value is up to 24h old and ignores weapon/armour rolls, so
  // rolled items are skipped; switch to live listings if a per-copy price is ever needed.
  function computeUnrealized(holdings, catalog) {
    const mvByName = new Map();
    const meta = catalog.meta || {};
    for (const [id, nm] of Object.entries(catalog.names || {})) {
      const m = meta[id] || {};
      const mv = Number(m.mv) || 0;
      // Weapons/armour by catalog type too: a lot logged without stats is still a rolled item.
      if (mv > 0 && !/^(melee|primary|secondary|defensive|armor)$/i.test(m.type || '')) mvByName.set(normalize(nm), mv);
    }
    const rows = [];
    const skipped = [];
    let cost = 0, value = 0;
    for (const h of holdings) {
      const mv = h.stats ? 0 : (mvByName.get(normalize(h.itemName)) || 0);
      // Unpriced is "not estimated", never $0 - a $0 value would show as a fake loss.
      if (!(mv > 0)) { skipped.push(h.itemName); continue; }
      const v = mv * h.qty;
      rows.push({ itemName: h.itemName, qty: h.qty, cost: h.totalCost, value: v, profit: v - h.totalCost });
      cost += h.totalCost;
      value += v;
    }
    rows.sort((a, b) => b.profit - a.profit);
    return { rows, skipped, cost, value, profit: value - cost, priced: Object.keys(meta).length > 0 };
  }

  function renderUnrealized() {
    const section = $('#flipr-unrealized-section');
    const summaryEl = $('#flipr-unrealized-summary');
    const listEl = $('#flipr-unrealized-list');
    if (!section || !summaryEl || !listEl) return;
    summaryEl.innerHTML = '';
    listEl.innerHTML = '';
    const u = computeUnrealized(getHoldings(), itemCatalog);
    if (!u.rows.length && !u.skipped.length) { section.style.display = 'none'; return; }
    section.style.display = '';
    const addMeta = (text, title) => {
      const div = document.createElement('div');
      div.className = 'flipr-holding-meta';
      div.textContent = text;
      if (title) div.title = title;
      summaryEl.appendChild(div);
    };
    if (!u.priced) {
      addMeta('Needs your API key to load Torn market values.');
      return;
    }
    const addRow = (parent, name, profit, title) => {
      const row = document.createElement('div');
      row.className = 'flipr-holding';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'flipr-holding-name';
      nameSpan.textContent = name;
      if (title) nameSpan.title = title;
      const val = document.createElement('span');
      val.className = 'flipr-holding-meta';
      val.style.color = profit >= 0 ? 'var(--flipr-pos, #6c6)' : 'var(--flipr-neg, #e66)';
      val.textContent = `${profit >= 0 ? '+' : ''}${money(profit)}`;
      row.appendChild(nameSpan);
      row.appendChild(val);
      parent.appendChild(row);
    };
    if (u.rows.length) {
      addRow(summaryEl, 'Unrealized profit', u.profit);
      addMeta(`${money(u.value)} market value vs ${money(u.cost)} cost across ${u.rows.length} holding(s)`);
    }
    if (u.skipped.length) {
      addMeta(`${u.skipped.length} holding(s) not estimated`,
        `No usable market value (weapons/armour, or Torn lists none): ${u.skipped.join(', ')}`);
    }
    for (const r of u.rows) {
      addRow(listEl, `${r.itemName} ×${r.qty.toLocaleString('en-US')}`, r.profit,
        `${r.itemName}: ${money(r.value)} market value vs ${money(r.cost)} cost`);
    }
  }

  function renderDisposals() {
    const section = $('#flipr-disposals-section');
    const summaryEl = $('#flipr-disposals-summary');
    const listEl = $('#flipr-disposals-list');
    if (!section || !summaryEl || !listEl) return;
    if (!disposals.length) {
      section.style.display = 'none';
      summaryEl.textContent = '';
      listEl.innerHTML = '';
      return;
    }
    section.style.display = '';
    const totalQty = disposals.reduce((s, d) => s + (Number(d.qty) || 0), 0);
    const totalCost = disposals.reduce((s, d) => s + (Number(d.cost) || 0), 0);
    const totalPoints = disposals.reduce((s, d) => s + (Number(d.pointsValue) || 0), 0);
    summaryEl.textContent = totalPoints > 0
      ? `${totalQty} item(s) · cost ${money(totalCost)} · ${totalPoints} points received`
      : `${totalQty} item(s) · cost ${money(totalCost)}`;

    listEl.innerHTML = '';
    for (const d of [...disposals].sort((a, b) => b.ts - a.ts)) {
      const row = document.createElement('div');
      row.className = 'flipr-holding';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'flipr-holding-name';
      // A museum record names the SET in d.itemName (e.g. "Plushie Set"), but the
      // items that actually left Holdings live in d.lots - surface them so the row
      // says what was consumed, e.g. "Plushie Set — Lion Plushie ×1". Manual
      // disposals keep the plain "Item ×qty" form (their lots ARE that item).
      if (d.kind === 'museum' && Array.isArray(d.lots) && d.lots.length) {
        const byItem = new Map();
        for (const l of d.lots) {
          const nm = String(l.itemName || '').trim() || 'item';
          byItem.set(nm, (byItem.get(nm) || 0) + (Number(l.qty) || 0));
        }
        const parts = [...byItem.entries()].map(([nm, q]) => `${nm} ×${q}`);
        nameSpan.textContent = `${d.itemName} — ${parts.join(', ')}`;
      } else {
        nameSpan.textContent = `${d.itemName} ×${d.qty}`;
      }
      const pts = Number(d.pointsValue) || 0;
      const basisMoved = d.pointsAdded
        ? (Number(d.pointsAdded.qty) || 0) * (Number(d.pointsAdded.unitCost) || 0)
        : 0;
      nameSpan.title = d.pointsAdded
        ? `Exchanged on ${new Date(d.ts).toLocaleString()}.\n`
          + `${money(basisMoved)} item cost moved onto ${pts} points in the Points tab - sell them there to see the profit/loss.`
        : `Traded in for points / used on ${new Date(d.ts).toLocaleString()}.\n`
          + `Cost ${money(d.cost)}, kept on record but not counted as a market sale.`;

      const metaSpan = document.createElement('span');
      metaSpan.className = 'flipr-holding-meta';
      if (d.pointsAdded) {
        // Converted to Points-tab holdings: the item cost moved onto those points, so
        // this row carries no cost here and all P&L for them lives on the Points tab.
        // Not click-to-edit - the points count is fixed by the exchange and tied to the
        // lot we created, so letting it be re-typed here would desync the two tabs.
        metaSpan.textContent = `→ ${pts} pts · cost moved to Points tab`;
        metaSpan.title = `${money(basisMoved)} cost basis is now on ${pts} points in the Points tab. Sell those points there to see the profit/loss.`;
      } else {
        metaSpan.style.cursor = 'pointer';
        metaSpan.textContent = pts > 0 ? `cost ${money(d.cost)} · ${pts} pts` : `cost ${money(d.cost)} · + points`;
        metaSpan.title = 'Click to note how many points you received (optional).';
        metaSpan.addEventListener('click', () => startDisposalPointsEdit(metaSpan, d));
      }

      const delBtn = document.createElement('button');
      delBtn.className = 'flipr-x';
      delBtn.textContent = '✕';
      delBtn.title = 'Undo - put this back into Holdings exactly as it was';
      delBtn.addEventListener('click', () => { removeDisposal(d.id); renderAll(); });

      row.appendChild(nameSpan);
      row.appendChild(metaSpan);
      row.appendChild(delBtn);
      listEl.appendChild(row);
    }
  }

  // Same inline-edit dance as startPriceEdit, for the optional "points received" figure.
  function startDisposalPointsEdit(metaSpan, d) {
    startInlineEdit(metaSpan, {
      value: (Number(d.pointsValue) || 0) ? String(Number(d.pointsValue)) : '',
      title: 'Points received - Enter to save, Escape to cancel',
    }, (val) => {
      const v = parseMoneyInput(val);
      setDisposalPoints(d.id, Number.isFinite(v) ? v : 0);
    }, renderDisposals);
  }

  // SET EXCHANGE VALUE -------------------------------------------------
  // "Is it worth assembling a full plushie/flower set and exchanging it at the museum
  // for points to sell?" Cost = one of every set member at ABROAD price (the user's own
  // recorded buy where held, else Torn's foreign-shop buy_price), NOT the Item Market.
  // Proceeds = the set's point reward x a hand-entered points sell price. The reward is
  // learned from the user's last real museum exchange (default 10 until one is seen).

  // The catalog items that make up a museum set, matched the SAME way the auto-detect
  // decides what a set consumed (museumSetMatcher) - so the value tool and the auto-mover
  // always agree on membership. Deliberately NOT "every item of type Flower/Plushie":
  // raw type pulls in rare, market-only flowers whose buy_price is in the hundreds of
  // millions (the $950M Flower Set bug) - items you never buy at a country shop, so they
  // don't belong in the "bought abroad from each country" basis the user wants priced.
  function catalogSetMembers(setName) {
    const matcher = museumSetMatcher(setName);
    if (!matcher) return [];
    const meta = itemCatalog.meta || {};
    const names = itemCatalog.names || {};
    const out = [];
    for (const [id, nm] of Object.entries(names)) {
      if (typeof nm === 'string' && matcher(nm)) {
        out.push({ id, name: nm, buy: Number((meta[id] || {}).buy) || 0 });
      }
    }
    return out;
  }

  // The point reward for a set, taken from the most recent real museum exchange of that
  // set (its pointsValue), or null if none seen yet.
  function learnedSetPayout(setName) {
    const key = normalize(setName);
    let best = null, bestTs = -1;
    for (const d of disposals) {
      if (d.kind !== 'museum' || normalize(d.itemName) !== key) continue;
      const ts = Number(d.ts) || 0;
      // Per SET: a multi-set exchange's pointsValue is the total. Records from before
      // `sets` was stored count as 1 set (their old behaviour).
      const pts = (Number(d.pointsValue) || 0) / Math.max(1, Number(d.sets) || 1);
      if (pts > 0 && ts >= bestTs) { bestTs = ts; best = pts; }
    }
    return best;
  }

  // Abroad foreign-shop stock from YATA's public travel feed
  // (https://yata.yt/api/v1/travel/export/). No API key - the same public feed TornTools
  // and Torn Oracle read; we do NOT touch Oracle's own token-gated server or its GPL code.
  // One cached GET (~10 min TTL) gives, per country, live stock + shop price for every
  // foreign-shop item - exactly the plushies, flowers and Xanax a trader buys abroad.
  // Used to (a) show where to buy each set member you still need and whether it's in stock,
  // (b) fill a set member's abroad price when Torn's item catalog hasn't cached a buy_price
  // yet, and (c) list Xanax's live per-country price/stock. Public/no-key, so it stays in
  // the safe channel (no third-party price feeds, no per-player calls). cloudRequest handles the transport
  // split (GM_xmlhttpRequest on desktop to dodge torn.com's CSP, PDA bridge on the app).
  const YATA_TRAVEL_URL = 'https://yata.yt/api/v1/travel/export/';
  const YATA_MAX_AGE_MS = 10 * 60 * 1000;
  const YATA_COUNTRY = {
    mex: 'Mexico', cay: 'Cayman', can: 'Canada', haw: 'Hawaii', uni: 'UK',
    arg: 'Argentina', swi: 'Switzerland', jap: 'Japan', chi: 'China', uae: 'UAE', sou: 'S. Africa',
  };
  let yataStock = { fetchedAt: 0, byName: {}, xanax: [] };
  let yataInflight = null;
  function ensureYataStock() {
    if (Date.now() - yataStock.fetchedAt < YATA_MAX_AGE_MS && Object.keys(yataStock.byName).length) {
      return Promise.resolve(yataStock);
    }
    if (yataInflight) return yataInflight;
    yataInflight = (async () => {
      try {
        const res = await cloudRequest('GET', YATA_TRAVEL_URL, {}, null);
        if (!res || res.status < 200 || res.status >= 300) return yataStock;
        const j = JSON.parse(res.text);
        const stocks = (j && j.stocks) || {};
        const byName = {};
        const xanax = [];
        const xk = normalize('Xanax');
        for (const [cc, c] of Object.entries(stocks)) {
          const list = (c && c.stocks) || [];
          for (const it of list) {
            if (!it || typeof it.name !== 'string') continue;
            const rec = { cc, country: YATA_COUNTRY[cc] || cc, qty: Number(it.quantity) || 0, cost: Number(it.cost) || 0 };
            const k = normalize(it.name);
            (byName[k] = byName[k] || []).push(rec);
            if (k === xk) xanax.push(rec);
          }
        }
        if (Object.keys(byName).length) {
          xanax.sort((a, b) => a.cost - b.cost);
          yataStock = { fetchedAt: Date.now(), byName, xanax };
        }
        return yataStock;
      } catch (e) {
        log('YATA travel fetch failed', e);
        return yataStock;
      } finally {
        yataInflight = null;
      }
    })();
    return yataInflight;
  }
  function yataEntries(name) { return yataStock.byName[normalize(name)] || []; }
  // Cheapest shop price for an item regardless of stock - the "abroad price" to cost a set.
  function yataCheapestCost(name) {
    let best = 0;
    for (const e of yataEntries(name)) if (e.cost > 0 && (best === 0 || e.cost < best)) best = e.cost;
    return best;
  }
  // Where to actually buy one now: cheapest country that has it IN stock, else cheapest at all.
  function yataBestSource(name) {
    const es = yataEntries(name);
    if (!es.length) return null;
    const inStock = es.filter((e) => e.qty > 0).sort((a, b) => a.cost - b.cost);
    if (inStock.length) return inStock[0];
    return es.slice().sort((a, b) => a.cost - b.cost)[0];
  }
  // Xanax's live per-country price + stock (its own block in the Sets tab).
  function renderAbroad() {
    const section = $('#flipr-abroad-section');
    const xl = $('#flipr-abroad-xanax');
    if (!section || !xl) return;
    const xs = (yataStock.xanax || []).slice().sort((a, b) => a.cost - b.cost);
    if (!xs.length) { section.style.display = 'none'; xl.innerHTML = ''; return; }
    section.style.display = '';
    xl.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'flipr-holding';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'flipr-holding-name';
    nameSpan.textContent = 'Xanax';
    const valSpan = document.createElement('span');
    valSpan.className = 'flipr-holding-meta';
    const cheapestInStock = xs.find((e) => e.qty > 0);
    if (cheapestInStock) {
      valSpan.style.color = 'var(--flipr-pos, #6c6)';
      valSpan.textContent = `${cheapestInStock.country} ${money(cheapestInStock.cost)}`;
      valSpan.title = 'Cheapest country with Xanax in stock right now.';
    } else {
      valSpan.style.color = 'var(--flipr-neg, #e66)';
      valSpan.textContent = 'none in stock';
      valSpan.title = 'No country currently has Xanax in stock.';
    }
    head.appendChild(nameSpan);
    head.appendChild(valSpan);
    xl.appendChild(head);
    for (const e of xs) {
      const d = document.createElement('div');
      d.className = 'flipr-holding-meta';
      if (e.qty > 0) {
        d.textContent = `${e.country} — ${e.qty.toLocaleString('en-US')} in stock @ ${money(e.cost)}`;
      } else {
        d.textContent = `${e.country} — out of stock @ ${money(e.cost)}`;
        d.style.opacity = '0.6';
      }
      xl.appendChild(d);
    }
  }

  function computeSetProfit(setName, pointsPrice) {
    const members = catalogSetMembers(setName);
    const heldByName = new Map();
    for (const h of getHoldings()) heldByName.set(normalize(h.itemName), h.avgCost);
    let setCost = 0, pricedMine = 0, pricedTorn = 0;
    const missing = [];
    for (const m of members) {
      const mine = heldByName.get(normalize(m.name));
      if (Number.isFinite(mine) && mine > 0) { setCost += mine; pricedMine++; }
      else if (m.buy > 0) { setCost += m.buy; pricedTorn++; }
      else {
        // Catalog has no cached buy_price yet - fall back to YATA's live shop price.
        const yc = yataCheapestCost(m.name);
        if (yc > 0) { setCost += yc; pricedTorn++; }
        else missing.push(m.name);
      }
    }
    const learned = learnedSetPayout(setName);
    const payout = learned != null ? learned : 10;
    const proceeds = payout * (Number(pointsPrice) || 0);
    return {
      memberCount: members.length, pricedMine, pricedTorn, missing,
      setCost, payout, payoutEst: learned == null, proceeds, profit: proceeds - setCost,
    };
  }

  // Live set-assembly tracker. Unlike computeSetProfit (which prices a
  // HYPOTHETICAL one-of-each set to answer "is it worth it?"), this reports what you have
  // ACTUALLY bought toward the set so far, read straight from Holdings (so it updates the
  // moment an abroad buy lands): how many distinct members you hold, how many COMPLETE
  // sets that makes (one of every member - the museum auto-detect consumes one of each
  // held member per set, so this is exactly how many it could convert), the real money
  // tied up in those members, a per-member qty/spend breakdown, and which members you
  // still hold none of. Pure derivation - no parallel ledger to drift from Holdings.
  function computeSetAssembly(setName) {
    const members = catalogSetMembers(setName);
    const holdByName = new Map();
    for (const h of getHoldings()) holdByName.set(normalize(h.itemName), h);
    let membersHeld = 0;
    let spentHeld = 0;
    let completeSets = members.length ? Infinity : 0;
    const held = [];
    const need = [];
    for (const m of members) {
      const h = holdByName.get(normalize(m.name));
      const q = h ? (Number(h.qty) || 0) : 0;
      if (q > 0) {
        membersHeld++;
        const spent = Number(h.totalCost) || 0;
        spentHeld += spent;
        held.push({ name: m.name, qty: q, spent });
      } else {
        need.push(m.name);
      }
      completeSets = Math.min(completeSets, q);
    }
    if (!Number.isFinite(completeSets)) completeSets = 0;
    return { memberCount: members.length, membersHeld, completeSets, spentHeld, held, need };
  }

  function renderSetProfit() {
    const section = $('#flipr-setprofit-section');
    const listEl = $('#flipr-setprofit-list');
    const priceInput = $('#flipr-setprofit-price');
    if (!section || !listEl) return;

    // Refresh YATA abroad stock (no key, ~10 min cache). Re-render once new data lands so
    // the Xanax block and per-member "buy abroad" lines fill in. The age gate + in-flight
    // guard mean a fresh cache returns instantly, so the re-render can't loop.
    const beforeYataTs = yataStock.fetchedAt;
    ensureYataStock().then((ys) => { if (ys && ys.fetchedAt !== beforeYataTs) renderSetProfit(); });
    renderAbroad();

    const SETS = [{ name: 'Plushie Set' }, { name: 'Flower Set' }];
    // Until the item catalog (with item types) has loaded there are no set members to
    // price - say why instead of leaving the whole tab blank.
    section.style.display = '';
    if (!SETS.some((s) => catalogSetMembers(s.name).length > 0)) {
      listEl.innerHTML = '';
      const note = document.createElement('div');
      note.className = 'flipr-holding-meta';
      note.textContent = 'Loads once FLIPR has the Torn item list. Add your API key in Settings, then reopen this tab.';
      listEl.appendChild(note);
      return;
    }

    const writePrice = () => {
      if (priceInput && document.activeElement !== priceInput) {
        const p = Number(settings.pointsSellPrice) || 0;
        priceInput.value = p ? String(p) : '';
      }
    };
    if (priceInput && priceInput.dataset.bound !== '1') {
      priceInput.dataset.bound = '1';
      const commit = () => {
        const v = parseMoneyInput(priceInput.value);
        settings.pointsSellPrice = Number.isFinite(v) ? Math.max(0, v) : 0;
        saveSettings(settings);
        renderSetProfit();
      };
      priceInput.addEventListener('change', commit);
      priceInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); priceInput.blur(); } });
    }
    writePrice();

    const pointsPrice = Number(settings.pointsSellPrice) || 0;
    listEl.innerHTML = '';
    for (const s of SETS) {
      const r = computeSetProfit(s.name, pointsPrice);
      if (!r.memberCount) continue;
      const asm = computeSetAssembly(s.name);

      const head = document.createElement('div');
      head.className = 'flipr-holding';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'flipr-holding-name';
      nameSpan.textContent = s.name;
      const valSpan = document.createElement('span');
      valSpan.className = 'flipr-holding-meta';
      if (pointsPrice > 0) {
        valSpan.style.color = r.profit >= 0 ? 'var(--flipr-pos, #6c6)' : 'var(--flipr-neg, #e66)';
        // Unknown member prices make the cost a lower bound, so the profit is an UPPER bound (<=).
        valSpan.textContent = `${r.missing.length ? '\u2264' : ''}${r.profit >= 0 ? '+' : ''}${money(r.profit)}`;
        valSpan.title = r.missing.length
          ? 'Net profit of a full-set exchange. Some member prices are unknown, so the real cost is higher and this is an upper bound.'
          : 'Net profit of a full-set exchange: points proceeds minus the abroad cost of one of every member.';
      } else {
        valSpan.textContent = 'enter price';
        valSpan.title = 'Enter a points sell price above to value a full-set exchange.';
      }
      head.appendChild(nameSpan);
      head.appendChild(valSpan);
      listEl.appendChild(head);

      const addMeta = (text, title) => {
        const d = document.createElement('div');
        d.className = 'flipr-holding-meta';
        d.textContent = text;
        if (title) d.title = title;
        listEl.appendChild(d);
      };

      // One assembly line — what you've actually bought. Per-member detail and the
      // still-to-buy list live in the tooltip so the panel stays short.
      const heldStr = asm.held.length
        ? asm.held.map((h) => `${h.name} ×${h.qty} (${money(h.spent)})`).join(', ')
        : 'none yet';
      const needStr = asm.need.length ? `\nStill to buy: ${asm.need.join(', ')}.` : '';
      const inStock = asm.spentHeld > 0 ? ` · ${money(asm.spentHeld)} spent` : '';
      addMeta(`${asm.membersHeld}/${asm.memberCount} members held · ${asm.completeSets} set(s) ready${inStock}`,
        `What you've bought toward this set, from Holdings. Held: ${heldStr}.${needStr}`);

      // Where to buy the members you still hold none of - cheapest in-stock country, live (YATA).
      if (asm.need.length && Object.keys(yataStock.byName).length) {
        let inStockN = 0, cheapestTotal = 0, allPriced = true;
        const parts = asm.need.map((nm) => {
          const src = yataBestSource(nm);
          if (!src) { allPriced = false; return `${nm}: no price`; }
          cheapestTotal += src.cost;
          if (src.qty > 0) { inStockN += 1; return `${nm}: ${src.country} ${src.qty.toLocaleString('en-US')} @ ${money(src.cost)}`; }
          return `${nm}: none in stock (${src.country} @ ${money(src.cost)})`;
        });
        const sum = cheapestTotal > 0 ? ` · one each ${allPriced ? '' : '≥'}${money(cheapestTotal)}` : '';
        addMeta(`Buy abroad — ${inStockN}/${asm.need.length} in stock${sum}`,
          `Cheapest country per member you still need, live (YATA). ${parts.join(' · ')}`);
      }

      // The money calc only once a price is entered — otherwise it's all zeros.
      if (pointsPrice > 0) {
        const ge = r.missing.length ? '≥' : '';
        const missNote = r.missing.length
          ? `${r.missing.length} member price(s) unknown, so cost is a lower bound: ${r.missing.slice(0, 8).join(', ')}${r.missing.length > 8 ? '…' : ''}. `
          : '';
        addMeta(`cost ${ge}${money(r.setCost)} · ${r.payout} pts${r.payoutEst ? ' (est.)' : ''} × ${money(pointsPrice)} = ${money(r.proceeds)}`,
          `${missNote}Cost = one of each member at abroad price (yours where held, else Torn's). ${r.payoutEst ? 'Points/set assumed 10 until a real exchange is seen.' : 'Points/set from your last exchange.'}`);
      }

      if (asm.completeSets > 0) {
        addMeta(`→ exchange ${asm.completeSets} set(s) now for ~${asm.completeSets * r.payout} pts`,
          'Points from exchanging every complete set you can assemble right now.');
      }
    }
  }

  // Per-item profit/loss (asked for by Traskki): which items made or lost the most,
  // and which pay best for the money they tie up (return = profit / spent). Reads the
  // permanent `salesData.items` ledger and folds in manual cost bases from the
  // still-present recent rows, the same display-only way renderDaily does. Only the
  // known-cost portion counts; items never sold with a known cost are left out and
  // counted in a footer line instead. Sort choice is per page view, not saved.
  let itemSort = 'profit'; // 'profit' | 'roi' | 'worst'
  function renderItems() {
    const section = $('#flipr-items-section');
    const listEl = $('#flipr-items-list');
    const sortEl = $('#flipr-items-sort');
    if (!section || !listEl || !sortEl) return;
    const items = itemLedger();

    const adj = {};
    for (const r of (salesData.recent || [])) {
      if (r.matchedQty > 0) continue;
      const c = Number(r.manualCost);
      if (!Number.isFinite(c)) continue;
      const name = String(r.itemName || '').trim();
      const a = adj[name] || (adj[name] = { profit: 0, cost: 0, proceeds: 0, qty: 0 });
      const p = Number(r.proceeds) || 0;
      a.profit += p - c;
      a.cost += c;
      a.proceeds += p;
      a.qty += Number(r.qty) || 0;
    }

    const rows = [];
    let noCost = 0, since = null;
    for (const name of Object.keys(items)) {
      const b = items[name];
      const a = adj[name] || { profit: 0, cost: 0, proceeds: 0, qty: 0 };
      if (Number.isFinite(b.firstTs) && b.firstTs > 0) since = since == null ? b.firstTs : Math.min(since, b.firstTs);
      const knownQty = (Number(b.mQty) || 0) + a.qty;
      if (!(knownQty > 0)) { noCost += 1; continue; }
      const spent = (Number(b.mCost) || 0) + a.cost;
      const profit = (Number(b.profit) || 0) + a.profit;
      rows.push({
        name,
        profit,
        spent,
        sold: (Number(b.mProceeds) || 0) + a.proceeds,
        knownQty,
        qty: Number(b.qty) || 0,
        count: Number(b.count) || 0,
        fee: Number(b.fee) || 0,
        roi: spent > 0 ? profit / spent : null,
      });
    }
    if (!rows.length && !noCost) { section.style.display = 'none'; listEl.innerHTML = ''; sortEl.innerHTML = ''; return; }
    section.style.display = '';

    if (itemSort === 'roi') {
      // Items with no spend (a 0 cost basis) have no meaningful return: sort them last.
      rows.sort((x, y) => (x.roi == null) - (y.roi == null) || (y.roi || 0) - (x.roi || 0) || y.profit - x.profit);
    } else if (itemSort === 'worst') {
      rows.sort((x, y) => x.profit - y.profit);
    } else {
      rows.sort((x, y) => y.profit - x.profit);
    }

    sortEl.innerHTML = '';
    sortEl.appendChild(document.createTextNode('Sort: '));
    for (const [key, label] of [['profit', 'Profit'], ['roi', 'Return'], ['worst', 'Losses']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'flipr-sortlink' + (itemSort === key ? ' flipr-on' : '');
      b.textContent = label;
      b.addEventListener('click', () => { itemSort = key; renderItems(); });
      sortEl.appendChild(b);
    }

    const pct = (r) => {
      if (r == null) return '';
      const v = r * 100;
      return `${v >= 0 ? '+' : ''}${Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(1)}%`;
    };
    const DOT = String.fromCharCode(0xB7);
    listEl.innerHTML = '';
    const shown = rows.slice(0, ITEM_ROWS_SHOWN);
    for (const r of shown) {
      const row = document.createElement('div');
      row.className = 'flipr-holding';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'flipr-holding-name';
      nameSpan.textContent = r.name;
      const metaSpan = document.createElement('span');
      metaSpan.className = 'flipr-holding-meta';
      metaSpan.style.color = r.profit >= 0 ? 'var(--flipr-pos, #6c6)' : 'var(--flipr-neg, #e66)';
      const ret = pct(r.roi);
      metaSpan.textContent = `${r.profit >= 0 ? '+' : ''}${money(r.profit)}${ret ? ` ${DOT} ${ret}` : ''}`;
      const parts = [
        `${r.name}: ${r.profit >= 0 ? '+' : ''}${money(r.profit)}${ret ? ` (${ret} return)` : ''}`,
        `Spent ${money(r.spent)}, sold for ${money(r.sold)} after tax (${r.knownQty.toLocaleString('en-US')} item(s))`,
        `${r.count.toLocaleString('en-US')} sale(s)${r.fee > 0 ? `, ${money(r.fee)} tax paid` : ''}`,
      ];
      const untracked = r.qty - r.knownQty;
      if (untracked > 0) parts.push(`${untracked.toLocaleString('en-US')} more sold with no recorded cost (not counted)`);
      nameSpan.title = parts.join('\n');
      metaSpan.title = nameSpan.title;
      row.appendChild(nameSpan);
      row.appendChild(metaSpan);
      listEl.appendChild(row);
    }
    const foot = [];
    if (rows.length > shown.length) foot.push(`+${rows.length - shown.length} more item(s)`);
    if (noCost > 0) foot.push(`${noCost.toLocaleString('en-US')} item(s) sold only with no recorded cost, not shown`);
    if (since) foot.push(`Counted from ${new Date(since).toLocaleDateString()}`);
    for (const text of foot) {
      const div = document.createElement('div');
      div.className = 'flipr-holding-meta';
      div.textContent = text;
      listEl.appendChild(div);
    }
  }

  // Per-day profit/loss breakdown so a user can compare day to day.
  // Reads the permanent `salesData.daily` ledger (never trimmed), folds in manual
  // cost bases the same way the headline does (display-derived, from the still-present
  // recent rows, so recent days match the headline), and highlights the best/worst day.
  function renderDaily() {
    const section = $('#flipr-daily-section');
    const listEl = $('#flipr-daily-list');
    if (!section || !listEl) return;
    const daily = salesData.daily || {};
    const keys = Object.keys(daily);
    if (!keys.length) { section.style.display = 'none'; listEl.innerHTML = ''; return; }

    // Manual-basis adjustments bucketed by day (a no-basis sale given a cost basis
    // counts its proceeds-minus-basis as that day's profit - mirrors renderProfits).
    const adj = {};
    for (const r of (salesData.recent || [])) {
      if (r.matchedQty > 0) continue;
      const c = Number(r.manualCost);
      if (!Number.isFinite(c)) continue;
      const dk = dayKeyOf(r.ts);
      adj[dk] = (adj[dk] || 0) + ((Number(r.proceeds) || 0) - c);
    }

    const rows = keys.map((k) => {
      const d = daily[k];
      return {
        key: k,
        profit: (Number(d.profit) || 0) + (adj[k] || 0),
        proceeds: Number(d.proceeds) || 0,
        fee: Number(d.fee) || 0,
        count: Number(d.count) || 0,
      };
    }).sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0)); // newest first

    // Best/worst across ALL tracked days, not just the drawn window.
    let best = rows[0], worst = rows[0];
    for (const r of rows) {
      if (r.profit > best.profit) best = r;
      if (r.profit < worst.profit) worst = r;
    }
    const markable = rows.length > 1 && best.profit !== worst.profit;

    section.style.display = '';
    listEl.innerHTML = '';
    const shown = rows.slice(0, DAILY_ROWS_SHOWN);
    for (const r of shown) {
      const row = document.createElement('div');
      row.className = 'flipr-holding';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'flipr-holding-name';
      const dt = new Date(r.key + 'T00:00:00');
      const label = isNaN(dt.getTime())
        ? r.key
        : dt.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
      let tag = '';
      if (markable && r.key === best.key) tag = ' ★';
      else if (markable && r.key === worst.key) tag = ' ⚠';
      nameSpan.textContent = label + tag;

      const metaSpan = document.createElement('span');
      metaSpan.className = 'flipr-holding-meta';
      metaSpan.style.color = r.profit >= 0 ? 'var(--flipr-pos, #6c6)' : 'var(--flipr-neg, #e66)';
      metaSpan.textContent = `${r.profit >= 0 ? '+' : ''}${money(r.profit)}`;

      const feeStr = r.fee > 0 ? ` · ${money(r.fee)} tax` : '';
      const detail = `${label} · ${r.profit >= 0 ? '+' : ''}${money(r.profit)} · ${r.count} sale(s) · ${money(r.proceeds)} sold${feeStr}`;
      nameSpan.title = detail;
      metaSpan.title = detail;

      row.appendChild(nameSpan);
      row.appendChild(metaSpan);
      listEl.appendChild(row);
    }
    if (rows.length > shown.length) {
      const more = document.createElement('div');
      more.className = 'flipr-holding-meta';
      more.textContent = `+${rows.length - shown.length} earlier day(s) tracked`;
      listEl.appendChild(more);
    }
  }

  function renderProfits() {
    // Off-market disposals and the set-exchange tool render independently of sales
    // history (you can hold/consume items without ever logging a sale), so these run
    // before the no-sales return below.
    renderUnrealized();
    renderDisposals();
    renderDaily();
    renderItems();
    const summaryEl = $('#flipr-profits-summary');
    const listEl = $('#flipr-sales-list');
    if (!summaryEl || !listEl) return;
    const t = salesData.totals;

    summaryEl.innerHTML = '';
    if (!t.salesCount) {
      const empty = document.createElement('div');
      empty.className = 'flipr-empty';
      empty.textContent = 'No sales logged yet.';
      summaryEl.appendChild(empty);
      listEl.innerHTML = '';
      const moreEl = $('#flipr-sales-more');
      if (moreEl) moreEl.innerHTML = '';
      const filtEl = $('#flipr-sales-filter-summary');
      if (filtEl) { filtEl.style.display = 'none'; filtEl.textContent = ''; }
      salesExportRows = []; // nothing to export once history is empty/cleared
      return;
    }

    // Hand-entered cost bases roll into the headline the SAME way they already roll
    // into each row (the adjProfit below): the frozen lifetime totals stay untouched
    // (see recordSale - that invariant is deliberate), but the DISPLAYED realized
    // profit, and the known/no-cost split further down, treat each no-basis sale that
    // now carries a manual basis as a known-cost sale: its (proceeds - basis) is added
    // to profit and its proceeds/qty move out of the untracked bucket. manualQty <=
    // t.untrackedQty always: a sale eligible for a manual basis has matchedQty 0, so
    // its whole qty landed in untracked at record time, and dropping it from `recent`
    // (cleanup) also reverses that total.
    // Start from the hand-entered bases whose rows have already aged out of `recent`
    // (foldDroppedSales parked their headline share in salesData.manualAdj); then add
    // the rows still in the list. Counted once: a trimmed row is no longer in `recent`.
    const droppedAdj = salesData.manualAdj || {};
    let manualProfit = Number(droppedAdj.profit) || 0, manualProceeds = Number(droppedAdj.proceeds) || 0, manualQty = Number(droppedAdj.qty) || 0;
    for (const r of (salesData.recent || [])) {
      if (r.matchedQty > 0) continue;
      const c = Number(r.manualCost);
      if (!Number.isFinite(c)) continue;
      const p = Number(r.proceeds) || 0;
      manualProfit += p - c;
      manualProceeds += p;
      manualQty += Number(r.qty) || 0;
    }
    const shownRealized = t.realizedProfit + manualProfit;

    // Headline realized profit - the one number the feature exists for.
    const profitRow = document.createElement('div');
    profitRow.className = 'flipr-holding';
    const profitName = document.createElement('span');
    profitName.className = 'flipr-holding-name';
    profitName.textContent = 'Realized profit';
    if (manualProfit !== 0) {
      profitName.title =
        `Includes ${money(manualProfit)} from no-basis sales you gave a cost basis.\n`
        + `Flip-matched profit alone is ${money(t.realizedProfit)}.`;
    }
    const profitVal = document.createElement('span');
    profitVal.className = 'flipr-holding-meta';
    profitVal.style.color = shownRealized >= 0 ? 'var(--flipr-pos, #6c6)' : 'var(--flipr-neg, #e66)';
    profitVal.textContent = `${shownRealized >= 0 ? '+' : ''}${money(shownRealized)}`;
    profitRow.appendChild(profitName);
    profitRow.appendChild(profitVal);
    summaryEl.appendChild(profitRow);

    // Supporting context lines. `since` uses firstTs so it reads as a real window.
    // A hand-entered basis counts as a known cost here too, so the same sales that
    // joined the headline above move from the no-cost bucket into the known-cost one
    // (both figures derived for display; the frozen totals keep their raw split).
    const since = t.firstTs ? new Date(t.firstTs).toLocaleDateString() : '';
    const knownProceeds = t.matchedProceeds + manualProceeds;
    const knownQty = t.matchedQty + manualQty;
    const noCostProceeds = t.untrackedProceeds - manualProceeds;
    const noCostQty = t.untrackedQty - manualQty;
    const lines = [
      `${money(knownProceeds)} sold with known cost across ${knownQty.toLocaleString('en-US')} item(s)`,
    ];
    // Overall profit % on the known-cost sales (player request). Cost = flip-matched
    // cost + hand-entered bases; proceeds are net of tax, so this is the real margin.
    const knownCost = (Number(t.matchedCost) || 0) + (manualProceeds - manualProfit);
    if (knownCost > 0 && knownProceeds > 0) {
      const onCost = (shownRealized / knownCost) * 100;
      const ofSale = (shownRealized / knownProceeds) * 100;
      const pct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
      lines.push(`${pct(onCost)} return on cost (${pct(ofSale)} margin of sale price)`);
    }
    if (noCostQty > 0) {
      lines.push(`${money(noCostProceeds)} from ${noCostQty.toLocaleString('en-US')} item(s) with no recorded cost`);
    }
    if (t.feePaid > 0) {
      lines.push(`${money(t.feePaid)} paid in Item Market tax (bazaar selling avoids this)`);
    }
    lines.push(`${t.salesCount.toLocaleString('en-US')} sale(s)${since ? ` since ${since}` : ''}`);
    for (const text of lines) {
      const div = document.createElement('div');
      div.className = 'flipr-holding-meta';
      div.textContent = text;
      summaryEl.appendChild(div);
    }

    // Recent sales, filtered by item name / market / result, then sorted.
    listEl.innerHTML = '';
    const q = salesQuery.trim().toLowerCase();
    const DOT = String.fromCharCode(0xB7);
    const POS = 'var(--flipr-pos, #6c6)', NEG = 'var(--flipr-neg, #e66)';
    // Adjusted profit a row shows: flip profit, and on a no-basis sale any
    // hand-entered cost basis as proceeds - cost. Display-only: the frozen
    // lifetime totals never include it.
    const manualAdj = (r) => {
      if (r.matchedQty > 0) return 0;
      const c = Number(r.manualCost);
      return Number.isFinite(c) ? (Number(r.proceeds) || 0) - c : 0;
    };
    const adj = (r) => r.profit + manualAdj(r);
    const matches = salesData.recent.filter((r) => {
      if (q && !String(r.itemName || '').toLowerCase().includes(q)) return false;
      if (salesMarket !== 'all' && r.market !== salesMarket) return false;
      // Profit / loss / no basis partition the list, so nothing hides from all three.
      if (salesResult === 'profit' && !(r.matchedQty > 0 && adj(r) >= 0)) return false;
      if (salesResult === 'loss' && !(r.matchedQty > 0 && adj(r) < 0)) return false;
      if (salesResult === 'nobasis' && r.matchedQty > 0) return false;
      return true;
    });
    matches.sort((a, b) => {
      if (salesSort === 'oldest') return a.ts - b.ts;
      if (salesSort === 'profit') return adj(b) - adj(a);
      if (salesSort === 'loss') return adj(a) - adj(b);
      return b.ts - a.ts; // newest (default)
    });
    salesExportRows = matches; // snapshot exactly the view on screen, for the Export button

    // Filtered P&L line whenever a narrowing filter is on (sort alone is not a filter).
    const filtering = !!q || salesMarket !== 'all' || salesResult !== 'all';
    const filtEl = $('#flipr-sales-filter-summary');
    if (filtEl) {
      if (filtering) {
        const net = matches.reduce((sum, r) => sum + adj(r), 0);
        filtEl.style.display = '';
        filtEl.style.color = net >= 0 ? POS : NEG;
        filtEl.textContent = `${matches.length.toLocaleString('en-US')} sale(s) matching ${DOT} net ${net >= 0 ? '+' : ''}${money(net)}`;
      } else {
        filtEl.style.display = 'none';
        filtEl.textContent = '';
      }
    }

    // Draw a page at a time: rendering hundreds of rows was the main cause of the
    // panel getting slow. "Show more" pages through the rest on demand.
    const page = matches.slice(0, salesShown);
    for (const rec of page) {
      const row = document.createElement('div');
      row.className = 'flipr-holding';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'flipr-holding-name';

      const metaSpan = document.createElement('span');
      metaSpan.className = 'flipr-holding-meta';
      let metaText;
      const noBasis = rec.matchedQty === 0;
      const manualCost = noBasis ? Number(rec.manualCost) : NaN;
      const hasManualCost = Number.isFinite(manualCost);
      const adjProfit = adj(rec);
      if (noBasis) {
        metaSpan.style.cursor = 'pointer';
        metaSpan.title = 'Click to set what this cost you';
        metaSpan.addEventListener('click', () => startManualCostEdit(metaSpan, rec));
      }
      if (rec.matchedQty > 0) {
        const sign = adjProfit >= 0 ? '+' : '';
        metaSpan.style.color = adjProfit >= 0 ? POS : NEG;
        const partial = rec.matchedQty < rec.qty ? ` (${rec.matchedQty}/${rec.qty})` : '';
        metaText = `${sign}${money(adjProfit)}${partial}`
          + formatStats(rec.stats);
      } else if (hasManualCost) {
        const sign = adjProfit >= 0 ? '+' : '';
        metaSpan.style.color = adjProfit >= 0 ? POS : NEG;
        metaText = `${sign}${money(adjProfit)} ${DOT} basis ${money(manualCost)}`
          + formatStats(rec.stats);
      } else {
        metaText = `${money(rec.proceeds)} ${DOT} no basis`;
      }
      metaSpan.textContent = metaText;

      nameSpan.textContent = `${rec.itemName} \u00D7${rec.qty}`;
      // Full untruncated detail on hover: the name column clips long names.
      nameSpan.title = `${rec.itemName} \u00D7${rec.qty} ${DOT} ${metaText}`;

      row.appendChild(nameSpan);
      row.appendChild(metaSpan);
      // Delete/reverse this sale (undo via toast).
      const delBtn = document.createElement('span');
      delBtn.className = 'flipr-sale-del';
      delBtn.textContent = '\u2715';
      delBtn.title = 'Delete this sale (returns the items to Holdings; undo from the toast)';
      delBtn.addEventListener('click', (e) => { e.stopPropagation(); reverseSale(rec); });
      row.appendChild(delBtn);
      listEl.appendChild(row);
    }

    // Pager footer: "Show more" while matches remain, or a note when a filter matches nothing.
    const moreEl = $('#flipr-sales-more');
    if (moreEl) {
      moreEl.innerHTML = '';
      if (matches.length > page.length) {
        const more = document.createElement('button');
        more.className = 'flipr-btn flipr-btn-block';
        more.textContent = `Show more (${page.length.toLocaleString('en-US')} of ${matches.length.toLocaleString('en-US')})`;
        more.addEventListener('click', () => {
          salesShown += SALES_PAGE_SIZE;
          renderProfits();
        });
        moreEl.appendChild(more);
      } else if (!matches.length && filtering) {
        const none = document.createElement('div');
        none.className = 'flipr-hint';
        none.textContent = 'No sales match that filter.';
        moreEl.appendChild(none);
      }
    }
  }

  // Renders ONLY the tab currently on screen, plus the always-visible status line.
  // Rebuilding every tab on every purchase/sale was pure waste - the Profits list can
  // be hundreds of rows, and rebuilding it while you are looking at the Flip tab is
  // work nobody sees. Switching tabs renders the newly shown one (see showFliprTab),
  // so what you look at is always current.
  function renderAll() {
    if (importQuiet) return;
    const tab = settings.activeTab;
    if (tab === 'main') renderHoldings();
    else if (tab === 'profits') renderProfits();
    else if (tab === 'points') renderPointsLots();
    else if (tab === 'sets') renderSetProfit();
    else {
      // Settings tab: nothing data-driven is on screen, but the Sell Check dropdown
      // on the Flip tab must stay in sync for when you switch back to it.
      renderCheckItemOptions(getDisplayEntries());
    }
    refreshStatusLine();
  }
  // Time the hot jobs (see PERF). Done once, here, before the first render.
  renderAll = Perf.wrap('renderAll', renderAll);
  renderHoldings = Perf.wrap('renderHoldings', renderHoldings);
  renderProfits = Perf.wrap('renderProfits', renderProfits);
  saveLots = Perf.wrap('saveLots', saveLots);
  pollLog = Perf.wrap('pollLog', pollLog);
  scanForPriceField = Perf.wrap('scanForPriceField', scanForPriceField);
  scanMutationsForPurchaseText = Perf.wrap('scanMutationsForPurchaseText', scanMutationsForPurchaseText);
  scanTradeLog = Perf.wrap('scanTradeLog', scanTradeLog);
  annotateTradePage = Perf.wrap('annotateTradePage', annotateTradePage);
  cloudBuildSnapshot = Perf.wrap('cloudBuildSnapshot', cloudBuildSnapshot);
  cloudApplySnapshot = Perf.wrap('cloudApplySnapshot', cloudApplySnapshot);
  cloudMergeSnapshots = Perf.wrap('cloudMergeSnapshots', cloudMergeSnapshots);
  cloudSyncNow = Perf.wrap('cloudSyncNow', cloudSyncNow);
  migrateLegacyPointsLots();
  seedSellBench();
  migrateMuseumDisposalsToPoints();
  mergeIdenticalLots();
  migratePollutedLotNames();
  renderAll();

  ////////////////////////////////////////////////////////////////////////////
  ////  TOAST (auto-log confirmation with undo)
  ////////////////////////////////////////////////////////////////////////////

  // Cut down from the original 10s - a purchase toast fires constantly while
  // actively flipping, and previously the only way to get rid of one early
  // was to wait out the full timer (or click Undo, which isn't what you want
  // most of the time). Now paired with click-to-dismiss below, so this is
  // just the fallback for whenever it isn't clicked away first.
  const TOAST_AUTO_DISMISS_MS = 5000;

  // force: always show (the storage-full warning), even with pop-ups off or during a
  // quiet backfill. Every other toast honours Settings > Show pop-up notifications.
  function showToast(text, onUndo, force) {
    if (!force) {
      if (importQuiet) return;
      // During very early boot (a storage failure before settings loaded) this can
      // still be in its TDZ; a toast must never break the caller.
      try { if (settings.showToasts === false) return; } catch (e) { /* settings not ready */ }
    }
    const toast = document.createElement('div');
    toast.className = 'flipr-toast';
    const msg = document.createElement('div');
    msg.textContent = text;
    toast.appendChild(msg);
    if (onUndo) {
      const undoBtn = document.createElement('button');
      undoBtn.className = 'flipr-btn';
      undoBtn.addEventListener('click', (e) => {
        e.stopPropagation(); // Undo already dismisses the toast itself - don't also trigger the click-to-dismiss below
        onUndo();
        toast.remove();
        renderAll();
      });
      undoBtn.textContent = 'Undo';
      toast.appendChild(undoBtn);
    }
    // Clicking anywhere else on the toast dismisses it immediately, instead
    // of only ever going away via Undo or the auto-dismiss timer.
    const closeMark = document.createElement('span');
    closeMark.className = 'flipr-toast-close';
    closeMark.textContent = '\u00D7';
    closeMark.title = 'Dismiss';
    toast.appendChild(closeMark);
    toast.addEventListener('click', () => toast.remove());
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), TOAST_AUTO_DISMISS_MS);
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  AUTO-DETECT: purchases
  ////////////////////////////////////////////////////////////////////////////
  // Two detectors feed the same shared logger, so either one catching a
  // purchase is enough:
  // 1) Instant DOM-text read of Torn's own "You bought..." confirmation
  //    (live-verified exact wording) - fires the moment the confirmation
  //    appears on the page, no waiting.
  // 2) API log poll (needs a key entered in Settings, below) - polls the
  //    user's own /v2/user/log every 5s for "buy" entries under the
  //    "Item market"/"Bazaars" categories, reading each item's real cost
  //    straight from Torn. This is the reliable fallback if the DOM text
  //    ever changes, or a purchase happens somewhere the text scan misses.
  //    Item names are resolved from a cached id->name catalog fetched once
  //    a day from Torn's public item list.
  //
  // No key entered -> only the instant DOM-text path runs; the API poller
  // simply never starts. Every auto-logged purchase shows a toast with a
  // 5-second Undo, so a wrong match is cheap to fix even with no manual
  // entry form to fall back on.

  // Dedupe model (rewritten in 1.2.0.37). The instant on-page (dom-text) scan is
  // the PRIMARY writer - it stores the moment a purchase confirmation appears, so
  // Holdings update instantly, and it works even for the many purchases the API
  // poll never fetches (a busy account's log is flooded with non-purchase entries
  // that race the poll watermark past a laggy purchase entry). The API poll is a
  // reliable-but-slow fallback for anything the on-page scan misses.
  //
  // The two paths reconcile through bidirectional tickets so the SAME real
  // purchase is stored exactly once no matter which path sees it first:
  //   - When the on-page scan stores a purchase it pushes a 'dom' ticket. When the
  //     API poll later processes that same purchase it consumes the 'dom' ticket
  //     and skips (does not store a duplicate).
  //   - When the API poll stores a purchase the on-page scan never caught, it
  //     pushes an 'api' ticket, which a later on-page sighting consumes and skips.
  // The 1.2.0.31-.35 version only had the first direction AND expired tickets after
  // 20s - shorter than Torn's points-log publish lag (~26s observed), so the late
  // API poll missed the ticket and stored a second copy (reported: points buys 2x).
  // Tickets now match on purchase time instead of expiring (see TICKET_MATCH_MS), and the second direction covers
  // the rarer "API stored first" case. Same-source repeats are handled separately:
  // dom re-render/echo bursts by recentlyLoggedDomFingerprints below, API re-polls
  // by the processedLogIds ledger (see processLogEntries).
  // A ticket holds the PURCHASE time (ms), not an expiry. The other path consumes it
  // only when its own purchase time is within TICKET_MATCH_MS, so a scan run hours
  // later (PDA manual mode, a hidden tab) still finds the ticket. A wall-clock expiry
  // used to drop it after 2.5 min and the late API entry stored a second lot.
  // The window also absorbs a PC clock that is a few minutes off Torn's.
  const TICKET_MATCH_MS = 15 * 60 * 1000;
  const TICKET_KEEP_MS = 7 * 24 * 60 * 60 * 1000; // longer than any poll catch-up gap

  function pruneTicketSide(side) {
    const cutoff = Date.now() - TICKET_KEEP_MS;
    for (const k of Object.keys(side)) {
      const kept = side[k].filter((at) => at > cutoff);
      if (kept.length) side[k] = kept;
      else delete side[k];
    }
  }

  // Push one ticket of `kind` ('dom' | 'api') for this fingerprint, bought at atMs.
  function pushTicket(kind, fingerprint, atMs) {
    const t = loadTickets();
    pruneTicketSide(t.dom);
    pruneTicketSide(t.api);
    const side = t[kind];
    (side[fingerprint] = side[fingerprint] || []).push(atMs);
    saveTickets(t);
  }

  // Consume the closest-in-time ticket of `kind` for this fingerprint bought within
  // TICKET_MATCH_MS of atMs. Returns true when it consumed one - meaning the OTHER
  // path already stored this exact purchase, so the caller must NOT store it again.
  function consumeTicket(kind, fingerprint, atMs) {
    const t = loadTickets();
    pruneTicketSide(t.dom);
    pruneTicketSide(t.api);
    const arr = t[kind][fingerprint] || [];
    let best = -1;
    for (let i = 0; i < arr.length; i++) {
      const d = Math.abs(arr[i] - atMs);
      if (d <= TICKET_MATCH_MS && (best < 0 || d < Math.abs(arr[best] - atMs))) best = i;
    }
    if (best < 0) { saveTickets(t); return false; }
    arr.splice(best, 1);
    if (!arr.length) delete t[kind][fingerprint];
    saveTickets(t);
    return true;
  }

  // One real purchase frequently produces SEVERAL "you bought..." sightings
  // on the page, in DIFFERENT wordings, from different DOM locations and/or
  // React re-renders - an instant inline swap, a separately-worded activity
  // echo, the same line re-rendered a beat later, etc. An earlier attempt
  // tried to model this as a strict "inline fires first, echoes follow"
  // sequence and consume one echo per inline; that assumption broke on the
  // Points Market, where the confirmation only ever matched the
  // activity-log wording (no inline), fired THREE times with nothing to
  // consume against, and tripled every points purchase (reported: 30x
  // points logged as 90x, i.e. exactly 3x, every time).
  //
  // This replaces that fragile dance with a simple, wording-agnostic rule:
  // once a given item/qty/price has been logged from the page, any further
  // dom-text sighting of that SAME fingerprint within a short window is
  // treated as a re-render/echo of the same purchase and dropped. It
  // doesn't matter how the duplicate is worded or where in the DOM it came
  // from. A genuine rapid rebuy of the exact same item at the exact same
  // unit price within the window is the one thing this can wrongly drop from
  // the instant path - but the API poll (authoritative, keyed off Torn's own
  // unique log-entry IDs) still records it a few seconds later for anyone
  // with an API key set, so nothing is actually lost there. Different price,
  // different qty, or a different item is a different fingerprint and is
  // never affected.
  const recentlyLoggedDomFingerprints = new Map(); // fingerprint -> expiry
  const DOM_FINGERPRINT_DEDUPE_MS = 4000;

  // In-memory only, on purpose: this window just collapses the burst of repeat
  // "you bought" sightings a single purchase fires within a few seconds (React
  // re-renders, differently-worded echoes) into one stored lot + one dom ticket. A
  // page reload clears the transient on-page confirmation too, so there is nothing
  // for it to guard against post-reload; the durable cross-reload/cross-tab
  // guarantee is the persisted tickets + processedLogIds.
  function pruneRecentDomFingerprints() {
    const now = Date.now();
    for (const [key, expiry] of recentlyLoggedDomFingerprints) {
      if (expiry <= now) recentlyLoggedDomFingerprints.delete(key);
    }
  }

  // atMs: when the purchase happened (the log entry's time on the API path; now for
  // an on-page sighting). Tickets are matched on it - see consumeTicket.
  function logPurchaseIfNew(itemName, qty, unitCost, source, stats, uid, seller, atMs) {
    // A DOM-captured name can carry the price ("Xanax at $748,361 each") when the
    // lazy name group swallowed the "$X each" that sits before the seller clause.
    // A lot stored under that name can NEVER match a sale - Torn logs the clean
    // name - so it would sit in Holdings forever with its old cost. Clean it here,
    // the one funnel every purchase path goes through.
    itemName = cleanParsedItemName(itemName);
    qty = Number(qty);
    unitCost = Number(unitCost);
    if (!itemName || !(qty > 0) || !(unitCost >= 0)) return;

    // Ignore cheap buys (player setting, default off). This gate sits before any
    // ticket is claimed or lot written, so BOTH paths - instant on-page and the API
    // log - skip it. The API path has already claimed the log-entry id upstream, so
    // the entry is not re-checked every poll. 0 = record everything.
    if (Number(settings.minBuyPrice) > 0 && unitCost < Number(settings.minBuyPrice)) {
      log('ignored cheap buy via', source, itemName, qty, unitCost);
      return;
    }

    const fingerprint = `${normalize(itemName)}|${qty}|${Math.round(qty * unitCost)}`;
    const isApiPollFallback = String(source || '').startsWith('api-log');
    const boughtAt = Number(atMs) || Date.now();

    if (isApiPollFallback) {
      // API poll (idempotent per log-entry id upstream in processLogEntries).
      // Reconcile against the instant on-page scan: if the page already stored this
      // purchase, consume its dom ticket and skip; otherwise store, and leave an
      // api ticket so a later on-page sighting of the same purchase defers to us.
      if (!importCutoffMs && consumeTicket('dom', fingerprint, boughtAt)) {
        log('duplicate suppressed (API poll re-saw a purchase the page already stored)', fingerprint);
        const key = String(source).slice('api-log:'.length);
        const isPoints = normalize(itemName) === 'points';
        const rows = isPoints ? pointsLots : lots;
        const row = [...rows].reverse().find((r) => Math.round(r.unitCost) === Math.round(unitCost) &&
          (isPoints || normalize(r.itemName) === normalize(itemName)));
        if (row) { stampLog(row, key); if (isPoints) savePointsStats(pointsLots); else saveLots(lots); }
        journalPairLog(fingerprint, boughtAt, key);
        // The DOM scan that stored it had no uid; the API does. Back-fill it so a
        // future sale can still match this copy exactly (see annotateLotUid).
        annotateLotUid(itemName, unitCost, uid);
        // Same for the seller: only the API entry carries it.
        annotateLotSeller(itemName, unitCost, seller);
        return;
      }
      if (!importCutoffMs) pushTicket('api', fingerprint, boughtAt);
    } else {
      // Instant on-page scan - the primary, instant writer. First collapse the
      // burst of repeat sightings one real purchase fires (React re-renders, echoes)
      // so only ONE lot and ONE dom ticket result.
      pruneRecentDomFingerprints();
      const dupExpiry = recentlyLoggedDomFingerprints.get(fingerprint);
      if (dupExpiry !== undefined && dupExpiry > Date.now()) {
        log('duplicate suppressed (same purchase re-rendered on page within echo window)', fingerprint);
        return;
      }
      recentlyLoggedDomFingerprints.set(fingerprint, Date.now() + DOM_FINGERPRINT_DEDUPE_MS);
      // Reconcile against the API poll: if the API already stored this purchase
      // (rare - it usually lags the page), consume its api ticket and skip;
      // otherwise store instantly and leave a dom ticket so the API poll defers to
      // us when it finally sees the entry, even a couple of minutes later.
      if (consumeTicket('api', fingerprint, boughtAt)) {
        log('duplicate suppressed (page re-saw a purchase the API poll already stored)', fingerprint);
        return;
      }
      pushTicket('dom', fingerprint, boughtAt);
    }

    // Points get spent, not resold like flip inventory - tracked as a
    // lifetime spend total instead of a Holdings row (see POINTS TRACKER
    // section above).
    const logKey = isApiPollFallback ? String(source).slice('api-log:'.length) : undefined;
    const event = { t: 'buy', key: logKey, kind: isApiPollFallback ? 'api' : 'dom', fp: fingerprint, at: boughtAt, q: qty };
    if (normalize(itemName) === 'points') {
      addPointsPurchase(qty, unitCost, logKey);
      journalEvent(Object.assign(event, { pt: Math.round(unitCost) }));
      log('auto-logged points purchase via', source, qty, unitCost);
      renderAll();
      showToast(`FLIPR logged: ${qty.toLocaleString('en-US')} points @ ${money(unitCost)}`, () => undoPointsPurchase(qty, unitCost));
      return;
    }

    // Weapons/armor show their stats only on the listing card, never in the
    // confirmation - so if none came through with this purchase, use what was
    // captured when the card's Buy was clicked (see captureWeaponStatsFromClick).
    stats = attachPendingWeaponStats(itemName, stats);
    const lotEntry = addLot(itemName, qty, unitCost, source, stats, uid, seller, boughtAt, logKey);
    if (lotEntry) {
      journalEvent(Object.assign(event, { lot: lotEntry.id, name: normalize(lotEntry.itemName),
        cost: Math.round(lotEntry.unitCost), statsKey: lotEntry.statsKey ?? null }));
      log('auto-logged purchase via', source, lotEntry);
      renderAll();
      // BREAK-EVEN GUARD: the toast is the last cheap moment to undo, so the verdict rides on it.
      const verdict = judgeBuyPrice(itemName, breakeven(unitCost, currentFee()));
      const warn = verdict && verdict.underwater
        ? ` \u00B7 ABOVE your ${money(verdict.bench.unit)} sell price by ${money(-verdict.marginPerUnit)}/unit`
        : '';
      showToast(`FLIPR logged: ${qty}\u00D7 ${itemName} @ ${money(unitCost)}${formatStats(lotEntry.stats)}${warn}`, () => undoLotQty(lotEntry.id, qty));
    }
  }

  // Instant path: Torn shows a "You bought..." confirmation right on the
  // page the moment a purchase completes, but the exact wording depends on
  // where the purchase happened - live-verified against real confirmations
  // (Activity Log entries), all ending "at $X each for a total of $Y":
  //   Points market: "You bought 30x points from Seller on the points
  //     market at $X each for a total of $Y"
  //   Bazaar:        "You bought a Bottle of Beer on Seller's bazaar at $X
  //     each for a total of $Y" (or "some Xanax ...", or "Nx ..." for
  //     qty>1 - the qty word depends on the item, not the market)
  //   Item market:   "You bought some Kerosene on the item market from
  //     Seller at $X each for a total of $Y" (or "Nx ..." for qty>1)
  // An earlier version used one loose pattern for all three, assuming a
  // single "You bought Nx Item from Seller for a total of $X" shape - that
  // was wrong on every count (qty word varies, "on the item market"/"'s
  // bazaar" sits between the item and the seller, points reverses the
  // seller/market order) and it was silently swallowing "on the item
  // market" into the item name instead of matching at all (confirmed via a
  // debug export showing "Bottle of Beer on the item market" as a literal
  // logged item name). A later version assumed bazaar always uses "a/an"
  // and item market always uses "some" - also wrong, since a real bazaar
  // confirmation ("You bought some Xanax on Brafy's bazaar...") showed
  // "some" is a per-item wording choice, not tied to the market. Both
  // patterns now accept "a"/"an"/"some"/"Nx" for the qty word. A further
  // real confirmation ("You bought a pair of Combat Boots on Melchizedek7's
  // bazaar...") showed a fourth qty wording for naturally-paired gear
  // (boots, gloves) - "a pair of" needs to be checked before the bare "a"
  // alternative below, or the lazy item-name capture would swallow "pair
  // of" into the name the same way "on the item market" once was. Matched
  // as three separate patterns instead of one catch-all so each only
  // matches its own wording. Unit cost is read directly from "$X each"
  // rather than derived from total/qty, since that's the exact figure Torn
  // shows.
  // Every money figure below is matched STRICTLY - proper thousands grouping
  // (\d{1,3}(?:,\d{3})*) and no digit/comma allowed right after. A loose [\d,]+
  // was the source of phantom duplicate lots at ~10x the real price (confirmed
  // via debug export): the DOM sometimes re-renders the confirmation banner
  // inside a WIDER node whose textContent glues the money to whatever digits
  // come next on the page ("total of $13,880" + a neighboring "1" ->
  // "$13,8801"), and the loose pattern swallowed the extra digit, producing a
  // "new" purchase at a garbage price (2x Diesel @ $69,400.50 from a real
  // $6,940 buy). Torn always renders money with proper thousands separators, so
  // a malformed group like "13,8801" can only be concatenation - the strict
  // pattern refuses to match it at all, the corrupted sighting falls through to
  // recentUnmatchedPurchaseTexts (diagnosable), and no lot is created. The real
  // purchase was already logged from the clean text, and if it ever isn't, the
  // API lookback stores it from the log instead.
  const PURCHASE_CONFIRMATION_POINTS_RE = /you bought\s+([\d,]+)\s*x\s+points\s+from\s+.+?\s+on the points market at\s*\$\s*(\d{1,3}(?:,\d{3})*)(?![\d,])\s*each/i;
  const PURCHASE_CONFIRMATION_BAZAAR_RE = /you bought\s+(?:a pair of|an?|some|([\d,]+)\s*x)\s+(.+?)\s+on\s+.+?'s bazaar at\s*\$\s*(\d{1,3}(?:,\d{3})*)(?![\d,])\s*each/i;
  const PURCHASE_CONFIRMATION_MARKET_RE = /you bought\s+(?:a pair of|an?|some|([\d,]+)\s*x)\s+(.+?)\s+on the item market from\s+.+?\s+at\s*\$\s*(\d{1,3}(?:,\d{3})*)(?![\d,])\s*each/i;
  // Confirmed via live screenshots: buying directly from the Points Market
  // page itself shows an inline confirmation that replaces the listing row
  // you clicked buy on - worded completely differently from the Activity
  // Log's "...from Seller on the points market..." phrasing above (no
  // seller name, no "x", "listed at" instead of "on the points market at"):
  // "You bought 60 points listed at $31,200 each for a total of
  // $1,872,000." This is the fast, on-page path (matches bazaar/item
  // market's speed) - checked first since it's the one that actually
  // fires the instant a purchase completes; the Activity Log wording above
  // is a secondary match for whenever that text shows up instead (e.g. the
  // header's history dropdown).
  const PURCHASE_CONFIRMATION_POINTS_INLINE_RE = /you bought\s+([\d,]+)\s+points?\s+listed at\s*\$\s*(\d{1,3}(?:,\d{3})*)(?![\d,])\s*each\s+for a total of\s*\$\s*\d{1,3}(?:,\d{3})*(?![\d,])/i;
  // Same discovery, for Bazaar this time: buying directly from a bazaar's
  // own page (confirmed via screenshot: torn.com/bazaar.php) shows an
  // inline confirmation completely different from the Activity Log wording
  // above - "from Seller's bazaar" instead of "on Seller's bazaar", and no
  // "at $X each" segment at all, just a total: "You bought 1 x Flexible
  // Body Armor from GhostR1der's bazaar for a total of $9,706,008." This is
  // why real bazaar purchases made this way were never being caught - the
  // Activity Log pattern requires "at $X each", which this text doesn't
  // have. Unit cost has to be derived from total/qty here since no
  // per-unit figure is shown. Checked early, same as the points inline
  // pattern, since this is the actual fast on-page path.
  const PURCHASE_CONFIRMATION_BAZAAR_INLINE_RE = /you bought\s+(?:a pair of|an?|some|([\d,]+)\s*x)\s+(.+?)\s+from\s+.+?'s bazaar for a total of\s*\$\s*(\d{1,3}(?:,\d{3})*)(?![\d,])/i;
  // A fourth wording, confirmed via a debug export's recentUnmatchedPurchaseTexts
  // for a real Baseball Bat purchase: "You bought 1x Baseball Bat from
  // Big_Bumple for a total of $135" - drops BOTH the "'s bazaar" phrase the
  // inline pattern above requires AND the "at $X each" segment the
  // non-inline patterns below require, so none of the existing patterns
  // could match it at all (this is actually the original v1.0 wording per
  // CHANGELOG.md, lost when the more specific patterns above were added).
  // Left unhandled, any purchase whose only on-page confirmation renders
  // this way (melee weapons were reported affected) silently falls through
  // to unmatched and is never logged via dom-text. Checked LAST, only after
  // every more specific pattern below has already failed - it's deliberately
  // loose ("from Seller for a total of $Y" with no "at each"/"'s bazaar"/
  // "item market" anchor), and a real Item Market confirmation's full
  // sentence ("...on the item market from Seller at $X each for a total of
  // $Y") would otherwise let this swallow "on the item market" into the item
  // name the same way that exact mistake happened once before (see the big
  // comment above PURCHASE_CONFIRMATION_POINTS_RE).
  const PURCHASE_CONFIRMATION_GENERIC_INLINE_RE = /you bought\s+(?:a pair of|an?|some|([\d,]+)\s*x)\s+(.+?)\s+from\s+.+?\s+for a total of\s*\$\s*(\d{1,3}(?:,\d{3})*)(?![\d,])/i;
  // Shops have no seller, so there is no "from X" to anchor on. Confirmed live on the
  // Switzerland travel page: "You bought 28x Chamois Plushie for a total of $11,200".
  // Deliberately requires the "Nx " quantity form rather than allowing "a/an/some": with
  // no seller clause, a looser pattern would let the item name run on and swallow
  // whatever text follows, which is exactly how "on the item market" once ended up
  // inside an item name (see the comment above PURCHASE_CONFIRMATION_POINTS_RE).
  // Only the travel shops and city shops. Used to gate the seller-less purchase pattern,
  // which must never run anywhere a seller name could appear in the sentence.
  function isShopPage() {
    const path = location.pathname;
    if (/\/(shops|bigalgunshop)\.php/i.test(path)) return true;
    return /\/page\.php/i.test(path) && /sid=travel/i.test(location.search);
  }

  // A single shop item reads "You bought a Dahlia for a total of $300" (no "Nx"),
  // so "a"/"an" is accepted in place of the count; group 1 is then empty and the
  // caller treats it as qty 1. Multi-buys still read "You bought 28x Dahlia ...".
  // Plural-name items read "You bought some Zip Ties for a total of $20" (live, Mexico 2026-12-01),
  // so "some" = qty 1 too. The name is capped at 80 chars and can't cross " from " or another
  // "you bought", so a market "You bought some X from Y..." line can't run on into it.
  const PURCHASE_CONFIRMATION_SHOP_RE = /you bought\s+(?:([\d,]+)\s*x|an?|some)\s+((?:(?!\s+from\s|you bought).){1,80}?)\s+for a total of\s*\$\s*(\d{1,3}(?:,\d{3})*)(?![\d,])/i;
  // A single mutation can touch a whole row/section containing far more
  // text than just the confirmation sentence (e.g. a bazaar grid row update
  // that also carries neighboring items' names/prices/stock counts in the
  // same textContent), easily pushing the combined length past the normal
  // single-line cap even though the actual confirmation buried inside it is
  // short. Rather than reject the whole blob outright by length, each
  // "you bought ... total of $X" occurrence is extracted and re-tested on
  // its own instead.
  // The total is matched STRICTLY (proper thousands grouping, no trailing digit),
  // same as every other money figure and for the same reason - see the big comment
  // above PURCHASE_CONFIRMATION_POINTS_RE. This is load-bearing for dedup, not just
  // tidiness: the extracted line is what the "already processed this confirmation"
  // guard (seenPurchaseTexts) keys on. If the banner re-renders with a digit glued
  // onto the total ("total of $283,620" + a neighboring "1" -> "$283,6201"), a loose
  // total made the extracted text DIFFERENT each time, so the guard missed it and
  // re-logged the purchase - and since the item/qty/unit-price it actually stores
  // come from the clean "at $X each" earlier in the sentence, the re-log merged into
  // the existing lot and silently inflated its quantity (reported: a real 5x buy
  // creeping to 10x+ over time, at the correct price). With a strict total, a glued
  // total either matches identically (so the guard catches the re-render) or does
  // not match at all (so the corrupted sighting is dropped) - either way, no re-log.
  const PURCHASE_LINE_EXTRACT_RE = /you bought[^]*?total of\s*\$\s*\d{1,3}(?:,\d{3})*(?![\d,])/gi;

  // The inline confirmations can put the price BEFORE the seller clause
  // ("You bought 21x Xanax at $748,361 each from Brafy's bazaar for a total of
  // $15,715,581"), and the lazy item-name capture then swallows "at $748,361
  // each" into the name. That is not cosmetic: the stored lot is keyed by name,
  // so the sale of that Xanax (clean name) never matches it and the holding is
  // stuck forever at its old cost. No real Torn item name contains "$", so a
  // trailing price phrase is always noise. Applied to every captured name.
  function cleanParsedItemName(name) {
    let n = String(name || '').trim();
    for (;;) {
      const cleaned = n.replace(/\s+(?:at|for)\s*\$\s*[\d,]+(?:\.\d+)?\s*(?:each)?\s*$/i, '').trim();
      if (cleaned === n || !cleaned) return n;
      n = cleaned;
    }
  }

  // Diagnostic capture mirroring lastPollDebug.skipped for the API-log
  // path: any "you bought" text that reached here without matching a
  // single known pattern (or that got rejected for length with nothing
  // extractable) is kept, short and capped, so a miss can be root-caused
  // from a debug export instead of needing another screenshot every time
  // the wording turns out to be yet another undocumented variant - which
  // it has been, every single time so far.
  const recentUnmatchedPurchaseTexts = [];
  const UNMATCHED_PURCHASE_TEXT_LIMIT = 8;
  function recordUnmatchedPurchaseText(note) {
    recentUnmatchedPurchaseTexts.unshift(note);
    if (recentUnmatchedPurchaseTexts.length > UNMATCHED_PURCHASE_TEXT_LIMIT) {
      recentUnmatchedPurchaseTexts.length = UNMATCHED_PURCHASE_TEXT_LIMIT;
    }
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  WEAPON STATS (best-effort)
  ////////////////////////////////////////////////////////////////////////////
  // Melee weapons (and some other gear) roll individual Damage/Accuracy/
  // Quality stats per copy, shown between the item name and price - two
  // "Baseball Bat"s at the same price are NOT the same weapon. Confirmed via
  // a real screenshot of an item's expanded detail panel (opened by
  // clicking/hovering a listing card): "Damage: [icon]17.05", "Accuracy:
  // [icon]50.38", "Quality: 14.29%" - real labeled text DOES exist, but only
  // in this expanded panel, NOT on the compact grid cards themselves (those
  // only ever show a bare icon+number with no label word at all, confirmed
  // via a separate screenshot - a purely text-label-based read could never
  // have matched that view no matter how the regex was tuned). Torn's
  // purchase confirmation text never includes these figures either way, so
  // unlike everything else logged here this can't come from regex-parsing
  // the confirmation sentence itself.
  //
  // There's likely an icon glyph (not the literal characters "Damage:")
  // sitting between the label and the number in real markup - the number
  // gap below is deliberately generous (any short run of non-digit
  // characters) rather than requiring an exact ":"/whitespace shape, so an
  // icon glyph or extra markup-derived whitespace in between doesn't break
  // the match.
  //
  // The decimal point in the captured number is REQUIRED, not optional -
  // confirmed via a debug export: the ancestor walk below can reach as far
  // up as the page's own "Damage 0 - 100 / Accuracy 0 - 100" filter-slider
  // labels (a completely different piece of UI - the search range, not any
  // item's actual stats), and matched the slider's bare integer minimum "0"
  // as if it were the item's Damage/Accuracy, logging a bogus "Dmg 0.00/Acc
  // 0.00". Every real per-item stat seen so far always renders with two
  // decimal places (17.05, 50.38, 39.00, 14.29%), while the filter sliders
  // only ever show bare integers (0, 100) - requiring a decimal point is
  // enough to tell them apart without needing to know the real DOM structure
  // at all.
  const WEAPON_STAT_DAMAGE_RE = /damage[^0-9]{0,8}(\d+\.\d+)/i;
  const WEAPON_STAT_ACCURACY_RE = /accuracy[^0-9]{0,8}(\d+\.\d+)/i;
  // Quality and Bonus are intentionally NOT captured (user request - only
  // Damage/Accuracy identify a weapon copy), so their patterns were removed.
  const WEAPON_STAT_SEARCH_MAX_DEPTH = 10;
  // How far past an occurrence of the item's own name to look for a
  // Damage/Accuracy pair, for the page-wide fallback below.
  const STATS_PAGE_WIDE_WINDOW_CHARS = 500;

  const recentStatsCaptureAttempts = [];
  const STATS_CAPTURE_ATTEMPT_LIMIT = 8;
  const STATS_SNIPPET_MAX_CHARS = 400;
  function recordStatsCaptureAttempt(itemName, found, via, widestText) {
    const cleaned = String(widestText || '').replace(/\s+/g, ' ').trim();
    recentStatsCaptureAttempts.unshift({
      itemName,
      found,
      via, // 'ancestor' (found via findWeaponStatsNear), 'page-wide' (found via findWeaponStatsPageWide), or 'none'
      widestTextLength: cleaned.length, // lets a miss be told apart from "search never reached anything wider than the confirmation itself"
      snippet: cleaned.slice(0, STATS_SNIPPET_MAX_CHARS),
    });
    if (recentStatsCaptureAttempts.length > STATS_CAPTURE_ATTEMPT_LIMIT) {
      recentStatsCaptureAttempts.length = STATS_CAPTURE_ATTEMPT_LIMIT;
    }
  }

  // Reference Damage/Accuracy RANGES for every weapon in the game (melee,
  // primary, secondary) - used ONLY to sanity-check a captured stat reading
  // against what's actually possible for that specific weapon, catching a
  // false positive the same way the "Dmg 0.00/Acc 0.00" filter-slider
  // mismatch was caught once already (any other unforeseen false match
  // would also very likely land outside the real weapon's actual range).
  // NEVER used to invent or estimate a stat when nothing was captured - a
  // reading is only ever recorded when read directly off the page for the
  // specific copy that was actually bought (player instruction). China Lake
  // and SMAW Launcher are omitted (unlisted stats in the source data) - an
  // item with no entry here simply skips validation, same as before this
  // table existed. Source: player-submitted reference data (weapon name,
  // Damage min, Damage max, Accuracy min, Accuracy max).
  const WEAPON_STAT_RANGE_TABLE = `
9mm uzi|65|70|43|48
ak-47|56|61|52|57
ak74u|46|51|41|46
armalite m-15a4|68|73|57|62
benelli m1 tactical|39|44|65|70
benelli m4 super|59|64|55|60
bushmaster carbon 15|50|55|57|62
dual bushmasters|76|81|47|52
dual mp5s|78|83|46|51
dual p90s|77|82|45|50
dual tmps|79|84|40|45
dual uzis|80|85|36|41
egg propelled launcher|64|69|24|29
enfield sa-80|63|68|55|60
gold plated ak-47|75|80|62|67
heckler & koch sl8|60|65|46|51
ithaca 37|49|54|62|67
jackhammer|69|74|52|57
m16 a2 rifle|61|66|47|52
m249 saw|67|72|41|46
m4a1 colt carbine|55|60|47|52
mag 7|56|61|62|67
minigun|72|77|28|33
mp 40|37|42|41|46
mp5 navy|45|50|51|56
negev ng-5|69|74|35|40
neutrilux 2000|59|64|25|30
nock gun|95|100|45|50
p90|48|53|51|56
pkm|76|79|49|51
prototype|68|73|36|41
rheinmetall mg 3|66|71|36|41
sawed-off shotgun|41|46|63|68
sig 550|62|67|50|55
sig 552|69|74|50|55
sks carbine|46|51|47|52
snow cannon|52|57|24|29
steyr aug|64|69|45|50
stoner 96|69|74|49|54
tavor tar-21|65|70|52|57
thompson|39|44|43|48
vektor cr-21|50|55|48|53
xm8 rifle|50|55|56|61
type 98 anti tank|78|83|25|30
beretta 92fs|48|53|51|56
beretta m9|36|41|54|59
beretta pico|54|59|53|58
blowgun|15|20|39|44
blunderbuss|46|51|24|29
bt mp9|61|66|55|60
cobra derringer|61|66|53|58
crossbow|35|40|63|68
desert eagle|59|64|36|41
dual 92g berettas|64|69|30|35
fiveseven|52|57|49|54
flamethrower|67|72|39|44
flare gun|18|23|22|27
glock 17|28|33|53|58
harpoon|47|52|63|68
homemade pocket shotgun|63|68|60|65
lorcin 380|27|32|41|46
luger|35|40|48|53
magnum|55|60|38|43
milkor mgl|74|79|39|44
mp5k|42|47|52|57
pink mac-10|74|79|45|50
qsz-92|62|67|53|58
raven mp25|29|34|52|57
rpg launcher|77|82|39|44
ruger 57|32|37|56|61
s&w m29|47|52|52|57
s&w revolver|42|47|54|59
skorpion|40|45|54|59
slingshot|14|18|54|59
springfield 1911|33|38|57|62
taser|1|5|54|59
taurus|30|35|57|62
tmp|38|43|45|50
tranquilizer gun|15|20|45|50
usp|44|49|58|63
axe|34|39|52|57
baseball bat|16|21|57|62
blood spattered sickle|36|41|55|60
bone saw|54|58|52|56
bo staff|13|18|55|60
bread knife|41|43|65|70
bug swatter|5|10|59|64
butterfly knife|24|29|55|60
cattle prod|1|6|59|64
chain whip|31|36|52|57
chainsaw|61|66|23|28
claymore sword|57|62|49|54
cleaver|51|56|56|61
cricket bat|18|23|42|47
crowbar|20|25|52|57
dagger|28|33|60|65
devil's pitchfork|61|66|41|46
diamond bladed knife|60|65|62|67
diamond icicle|45|50|48|53
dual axes|70|75|54|59
dual hammers|70|75|54|59
dual samurai swords|70|75|54|59
dual scimitars|70|75|54|59
duke's hammer|18|18|55|55
fine chisel|16|21|50|55
flail|71|76|28|33
frying pan|19|24|43|48
golden broomstick|60|65|48|53
golf club|29|32|59|63
guandao|63|68|35|40
hammer|17|22|55|60
handbag|67|72|63|68
ice pick|51|56|60|65
ivory walking cane|53|58|57|62
kama|35|40|55|60
katana|52|57|55|60
kitchen knife|25|30|55|60
knuckle dusters|11|16|62|67
kodachi|62|67|56|61
lead pipe|26|31|33|38
leather bullwhip|27|32|52|57
macana|57|62|65|70
madball|60|65|45|50
meat hook|62|67|39|44
metal nunchakus|61|66|60|65
naval cutlass|64|69|52|57
ninja claws|39|44|51|56
pair of high heels|40|45|63|68
pair of ice skates|43|48|45|50
pen knife|21|26|45|50
penelope|17|17|57|57
petrified humerus|48|53|48|53
pillow|1|5.3|63|68
plastic sword|5|10|29|34
poison umbrella|35|40|49|54
riding crop|21|26|54|59
rusty sword|22|27|15|20
sai|29|34|52|57
samurai sword|58|63|52|57
scalpel|56|61|47|52
scimitar|40|45|58|63
sledgehammer|58|63|50|55
spear|38|43|48|53
swiss army knife|23|28|52|57
twin tiger hooks|50|55|53|58
wand of destruction|60|65|26|31
wooden nunchaku|22|27|59|64
wushu double axes|53|58|51|56
yasukuni sword|65|70|49|54
`;
  const WEAPON_STAT_RANGES = {};
  for (const line of WEAPON_STAT_RANGE_TABLE.trim().split('\n')) {
    const [name, dmgMin, dmgMax, accMin, accMax] = line.split('|');
    WEAPON_STAT_RANGES[name] = [Number(dmgMin), Number(dmgMax), Number(accMin), Number(accMax)];
  }

  // Buffer beyond the exact listed range. A tight 0.5 was tried first and
  // rejected real data: a SIG 552's actual captured Damage readings (74.91
  // and 74.34, both from real screenshots) sit slightly ABOVE this table's
  // listed max of 74 - likely a small imprecision in the reference table
  // itself, or an effect of the weapon's own Bonus roll, either way real
  // and not something this check should reject. The whole point of this
  // validation is to catch GROSS errors (a false match landing tens of
  // points off, like the original 0.00 on a 16-21 range item), not to be a
  // precise game-data validator - a generous buffer still catches that
  // class of error while tolerating small real-world variance like this.
  const WEAPON_STAT_RANGE_TOLERANCE = 5;
  function validateStatsAgainstRange(itemName, stats) {
    if (!stats) return null;
    const range = WEAPON_STAT_RANGES[normalize(itemName)];
    if (!range) return stats; // no reference range for this item - trust the capture as-is
    const [dmgMin, dmgMax, accMin, accMax] = range;
    if (stats.dmg != null && (stats.dmg < dmgMin - WEAPON_STAT_RANGE_TOLERANCE || stats.dmg > dmgMax + WEAPON_STAT_RANGE_TOLERANCE)) return null;
    if (stats.acc != null && (stats.acc < accMin - WEAPON_STAT_RANGE_TOLERANCE || stats.acc > accMax + WEAPON_STAT_RANGE_TOLERANCE)) return null;
    return stats;
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  WEAPON STATS (click-time capture from the listing card)
  ////////////////////////////////////////////////////////////////////////////
  // The Item Market GRID shows a weapon's Damage/Accuracy only as a bare icon +
  // number (a damage glyph then e.g. "20.20", an accuracy glyph then "52.00"), with
  // NO "Damage:"/"Accuracy:" label - so the label-based text capture below
  // (findWeaponStatsNear / findWeaponStatsPageWide) can never read them - and the
  // specific listing vanishes the instant it is bought, so there is nothing left to
  // read afterward either. The reliable source is the card the moment its Buy
  // control is clicked: this reads each stat off that exact card by its own
  // aria-label ("16.83 damage points" / "51.46 accuracy points"), identifies the
  // weapon by name, validates against the range table, and stashes it for the
  // purchase confirmation that follows a beat later. Only ever the stats of the copy
  // actually bought - never estimated.

  // Weapon names longest-first, so a card's text matches the most specific name
  // (e.g. "dual hammers" wins over "hammer", which is a substring of it).
  const WEAPON_NAMES_BY_LEN = Object.keys(WEAPON_STAT_RANGES).sort((a, b) => b.length - a.length);
  function weaponNameInText(text) {
    const hay = normalize(text);
    for (const name of WEAPON_NAMES_BY_LEN) {
      if (hay.includes(name)) return name;
    }
    return null;
  }

  const WEAPON_CLICK_CAPTURE_TTL_MS = 30000; // click -> confirmation is a second or two
  let pendingWeaponStats = null; // { itemName, stats, ts }

  // Reads a card's stats off their per-value aria-labels ("16.83 damage points" /
  // "51.46 accuracy points" for weapons, "20.21 armor points" for armor), scoped to
  // `node`. Each value is its own leaf, so this is immune to the merged-textContent
  // trap (adjacent stat spans have no separator, so textContent glues them:
  // "16.83"+"51.46" -> "16.8351.46", which /\d+\.\d+/ misreads as one value 16.8351)
  // AND the label names the stat, so we never assume a stat by DOM position.
  function readStatsFromAriaLabels(node) {
    if (!node || !node.querySelectorAll) return null;
    let dmg = null, acc = null, armor = null;
    for (const el of node.querySelectorAll('[aria-label]')) {
      const m = (el.getAttribute('aria-label') || '').match(/^(\d+(?:\.\d+)?)\s+(damage|accuracy|armor)\s+points/i);
      if (!m) continue;
      const val = parseFloat(m[1]);
      const kind = m[2].toLowerCase();
      if (kind === 'damage') { if (dmg == null) dmg = val; }
      else if (kind === 'accuracy') { if (acc == null) acc = val; }
      else if (armor == null) armor = val;
    }
    return (dmg == null && acc == null && armor == null) ? null : { dmg, acc, armor };
  }

  // Reads a BAZAAR card's stats, which the Item Market's per-value aria-labels
  // don't cover: a bazaar shows each stat as its own <i class="bonus-attachment
  // -item-<kind>-bonus"> icon next to a <span class="t-overflow"><value></span>,
  // all wrapped in one .infoBonuses group per card. The icon class names the
  // stat, so like readStatsFromAriaLabels this can't be fooled by the merged-
  // textContent trap (the value spans sit in separate container divs, so
  // node.textContent would still glue "18.19"+"55.42" into "18.1955.42" - but
  // here each value is read from its own span, not the blob).
  //
  // CRITICAL single-card guard: the stat-capture walk can climb from a clicked
  // card into the row container that holds ALL cards in that row (seen live when
  // a bazaar buy-menu covers the clicked card's own stats, pushing the walk one
  // level up into the row). Reading every icon there would pair one card's value
  // with a neighbour's - e.g. stashing a Combat Boots armor rating under the
  // adjacent Steyr AUG's name. The weapon path is shielded by the range table,
  // but armor has no range to reject a mismatch, so instead we refuse to read at
  // all when the icons span more than one card: every card has its own icon group
  // (icon -> .container -> .infoBonuses), so if not all icons share one group
  // parent this is a multi-card container and we return null, leaving the correct
  // single-card stash (made when the card itself was clicked) untouched.
  function readStatsFromBonusIcons(node) {
    if (!node || !node.querySelectorAll) return null;
    const icons = [];
    for (const icon of node.querySelectorAll('i[class*="bonus-attachment-item-"]')) {
      if (/bonus-attachment-item-(damage|accuracy|armou?r|defen[cs]e)-bonus/i.test(icon.getAttribute('class') || '')) icons.push(icon);
    }
    if (!icons.length) return null;
    const groupOf = (icon) => (icon.parentElement && icon.parentElement.parentElement) || null;
    const group0 = groupOf(icons[0]);
    for (const icon of icons) {
      if (groupOf(icon) !== group0) return null; // icons from >1 card - don't guess
    }
    let dmg = null, acc = null, armor = null;
    for (const icon of icons) {
      const kind = icon.getAttribute('class').match(/bonus-attachment-item-(damage|accuracy|armou?r|defen[cs]e)-bonus/i)[1].toLowerCase();
      const container = icon.parentElement;
      const valEl = container && (container.querySelector('.t-overflow') || container.querySelector('span'));
      if (!valEl) continue;
      const val = parseFloat((valEl.textContent || '').trim());
      if (!(val > 0)) continue;
      if (kind === 'damage') { if (dmg == null) dmg = val; }
      else if (kind === 'accuracy') { if (acc == null) acc = val; }
      else if (armor == null) armor = val; // "armor"/"armour" (Item Market) or "defence" (bazaar)
    }
    return (dmg == null && acc == null && armor == null) ? null : { dmg, acc, armor };
  }

  // Reads a card's stats from whichever source the page exposes: the Item
  // Market's per-value aria-labels or the bazaar's bonus-icon spans. A given
  // card only carries one family, so the two never conflict; merged per field
  // so a partial read from one is completed by the other rather than lost.
  function readCardStats(node) {
    const a = readStatsFromAriaLabels(node) || { dmg: null, acc: null, armor: null };
    const b = readStatsFromBonusIcons(node) || { dmg: null, acc: null, armor: null };
    const dmg = a.dmg != null ? a.dmg : b.dmg;
    const acc = a.acc != null ? a.acc : b.acc;
    const armor = a.armor != null ? a.armor : b.armor;
    return (dmg == null && acc == null && armor == null) ? null : { dmg, acc, armor };
  }

  // Pulls the item name off a card via its action buttons' accessibility labels,
  // scoped to `node`. Covers both page styles: the Item Market ("Buy item Leather
  // Gloves, $303, 1 in total." / "View info for item Leather Gloves.") and the
  // bazaar ("Buy: Hammer" / "Show info: Hammer"). Used for armor, which has no
  // reference-range table to identify it by name the way weapons do; the label is
  // the card's own text, so this needs no per-item name list and can't bleed a
  // neighbouring card's name in.
  function itemNameFromCard(node) {
    if (!node || !node.querySelectorAll) return null;
    for (const el of node.querySelectorAll('[aria-label]')) {
      const label = el.getAttribute('aria-label') || '';
      const m = label.match(/^Buy item (.+?),\s*\$/i)
        || label.match(/^View info for item (.+?)\.?$/i)
        || label.match(/^Buy:\s*(.+?)\s*$/i)
        || label.match(/^Show info:\s*(.+?)\s*$/i);
      if (m) return m[1].trim();
    }
    return null;
  }

  // Reads an item card starting from `root`: walk up a few compact levels and stash
  // the first card's stats. Works on both the Item Market and the bazaar via
  // readCardStats, which reads whichever stat source the page exposes (per-value
  // aria-labels or bonus-icon spans). WEAPON path: at the first node naming a known
  // weapon, read Damage/Accuracy - primary source readCardStats, fallback two
  // cleanly-separated decimals in DOM order, which requires >= 2 matches so a
  // concatenated "16.8351.46" (one match) is rejected rather than misread - then
  // validate against the range table. ARMOR path: armor has one armor value and no
  // reference range, so at the first node exposing an armor stat take that value and
  // the item name from the card's own buttons (itemNameFromCard), stored unvalidated.
  //
  // CRITICAL single-card boundary: a bazaar buy-menu covers the clicked card's own
  // stats, so the walk climbs past it into the row container that holds every card
  // in that row. Reading there pairs the wrong card's data with a purchase - even a
  // range-VALID one (seen live: a Lorcin 380 buy stashed the neighbouring Diamond
  // Bladed Knife's real 61.24/62.25 under that knife's name, since those validate
  // fine, clobbering the correct Lorcin stash). Bazaar cards carry a stable
  // `data-testid="item"`, so the moment `node` contains more than one of them we
  // have left the single card and must stop - the correct value was already stashed
  // when the card itself was clicked. (Item Market cards don't use this testid, so
  // this is a no-op there and that page's capture is unchanged.)
  function tryCaptureWeaponStats(root) {
    let node = root;
    for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
      if (node.querySelectorAll && node.querySelectorAll('[data-testid="item"]').length > 1) break;
      const text = (node.textContent || '').trim();
      if (text.length > 400) break; // climbed out of a single card into a container
      const labelled = readCardStats(node);
      // Armor: a lone armor value plus the card's own item name. A weapon card never
      // carries an armor stat (and vice versa), so the two paths can't cross-contaminate.
      if (labelled && labelled.armor != null) {
        const armorName = itemNameFromCard(node);
        if (armorName) {
          pendingWeaponStats = {
            itemName: armorName,
            stats: { dmg: null, acc: null, armor: labelled.armor, quality: null, bonusPct: null, bonusName: null },
            ts: Date.now(),
          };
          return true;
        }
      }
      const weaponName = weaponNameInText(text);
      if (!weaponName) continue;
      let dmg = null, acc = null;
      if (labelled && (labelled.dmg != null || labelled.acc != null)) {
        dmg = labelled.dmg; acc = labelled.acc;
      } else {
        const decimals = (text.match(/\d+\.\d+/g) || []).map(parseFloat).filter((n) => n > 0);
        if (decimals.length < 2) continue; // need Damage and Accuracy
        dmg = decimals[0]; acc = decimals[1];
      }
      const stats = validateStatsAgainstRange(weaponName, {
        dmg, acc, quality: null, bonusPct: null, bonusName: null,
      });
      if (stats) {
        pendingWeaponStats = { itemName: weaponName, stats, ts: Date.now() };
        return true;
      }
    }
    return false;
  }

  // Diagnostic ring buffer surfaced in the debug export, so a weapon-stat miss is
  // pinpointable without another blind guess at the grid DOM: for a weapon-card-ish
  // click it records what element text was examined, the stat pair seen, and whether
  // a weapon name matched in that same text (the crux - if the name and the two
  // numbers are NOT in one element, capture can't pair them).
  const recentClickCaptureAttempts = [];
  function recordClickCapture(info) {
    recentClickCaptureAttempts.unshift(info);
    if (recentClickCaptureAttempts.length > 10) recentClickCaptureAttempts.length = 10;
  }
  // Compact {tag, class, text} of an element for the debug diagnostic below.
  function describeEl(el) {
    if (!el || !el.tagName) return null;
    const cls = (el.getAttribute && el.getAttribute('class')) || '';
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return { tag: el.tagName, cls: cls.slice(0, 70), text: text.slice(0, 80) };
  }

  function captureWeaponStatsFromClick(e) {
    // Read the weapon card under the click. Try the clicked element's own chain and
    // everything stacked under the exact click point (the Buy/cart control is an
    // overlay on top of the card, not a DOM child of it), so capture does not depend
    // on the click landing inside the card in the DOM tree. Runs on every click.
    const target = e.target;
    const stack = typeof document.elementsFromPoint === 'function'
      ? document.elementsFromPoint(e.clientX, e.clientY) : [];
    let stashed = false;
    let via = null;
    for (const root of [target].concat(stack)) {
      if (tryCaptureWeaponStats(root)) { stashed = true; via = root === target ? 'target' : 'stack'; break; }
    }
    // Diagnostic: record every real market click (not our own panel/chip/toast) with
    // the full element stack under it, so a weapon-stat miss is fully diagnosable from
    // a debug export - it shows exactly which element holds the stat numbers and the
    // weapon name, and whether the click even reaches this handler. Verbose on purpose;
    // trimmed back once weapon-stat capture is confirmed working.
    if (!(target.closest && target.closest('#flipr-panel, #flipr-tax-popover, .flipr-toast'))) {
      recordClickCapture({
        at: new Date().toISOString(),
        stashed,
        via,
        item: stashed && pendingWeaponStats ? pendingWeaponStats.itemName : null,
        target: describeEl(target),
        stack: stack.slice(0, 8).map(describeEl),
      });
    }
  }

  // Attach click-captured stats to a just-logged purchase when the confirmation DOM
  // carried none (the usual case - the grid has no labelled stats). Only if it's the
  // same weapon and still fresh; consumed on use so it can't leak to a later buy.
  function attachPendingWeaponStats(itemName, stats) {
    const hasStats = stats && (stats.dmg != null || stats.acc != null || stats.armor != null);
    if (hasStats || !pendingWeaponStats) return stats || null;
    if (normalize(pendingWeaponStats.itemName) !== normalize(itemName)) return stats || null;
    if (Date.now() - pendingWeaponStats.ts >= WEAPON_CLICK_CAPTURE_TTL_MS) return stats || null;
    const captured = pendingWeaponStats.stats;
    pendingWeaponStats = null;
    return captured;
  }

  // Only Damage and Accuracy are captured for weapons - Quality and Bonus are
  // deliberately ignored (user request), so a copy is identified by Dmg/Acc alone.
  function extractStatsFromText(text) {
    const dmgMatch = text.match(WEAPON_STAT_DAMAGE_RE);
    const accMatch = text.match(WEAPON_STAT_ACCURACY_RE);
    if (!dmgMatch && !accMatch) return null;
    return {
      dmg: dmgMatch ? parseFloat(dmgMatch[1]) : null,
      acc: accMatch ? parseFloat(accMatch[1]) : null,
      quality: null,
      bonusPct: null,
      bonusName: null,
    };
  }

  // Walks up from the DOM node the "you bought" text was seen on, checking a
  // handful of ancestor levels' combined text for "Damage: X"/"Accuracy: Y".
  // Torn's confirmation typically only swaps the price/buy-button portion of
  // a listing card, leaving the rest of that same card (image, stats) intact
  // - so the stats should still be present a few levels up the tree from
  // wherever the confirmation text itself landed, IF this particular page
  // shows them right there on the card (unconfirmed either way - see
  // findWeaponStatsPageWide below for the case where they're actually in a
  // separate detail panel elsewhere in the DOM, not an ancestor of the
  // confirmation at all). Capped depth so a miss doesn't walk all the way up
  // to a page-wide ancestor and match some unrelated weapon's stats
  // elsewhere on the page. Returns the WIDEST ancestor text actually checked
  // alongside the result (even on a miss) - an earlier version only ever
  // recorded the original leaf node's own text for diagnosis, which is
  // always just the confirmation sentence itself and said nothing about
  // what the ancestor walk actually searched through.
  function findWeaponStatsNear(node, itemName) {
    if (!node) return { stats: null, widestText: '' };
    let el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    let widestText = '';
    for (let depth = 0; el && depth < WEAPON_STAT_SEARCH_MAX_DEPTH; depth++) {
      const text = el.textContent || '';
      widestText = text; // walking upward, so the last one checked is the widest
      const stats = extractStatsFromText(text);
      // A rejected candidate here isn't retried at a wider ancestor level -
      // every wider level's text already CONTAINS this same text, so the
      // regex would just find the same false match again, not skip past it
      // to a different, correct one (unlike findWeaponStatsPageWide below,
      // which genuinely checks separate occurrences of the item name and
      // can keep looking).
      if (stats) return { stats: validateStatsAgainstRange(itemName, stats), widestText };
      el = el.parentElement;
    }
    return { stats: null, widestText };
  }

  // Fallback for when the stats live in a separate detail/info panel rather
  // than sharing an ancestor with the purchase confirmation (confirmed via a
  // real screenshot: Torn shows a "Damage:/Accuracy:/Quality:" block in an
  // expanded item panel opened by clicking a card, which may not be nested
  // anywhere near wherever the confirmation text itself renders). Scans the
  // whole page's text for each occurrence of the item's own name, and checks
  // a short window right after it for a Damage/Accuracy pair - anchoring on
  // the item name (rather than just grabbing the first "Damage:" found
  // anywhere) avoids misattributing some OTHER item's currently-open detail
  // panel to this purchase. Still imperfect: if multiple listings of the
  // same item name are on the page and a different one's panel happens to
  // be open, this can't tell them apart - best-effort only.
  function findWeaponStatsPageWide(itemName) {
    if (!itemName) return null;
    const body = document.body.textContent || '';
    const escaped = itemName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nameRe = new RegExp(escaped, 'i');
    let searchFrom = 0;
    while (searchFrom < body.length) {
      const rel = body.slice(searchFrom).search(nameRe);
      if (rel === -1) break;
      const at = searchFrom + rel;
      const window = body.slice(at, at + STATS_PAGE_WIDE_WINDOW_CHARS);
      const stats = extractStatsFromText(window);
      if (stats && stats.dmg != null && stats.acc != null) {
        // Unlike findWeaponStatsNear, this loop genuinely visits a
        // DIFFERENT occurrence of the item name each time around, so a
        // rejected candidate here doesn't give up - it keeps looking at
        // the next occurrence instead.
        const validated = validateStatsAgainstRange(itemName, stats);
        if (validated) return validated;
      }
      searchFrom = at + itemName.length;
    }
    return null;
  }

  // Looks up stats for a just-detected purchase and records the attempt
  // (found or not, and via which path) for later diagnosis, regardless of
  // outcome - only called once an item name is known, so the diagnostic
  // entries are readable on their own. Tries the ancestor walk first (cheap,
  // and correct if the stats really do sit in the same card as the
  // confirmation), then falls back to the page-wide name-anchored search
  // (see findWeaponStatsPageWide) for the case where they live in a separate
  // detail panel instead. Logs the widest ancestor text actually searched
  // (see findWeaponStatsNear above), not just the original node's own text,
  // so a miss is actually diagnosable from a debug export instead of just
  // confirming the obvious.
  function resolveWeaponStats(itemName, statsNode) {
    const { stats: ancestorStats, widestText } = statsNode ? findWeaponStatsNear(statsNode, itemName) : { stats: null, widestText: '' };
    if (ancestorStats) {
      recordStatsCaptureAttempt(itemName, true, 'ancestor', widestText);
      return ancestorStats;
    }
    const pageWideStats = findWeaponStatsPageWide(itemName);
    recordStatsCaptureAttempt(itemName, !!pageWideStats, pageWideStats ? 'page-wide' : 'none', widestText);
    return pageWideStats;
  }

  // A real "you bought" confirmation only ever appears on a page where a
  // purchase can actually happen right now - the Bazaar page, or the Item
  // Market/Points Market views of page.php. Historical trade-log text using
  // the EXACT SAME wording ("You bought a Crocus on Seller's bazaar at $X
  // each...") also shows up in places that have nothing to do with buying
  // anything right now - e.g. a user's profile page has its own "Actions"
  // panel listing past interaction history with that person, which
  // periodically re-renders on its own while the page just sits open
  // (reported: staying on a trading partner's profile caused the same
  // already-logged purchase to be logged again and again, inflating
  // Holdings qty by one every time that panel refreshed - "i bought 1 flower
  // now it shows 2 when i revisit your profile"). Restricting DOM-text
  // purchase logging to pages where a purchase can genuinely happen right
  // now eliminates this at the source, rather than trying to tell "fresh"
  // apart from "historical" after the fact - a profile page, the Log page,
  // or any news/notification feed can render this exact text and none of
  // them are ever where a real purchase just happened.
  function isPurchasablePage() {
    const path = location.pathname;
    const search = location.search;
    if (/\/bazaar\.php/i.test(path)) return true;
    // The real Points Market lives at pmarket.php, confirmed via a real
    // address bar - NOT page.php?sid=pointsMarket as originally guessed here
    // (reported: points purchases only ever got caught by the slower API
    // poll, never the instant path, on the actual Points Market page - this
    // allowlist simply never matched it). Kept both checks since Item
    // Market's page.php?sid=ItemMarket form is confirmed correct and an
    // sid=pointsMarket route may exist elsewhere even if pmarket.php is the
    // one actually used today.
    if (/\/pmarket\.php/i.test(path)) return true;
    if (/\/page\.php/i.test(path) && /sid=(itemmarket|pointsmarket)/i.test(search)) return true;
    // Travel page: the foreign shops abroad are where plushies and flowers get bought for
    // resale, and those purchases confirm right on this page.
    if (/\/page\.php/i.test(path) && /sid=travel/i.test(search)) return true;
    // City shops (Nikeh and the rest) use their own page.
    if (/\/shops\.php/i.test(path)) return true;
    // Big Al's Gun Shop is a separate page, NOT under shops.php (reported gap).
    if (/\/bigalgunshop\.php/i.test(path)) return true;
    // amarket.php - on the user's list of pages FLIPR should run on. Capture
    // already works there via the API log; this enables the instant on-page
    // toast and the quality badges on it too.
    if (/\/amarket\.php/i.test(path)) return true;
    return false;
  }

  function isItemMarketPage() {
    return /\/page\.php/i.test(location.pathname) && /sid=itemmarket/i.test(location.search);
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  PLAYER TRADE LOG (record a completed trade as a buy/sale)
  ////////////////////////////////////////////////////////////////////////////
  // When you open a completed trade's log on trade.php, read what changed hands and
  // record a clean single-item trade into your books: money one side + exactly one
  // item type the other. A buy goes into Holdings, a sale into Profits (a trade has
  // no 5% market tax). Anything more complex (several item types, item-for-item
  // swaps, money on both sides) is NOTED and skipped - there is no honest way to
  // split one lump of money across different items. All cases mark the trade ID done
  // so a re-render/reload can't re-toast or re-record it. Read-only: it only reads
  // the log page you opened; it never accepts, cancels, fills, or clicks anything.

  // A completed trade lives on trade.php under an ID. Torn has shipped this view under
  // more than one step name (step=logview historically, step=view on the current
  // site), so we DON'T gate on the step string - what actually makes a page recordable
  // is proven inside readTradeLog: it requires the .trade-cont columns AND the "the
  // trade was accepted by" line before it records anything.
  function isTradeLogPage() {
    const q = location.hash + '&' + location.search;
    return /\/trade\.php/i.test(location.pathname) && /[?&#]ID=\d+/i.test(q);
  }

  function currentTradeId() {
    const m = (location.hash + '&' + location.search).match(/[?&#]ID=(\d+)/i);
    return m ? m[1] : null;
  }

  // Masked URL for diagnostics: digit runs -> '#', so a trade URL reveals its PARAM
  // NAMES (is the id 'ID=', 'id=', 'tradeID='? in the hash or the query?) without ever
  // carrying a real trade id or any other value. Used only when a trade bails at the
  // isTradeLogPage()/currentTradeId() gate, to make a changed URL format diagnosable.
  function maskUrlShape() {
    try { return (location.pathname + location.search + location.hash).replace(/\d+/g, '#').slice(0, 160); }
    catch (e) { return '?'; }
  }

  // Persistent "already recorded" ledger, keyed on the trade ID. Capped so it can't
  // grow without bound; only IDs matter, not order.
  let processedTrades = loadProcessedTrades();
  function loadProcessedTrades() {
    const a = readJSON(PROCESSED_TRADES_KEY, []);
    return Array.isArray(a) ? a.map(String) : [];
  }
  function isTradeProcessed(id) {
    // Fast path: the ledger only grows, so a hit never needs the storage re-read below.
    // The trade page asks this on every DOM change; the re-read parses the whole ledger.
    if (processedTrades.includes(String(id))) return true;
    // Re-read each time: another tab may have recorded this trade since this one loaded.
    processedTrades = [...new Set([...loadProcessedTrades(), ...processedTrades])];
    return processedTrades.includes(String(id));
  }
  function markTradeProcessed(id) {
    id = String(id);
    if (isTradeProcessed(id)) return;
    processedTrades.push(id);
    if (processedTrades.length > 500) processedTrades = processedTrades.slice(-500);
    writeJSON(PROCESSED_TRADES_KEY, processedTrades);
  }

  // Who am I. Read straight off the page (works on every Torn page, no API call):
  // the "View Profile" link in the user menu carries your own XID, and another link
  // to that same XID carries your name. Cached after the first resolve.
  let selfIdentity = null;
  function getSelfIdentity() {
    if (selfIdentity) return selfIdentity;
    let id = null, name = null;
    const anchors = Array.from(document.querySelectorAll('a[href*="profiles.php?XID="]'));
    const vp = anchors.find((a) => /view profile/i.test((a.textContent || '').trim()));
    if (vp) {
      const m = vp.href.match(/XID=(\d+)/);
      if (m) id = m[1];
    }
    if (id) {
      const named = anchors.find(
        (a) => a.href.includes('XID=' + id) && (a.textContent || '').trim() && !/view profile/i.test(a.textContent)
      );
      if (named) name = (named.textContent || '').trim();
    }
    if (!name) {
      // Sidebar "Name:" row fallback (its container class is hashed, so anchor by the label text).
      const label = Array.from(document.querySelectorAll('*')).find(
        (el) => el.children.length === 0 && (el.textContent || '').trim() === 'Name:'
      );
      if (label && label.parentElement) {
        const t = (label.parentElement.textContent || '').replace(/name:/i, '').trim();
        if (t) name = t;
      }
    }
    // Torn usernames are strictly [A-Za-z0-9_-]. The TornTools sidebar wraps a stray
    // separator around the Name value, so the fallback above was resolving "The_Baron:"
    // (trailing colon) - which no longer equals the clean "The_Baron" read from the
    // trade column, so the self-vs-side match failed and every live trade logged nothing
    // despite parsing correctly. Strip any non-username chars off both ends to fix it.
    if (name) name = name.replace(/^[^A-Za-z0-9_-]+|[^A-Za-z0-9_-]+$/g, '');
    if (id || name) selfIdentity = { id, name: name || null };
    return selfIdentity;
  }

  // Parse one .user column into { name, money, items:[{name,qty}] }. `knownNames`
  // (the two traders, read from the "Trade between A & B" heading) lets us identify
  // whose column this is even though current Torn appends a "Hide item values" toggle
  // to the name header - matching the column's text against the real names is robust
  // to that, where the old "<Name>'s items traded" strip was not and silently left the
  // self-name match failing (every live trade logged nothing - the bug the probe found).
  function parseTradeSide(userEl, knownNames) {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    // Drop the value-toggle label FIRST: on accepted trades the name reads
    // "<name>'s items traded Hide item values", and with the order reversed the
    // possessive suffix is no longer at the end, so the name came through as
    // "<name>'s items traded" and the self-vs-side match could fail.
    const stripName = (s) => clean(s)
      .replace(/\s*(?:hide|show) item values\s*$/i, '') // current value-toggle control
      .replace(/'s items traded\s*$/i, '')            // legacy header format
      .trim();

    // Name: prefer the element whose stripped text IS one of the known traders; fall
    // back to the old header-element approach for the legacy / unknown-heading DOM.
    let name = '';
    if (knownNames && knownNames.length) {
      const nodes = userEl.querySelectorAll('.title-black, h2, h3, h4, h5, a, b, strong, span, div');
      for (const el of nodes) {
        const t = stripName(el.textContent);
        if (t && knownNames.some((n) => normalize(n) === normalize(t))) { name = t; break; }
      }
    }
    if (!name) {
      const header = userEl.querySelector('.title-black') || userEl.firstElementChild;
      name = header ? stripName(header.textContent) : '';
    }

    let money = 0, hasMoney = false;
    const items = [];
    const seen = new Set();
    const rows = Array.from(userEl.querySelectorAll('.cont .name'));
    for (const r of rows) {
      if (seen.has(r)) continue;
      seen.add(r);
      const t = clean(r.textContent);
      if (!t) continue;
      if (/no money in trade/i.test(t)) { hasMoney = true; continue; }
      const mm = t.match(/\$([\d,]+)\s*in trade/i);
      if (mm) { money = Number(mm[1].replace(/,/g, '')); hasMoney = true; continue; }
      if (/no items in trade/i.test(t) || /no properties in trade/i.test(t)) { continue; }
      if (/^total value\b/i.test(t)) continue;           // Torn's per-side value subtotal (shown when item values are visible)
      if (/(?:hide|show) item values/i.test(t)) continue; // the value-toggle control text
      if (/^\$[\d,]+(?:\.\d+)?$/.test(t)) continue;       // a bare item-value element, not an item name
      if (/in trade$/i.test(t)) continue;                 // any other "... in trade" summary line
      // Item row: drop a trailing per-item value ("Headphones x1 $216" -> "Headphones
      // x1"), then read "Name x10" / "10x Name"; a bare name is one non-stackable copy.
      const core = t.replace(/\s*\$[\d,]+(?:\.\d+)?$/, '').trim();
      if (!core) continue;
      // A weapon/armour row carries the same bonus icons as a bazaar card, so read
      // its stats when the markup has them: a later trade sale can then match the
      // exact copy instead of falling back to FIFO. Best effort - null when absent.
      const rowNode = (r.closest && (r.closest('.item') || r.closest('.cont'))) || r.parentElement || r;
      const rowStats = readCardStats(rowNode);
      const addItem = (name, qty) => {
        const row = { name, qty };
        if (rowStats) row.stats = rowStats;
        items.push(row);
      };
      let im = core.match(/^(.+?)\s*x\s*([\d,]+)$/i);
      if (im) { addItem(im[1].trim(), Number(im[2].replace(/,/g, '')) || 1); continue; }
      im = core.match(/^([\d,]+)\s*x\s+(.+)$/i);
      if (im) { addItem(im[2].trim(), Number(im[1].replace(/,/g, '')) || 1); continue; }
      addItem(core, 1);
    }
    // Fallback if the money label wasn't inside a .name element for some layout.
    // "No money in trade" counts too: it is Torn's money line for an item-only side,
    // and that line is the render marker (`resolved`), so a side whose line sits in a
    // different element stayed "unresolved" forever and the trade never logged
    // (debug export: tradeStage sides-unresolved).
    if (!hasMoney) {
      const txt = clean(userEl.textContent);
      const mm = txt.match(/\$([\d,]+)\s*in trade/i);
      if (mm) { money = Number(mm[1].replace(/,/g, '')); hasMoney = true; }
      else if (/no money in trade/i.test(txt)) hasMoney = true;
    }
    // `resolved` = this column has rendered. Torn always draws a money / "no money in
    // trade" line per side, so that line is the render marker. (The old check also
    // required an items line, but a money-only side no longer prints "No items in
    // trade", which left such trades permanently "unresolved" and never logged.)
    return { name, money, items, resolved: hasMoney };
  }

  // ---- Trades priced from a weav3r pricelist -------------------------------------
  // A pricelist row is what its owner BUYS an item at (buyPrice, or bulkBuyPrice from
  // bulkThreshold units up). Used to split a trade's money across several item types,
  // or to value an item-for-item swap, when FLIPR has no price of its own.
  function pricelistUnit(list, name, qty) {
    const n = normalize(name);
    const row = (list || []).find((r) => normalize(r.name) === n);
    if (!row) return null;
    const bulk = Number(row.bulkBuyPrice), th = Number(row.bulkThreshold);
    const p = bulk > 0 && th > 0 && qty >= th ? bulk : Number(row.buyPrice);
    return p > 0 ? p : null;
  }
  // Pure. null = not a shape we price (single-item trades keep their real-price path).
  // { kind, missing:[names] } = right shape but some item is not on the list.
  // { kind, buys:[{name,qty,unitCost}], sales:[{name,qty,proceeds}] } = ready to book.
  function planTradePricing(mine, theirs, list) {
    let kind = null;
    if (mine.money > 0 && !mine.items.length && !theirs.money && theirs.items.length >= 2) kind = 'buy';
    else if (mine.items.length >= 2 && !mine.money && theirs.money > 0 && !theirs.items.length) kind = 'sell';
    else if (mine.items.length && theirs.items.length && !mine.money && !theirs.money) kind = 'swap';
    if (!kind) return null;
    const rows = (items) => items.map((it) => ({ name: it.name, qty: it.qty, unit: pricelistUnit(list, it.name, it.qty) }));
    const got = rows(theirs.items), gave = rows(mine.items);
    const missing = [...got, ...gave].filter((r) => r.unit == null).map((r) => r.name);
    if (missing.length) return { kind, missing };
    const value = (rs) => rs.reduce((t, r) => t + r.qty * r.unit, 0);
    const buys = [], sales = [];
    if (kind === 'buy') {
      const k = mine.money / value(got);
      for (const r of got) buys.push({ name: r.name, qty: r.qty, unitCost: r.unit * k, w3: r.unit });
    } else if (kind === 'sell') {
      const k = theirs.money / value(gave);
      let left = theirs.money;
      gave.forEach((r, i) => {
        const p = i === gave.length - 1 ? left : Math.round(r.qty * r.unit * k);
        left -= p;
        sales.push({ name: r.name, qty: r.qty, proceeds: p });
      });
    } else {
      for (const r of gave) sales.push({ name: r.name, qty: r.qty, proceeds: r.qty * r.unit });
      for (const r of got) buys.push({ name: r.name, qty: r.qty, unitCost: r.unit, w3: r.unit });
    }
    return { kind, buys, sales };
  }

  // Asks whose pricelist to use. Resolves { mode: 'self'|'partner'|'custom', id, remember }
  // or null (skip). Text only (textContent), no HTML from the page.
  function askPricelistChoice(info) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font:13px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;';
      const box = document.createElement('div');
      box.style.cssText = 'background:#1c1c1c;color:#eee;border:1px solid #3a3a3a;border-radius:8px;padding:14px 16px;max-width:360px;width:calc(100% - 32px);box-shadow:0 8px 30px rgba(0,0,0,.6);';
      const add = (tag, text, css) => { const e = document.createElement(tag); if (text) e.textContent = text; if (css) e.style.cssText = css; box.appendChild(e); return e; };
      add('div', 'Price this trade from a weav3r pricelist?', 'font-weight:700;margin-bottom:6px;');
      add('div', 'Trade #' + info.tradeId + ' has ' + info.itemTypes + ' item types FLIPR cannot price by itself. A weav3r pricelist can value them. Whose pricelist should FLIPR use? Only that player ID is sent to weav3r.dev.', 'margin-bottom:10px;color:#ccc;');
      let remember = null;
      const done = (v) => { wrap.remove(); resolve(v); };
      const btn = (label, onClick) => {
        const b = add('button', label, 'display:block;width:100%;margin:4px 0;padding:7px 10px;background:#3a3a3a;color:#eee;border:0;border-radius:4px;cursor:pointer;text-align:left;');
        b.type = 'button';
        b.addEventListener('click', onClick);
        return b;
      };
      const pick = (mode, id) => done({ mode, id, remember: !!(remember && remember.checked) && mode !== 'custom' });
      if (info.selfId) btn('My pricelist (' + info.selfId + ')', () => pick('self', info.selfId));
      if (info.partnerId) btn((info.partnerName || 'Trade partner') + "'s pricelist (" + info.partnerId + ')', () => pick('partner', info.partnerId));
      const idRow = (placeholder, onUse) => {
        const r = add('div', '', 'display:flex;gap:6px;margin:4px 0;');
        const i = document.createElement('input');
        i.type = 'text'; i.inputMode = 'numeric'; i.placeholder = placeholder;
        i.style.cssText = 'flex:1;padding:6px;background:#111;color:#eee;border:1px solid #444;border-radius:4px;';
        const g = document.createElement('button');
        g.type = 'button'; g.textContent = 'Use';
        g.style.cssText = 'padding:6px 12px;background:#3a3a3a;color:#eee;border:0;border-radius:4px;cursor:pointer;';
        g.addEventListener('click', () => { const v = i.value.trim(); if (/^\d{1,10}$/.test(v)) onUse(v); else i.style.borderColor = '#c55'; });
        r.appendChild(i); r.appendChild(g);
      };
      if (!info.partnerId) idRow((info.partnerName || 'Partner') + "'s player ID", (v) => { if (info.partnerName) savePartnerId(info.partnerName, v); pick('partner', v); });
      idRow('Another player ID', (v) => pick('custom', v));
      const lab = add('label', '', 'display:block;margin:8px 0 4px;color:#bbb;');
      remember = document.createElement('input');
      remember.type = 'checkbox';
      lab.appendChild(remember);
      lab.appendChild(document.createTextNode(' Remember my choice (change it in Settings)'));
      btn('Skip this trade', () => done(null));
      wrap.appendChild(box);
      (document.body || document.documentElement).appendChild(wrap);
    });
  }

  // Torn's pending-trade page has no profile link for the partner, so a typed ID is
  // remembered per name (local only).
  const TRADE_PARTNERS_KEY = 'flipr_trade_partners_v1';
  function savedPartnerId(name) {
    const m = readJSON(TRADE_PARTNERS_KEY, {});
    return (m && m[normalize(name)]) || null;
  }
  function savePartnerId(name, id) {
    const m = readJSON(TRADE_PARTNERS_KEY, {});
    const o = m && typeof m === 'object' && !Array.isArray(m) ? m : {};
    o[normalize(name)] = String(id);
    writeJSON(TRADE_PARTNERS_KEY, o);
  }
  // One trade row's text ("Ammonia x1 $2,130", "10x Xanax", "Sumo Doll") -> { name, qty },
  // or null for money / empty / summary lines. Pure.
  function tradeRowItem(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t || /in trade$/i.test(t) || /^no (money|items|properties)/i.test(t) || /(?:hide|show) item values/i.test(t) || /^total value\b/i.test(t)) return null;
    const core = t.replace(/\s*\$[\d,]+(?:\.\d+)?$/, '').trim();
    let m = core.match(/^(.+?)\s*x\s*([\d,]+)$/i);
    if (m) return { name: m[1].trim(), qty: Number(m[2].replace(/,/g, '')) || 1 };
    m = core.match(/^([\d,]+)\s*x\s+(.+)$/i);
    if (m) return { name: m[2].trim(), qty: Number(m[1].replace(/,/g, '')) || 1 };
    return core ? { name: core, qty: 1 } : null;
  }

  // The prices the pending trade page showed (pricelist or hand-edited), kept per trade
  // id so the completed trade is booked with exactly those. { items:{norm:{name,unit,edited}},
  // edits:{norm:unit}, src, at }. Capped; local only.
  const TRADE_PRICES_KEY = 'flipr_trade_prices_v1';
  function loadTradeSnaps() {
    const m = readJSON(TRADE_PRICES_KEY, {});
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
  }
  function loadTradeSnap(tradeId) {
    const x = loadTradeSnaps()[String(tradeId)];
    return x && x.items && Object.keys(x.items).length ? x : null;
  }
  function saveTradeSnap(tradeId, snap) {
    const m = loadTradeSnaps();
    const key = String(tradeId);
    if (m[key] && JSON.stringify({ i: m[key].items, e: m[key].edits, s: m[key].src }) === JSON.stringify({ i: snap.items, e: snap.edits, s: snap.src })) return;
    m[key] = Object.assign({}, snap, { at: Date.now() });
    const keys = Object.keys(m).sort((a, b) => (m[a].at || 0) - (m[b].at || 0));
    while (keys.length > 40) delete m[keys.shift()];
    writeJSON(TRADE_PRICES_KEY, m);
  }
  function parsePriceInput(v) {
    const n = Number(String(v || '').replace(/[$,\s]/g, ''));
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  }

  // Pricelist prices on the PENDING trade page (trade.php#/step=view): a small tag after
  // each item and a total under each side. It only writes when the text changed, so
  // the page observer that calls this cannot loop on its own edits.
  let w3Page = { id: null, items: null, busy: false, err: null };
  let w3BarDismissed = false;
  function annotateTradePage() {
    if (!/\/trade\.php/i.test(location.pathname) || !/step=view\b/i.test(location.hash)) return;
    const mode = settings.tradePricelist;
    const cont = document.querySelector('.trade-cont');
    if (!cont || mode === 'off' || /the trade was accepted by/i.test(cont.textContent || '')) return;
    const heading = (cont.textContent || '').match(/Trade between\s+(\S+)\s+&\s+(\S+)/i);
    const self = getSelfIdentity();
    const cols = [cont.querySelector('.user.left'), cont.querySelector('.user.right')];
    if (!heading || !self || !self.name || !cols[0] || !cols[1]) return;
    const headName = (u) => {
      const h = u.querySelector('.title-black');
      return h ? h.textContent.replace(/\s+/g, ' ').replace(/\s*(?:hide|show) item values\s*$/i, '').trim() : '';
    };
    const meCol = cols.find((u) => normalize(headName(u)) === normalize(self.name));
    const themCol = cols.find((u) => u !== meCol);
    if (!meCol || !themCol) return;
    const partnerName = headName(themCol);
    const link = themCol.querySelector('a[href*="XID="]');
    const lm = link && (link.getAttribute('href') || '').match(/XID=(\d+)/);
    const partnerId = (lm && lm[1]) || savedPartnerId(partnerName);
    const id = mode === 'self' ? self.id : mode === 'partner' ? partnerId : null;
    let bar = cont.querySelector('[data-flipr-w3-bar]');
    if (!id) {
      if (w3BarDismissed) { if (bar) bar.remove(); return; }
      if (bar && bar.getAttribute('data-k') === mode + '|' + partnerName + '|' + !!partnerId) return;
      if (bar) bar.remove();
      bar = document.createElement('div');
      bar.setAttribute('data-flipr-w3-bar', '1');
      bar.setAttribute('data-k', mode + '|' + partnerName + '|' + !!partnerId);
      bar.style.cssText = 'margin:8px 0;padding:8px 10px;background:#1c1c1c;color:#eee;border:1px solid #3a3a3a;border-radius:6px;font-size:12px;';
      const say = document.createElement('div');
      say.textContent = 'FLIPR: show weav3r pricelist prices on this trade? Only the pricelist owner\'s player ID is sent to weav3r.dev.';
      bar.appendChild(say);
      const choose = (m) => { settings.tradePricelist = m; saveSettings(settings); const sel = document.getElementById('flipr-trade-pricelist'); if (sel) sel.value = m; bar.remove(); annotateTradePage(); };
      const b = (label, fn) => { const x = document.createElement('button'); x.type = 'button'; x.textContent = label; x.style.cssText = 'margin:6px 6px 0 0;padding:4px 10px;background:#3a3a3a;color:#eee;border:0;border-radius:4px;cursor:pointer;'; x.addEventListener('click', fn); bar.appendChild(x); };
      if (self.id) b('My pricelist', () => choose('self'));
      if (partnerId) b(partnerName + "'s pricelist", () => choose('partner'));
      else b(partnerName + "'s pricelist (enter ID)", () => {
        const v = String(window.prompt('Torn player ID of ' + partnerName + ' (the number in their profile link):') || '').trim();
        if (/^\d{1,10}$/.test(v)) { savePartnerId(partnerName, v); choose('partner'); }
      });
      b('Not now', () => { w3BarDismissed = true; bar.remove(); });
      b('Never', () => choose('off'));
      cont.appendChild(bar);
      return;
    }
    if (bar) bar.remove();
    if (w3Page.id !== id) w3Page = { id, items: null, busy: false, err: null };
    if (!w3Page.items) {
      if (!w3Page.busy) {
        w3Page.busy = true;
        FLIPR_W3.pricelist(id).then((r) => {
          w3Page.items = r.items || [];
          w3Page.err = r.error || null;
          w3Page.busy = false;
          annotateTradePage();
        }).catch(() => { w3Page.items = []; w3Page.busy = false; });
      }
      return;
    }
    const tm = (location.hash.match(/[?&#]ID=(\d+)/i) || [])[1] || null;
    const snapOld = tm ? loadTradeSnap(tm) : null;
    const snap = { items: {}, edits: Object.assign({}, snapOld && snapOld.edits), src: id };
    for (const col of cols) {
      let total = 0, unlisted = 0, rows = 0, edited = 0;
      for (const nameEl of col.querySelectorAll('.cont .name')) {
        if (nameEl.querySelector('[data-flipr-w3="row"] input')) continue; // being edited: leave it alone
        const c = nameEl.cloneNode(true);
        c.querySelectorAll('[data-flipr-w3]').forEach((e) => e.remove());
        const it = tradeRowItem(c.textContent);
        if (!it) continue;
        rows += 1;
        let tag = nameEl.querySelector('[data-flipr-w3="row"]');
        if (!tag) {
          tag = document.createElement('span');
          tag.setAttribute('data-flipr-w3', 'row');
          tag.style.cssText = 'margin-left:6px;font-size:11px;cursor:pointer;';
          tag.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); startTradePriceEdit(tag, nameEl, tm); });
          nameEl.appendChild(tag);
        }
        if (w3Page.err && snap.edits[normalize(it.name)] == null) continue; // list unavailable: only the total line says so
        const nk = normalize(it.name);
        const hand = snap.edits[nk];
        const unit = hand != null ? hand : pricelistUnit(w3Page.items, it.name, it.qty);
        if (unit == null) unlisted += 1;
        else { total += unit * it.qty; snap.items[nk] = { name: it.name, unit, edited: hand != null }; }
        if (hand != null) edited += 1;
        const text = unit == null ? 'w3: not listed' : 'w3 ' + money(unit * it.qty) + (hand != null ? ' \u270E' : '');
        const color = hand != null ? '#e8b44a' : '#88bbdd';
        if (tag.textContent !== text) tag.textContent = text;
        if (tag.style.color !== color) tag.style.color = color;
        let rv = nameEl.querySelector('[data-flipr-w3="revert"]');
        if (hand != null && !rv) {
          rv = document.createElement('span');
          rv.setAttribute('data-flipr-w3', 'revert');
          rv.textContent = '\u21BA';
          rv.setAttribute('aria-label', 'Put this item back to the pricelist price');
          rv.style.cssText = 'margin-left:4px;font-size:12px;color:#e8b44a;cursor:pointer;';
          rv.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); setTradeEdit(tm, nk, null); annotateTradePage(); });
          tag.after(rv);
        } else if (hand == null && rv) rv.remove();
        tag.setAttribute('aria-label', (unit == null ? 'Not on the pricelist. ' : money(unit) + ' each. ') + 'Click to set your own price for this trade.');
      }
      let sum = col.querySelector('[data-flipr-w3="total"]');
      if (!rows) { if (sum) sum.remove(); continue; }
      if (!sum) {
        sum = document.createElement('div');
        sum.setAttribute('data-flipr-w3', 'total');
        sum.style.cssText = 'color:#88bbdd;font-size:12px;padding:4px 0;';
        col.appendChild(sum);
      }
      const st = w3Page.err ? 'weav3r pricelist unavailable (' + w3Page.err + ')'
        : 'weav3r pricelist (' + id + ') total ' + money(total) + (unlisted ? ' - ' + unlisted + ' not listed' : '') + (edited ? ' - ' + edited + ' edited' : '');
      if (sum.textContent !== st) sum.textContent = st;
    }
    if (tm && Object.keys(snap.items).length) saveTradeSnap(tm, snap);
  }

  // Click a price tag to type your own unit price for that item on THIS trade (a
  // friend's discount, a markup for a stranger). Empty = back to the pricelist.
  // v = a price to use for this item on this trade, or null = back to the pricelist.
  function setTradeEdit(tradeId, nk, v) {
    const m = loadTradeSnaps();
    const cur = m[String(tradeId)] || { items: {}, edits: {}, src: w3Page.id };
    cur.edits = cur.edits || {};
    if (v == null) { delete cur.edits[nk]; if (cur.items) delete cur.items[nk]; } else cur.edits[nk] = v;
    m[String(tradeId)] = Object.assign(cur, { at: Date.now() });
    writeJSON(TRADE_PRICES_KEY, m);
  }

  function startTradePriceEdit(tag, nameEl, tradeId) {
    if (tag.querySelector('input') || !tradeId) return;
    const c = nameEl.cloneNode(true);
    c.querySelectorAll('[data-flipr-w3]').forEach((e) => e.remove());
    const it = tradeRowItem(c.textContent);
    if (!it) return;
    const nk = normalize(it.name);
    const snap = loadTradeSnap(tradeId) || { items: {}, edits: {}, src: w3Page.id };
    const cur = snap.items[nk] ? snap.items[nk].unit : '';
    tag.textContent = '';
    const inp = document.createElement('input');
    inp.type = 'text'; inp.inputMode = 'numeric'; inp.value = String(cur);
    inp.placeholder = 'price each';
    inp.style.cssText = 'width:84px;padding:1px 4px;font-size:11px;background:#111;color:#eee;border:1px solid #666;border-radius:3px;';
    tag.appendChild(inp);
    inp.focus(); inp.select();
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      if (save) setTradeEdit(tradeId, nk, parsePriceInput(inp.value));
      inp.remove();
      annotateTradePage();
    };
    inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); });
    inp.addEventListener('blur', () => finish(true));
    inp.addEventListener('click', (e) => e.stopPropagation());
  }

  const tradePricing = new Set(); // trade ids being priced, or already tried this page load
  // true = this trade is a pricelist candidate and is now being handled (the caller
  // must NOT mark it processed or toast "not auto-priced").
  // An item-for-item swap has no money to split and no fair price, so it is logged with
  // NO cost basis: what you received goes into Holdings at $0 (click its price to set
  // the real cost) and what you gave is left alone for you to sell or remove by hand.
  function recordSwapNoBasis(tradeId, theirs, gaveCount) {
    const lotsBefore = JSON.parse(JSON.stringify(lots));
    let n = 0;
    theirs.items.forEach((it, i) => {
      if (addLot(it.name, it.qty, 0, 'trade:' + tradeId, null, null, theirs.name, undefined, 'trade:' + tradeId + ':b' + i)) n += 1;
    });
    if (!n || !saveLots(lots)) {
      lots = lotsBefore;
      saveLots(lots);
      recordTradeAttempt(tradeId, 'record-failed');
      return;
    }
    markTradeProcessed(tradeId);
    recordTradeAttempt(tradeId, 'recorded-swap-no-basis', { received: n, gave: gaveCount });
    renderAll();
    showToast('FLIPR logged swap #' + tradeId + ': ' + n + ' item type(s) added to Holdings at $0. Click each price to set the cost, and sell or remove what you gave away by hand.');
  }
  function tryPricelistTrade(tradeId, mine, theirs, ctx) {
    const shape = planTradePricing(mine, theirs, []);
    if (!shape) return false;
    if (shape.kind === 'swap') {
      if (tradePricing.has(tradeId)) return true;
      tradePricing.add(tradeId);
      recordSwapNoBasis(tradeId, theirs, mine.items.length);
      return true;
    }
    if (settings.tradePricelist === 'off') return false;
    if (tradePricing.has(tradeId)) return true;
    tradePricing.add(tradeId);
    runPricelistTrade(tradeId, mine, theirs, ctx).catch((e) => { Diag.error('pricelistTrade', e); });
    return true;
  }
  async function runPricelistTrade(tradeId, mine, theirs, ctx) {
    // The prices the pending trade page showed (pricelist + any hand edits) win: no
    // prompt, no fetch. Only used when that page was open for this trade.
    const snap = loadTradeSnap(tradeId);
    let snapList = null;
    let id = null;
    let mode = settings.tradePricelist;
    if (snap) {
      snapList = Object.values(snap.items).map((x) => ({ name: x.name, buyPrice: x.unit }));
      id = snap.src;
    } else if (mode === 'ask') {
      const c = await askPricelistChoice({ tradeId, partnerName: theirs.name, partnerId: ctx.partnerId, selfId: ctx.selfId, itemTypes: mine.items.length + theirs.items.length });
      if (!c) {
        markTradeProcessed(tradeId);
        recordTradeAttempt(tradeId, 'pricelist-skipped');
        showToast('FLIPR: trade #' + tradeId + ' not priced (skipped) - log it by hand if you want it tracked');
        return;
      }
      mode = c.mode; id = c.id;
      if (c.remember) {
        settings.tradePricelist = mode;
        saveSettings(settings);
        const sel = document.getElementById('flipr-trade-pricelist');
        if (sel) sel.value = mode;
      }
    } else if (mode === 'self') id = ctx.selfId;
    else if (mode === 'partner') id = ctx.partnerId;
    if (!snap && !/^\d{1,10}$/.test(String(id || ''))) {
      recordTradeAttempt(tradeId, 'pricelist-no-id', { mode });
      showToast('FLIPR: could not read the Torn ID for the pricelist on trade #' + tradeId + ' - set Settings > Player trades to "Ask each time" to type it');
      return;
    }
    const res = snapList ? { items: snapList } : await FLIPR_W3.pricelist(id);
    if (res.error) {
      recordTradeAttempt(tradeId, 'pricelist-error', { error: res.error });
      showToast('FLIPR: no pricelist for ' + id + ' (' + res.error + ') - trade #' + tradeId + ' not priced; it retries when you reload the page');
      return;
    }
    const plan = planTradePricing(mine, theirs, res.items);
    if (plan.missing) {
      markTradeProcessed(tradeId);
      recordTradeAttempt(tradeId, 'pricelist-missing', { n: plan.missing.length });
      showToast('FLIPR: not on ' + id + "'s pricelist: " + plan.missing.slice(0, 3).join(', ') + (plan.missing.length > 3 ? ' +' + (plan.missing.length - 3) + ' more' : '') + ' - trade #' + tradeId + ' not priced');
      return;
    }
    const tsSeconds = acceptedTsSeconds(document.body ? document.body.textContent : '');
    const lotsBefore = JSON.parse(JSON.stringify(lots));
    let total = 0;
    let failed = 0;
    // Sales first, so a received copy of the same item cannot be sold in the same trade.
    plan.sales.forEach((x, i) => {
      if (recordSale(x.name, x.qty, x.proceeds, 0, 'trade', tsSeconds, null, undefined, 'trade:' + tradeId + ':s' + i)) total += x.proceeds; else failed += 1;
    });
    const made = [];
    plan.buys.forEach((b, i) => {
      const lot = addLot(b.name, b.qty, b.unitCost, 'trade:' + tradeId, null, null, undefined, undefined, 'trade:' + tradeId + ':b' + i);
      if (!lot) { failed += 1; return; }
      lot.w3 = Math.round(b.w3); // the shown weav3r price, kept as a sell reference (stamped in Holdings)
      made.push({ lot, qty: b.qty, i });
      total += b.qty * b.unitCost;
    });
    if (plan.buys.length && !saveLots(lots)) {
      lots = lotsBefore;
      saveLots(lots);
      // Sales (swap) are already booked and cannot be taken back here: mark the trade
      // done so a reload cannot book them twice.
      if (plan.sales.length) markTradeProcessed(tradeId);
      recordTradeAttempt(tradeId, 'record-failed');
      return;
    }
    for (const m of made) {
      journalEvent({ t: 'buy', key: 'trade:' + tradeId + ':b' + m.i, kind: 'trade', q: m.qty, lot: m.lot.id,
        name: normalize(m.lot.itemName), cost: Math.round(m.lot.unitCost), statsKey: m.lot.statsKey ?? null });
    }
    markTradeProcessed(tradeId);
    recordTradeAttempt(tradeId, 'recorded-pricelist', { kind: plan.kind, buys: plan.buys.length, sales: plan.sales.length, failed });
    renderAll();
    const n = plan.buys.length + plan.sales.length;
    showToast('FLIPR logged trade #' + tradeId + (snap ? ' at the prices shown on the trade (pricelist ' + id + (Object.keys(snap.edits || {}).length ? ', ' + Object.keys(snap.edits).length + ' edited' : '') + '): ' : ' priced from ' + id + "'s weav3r pricelist: ") + n + ' item' + (n === 1 ? '' : 's') + ', ' + money(total) + (failed ? ' (' + failed + ' failed)' : ''),
      plan.kind === 'buy' ? () => { for (const m of made) undoLotQty(m.lot.id, m.qty); } : undefined);
  }

  // The "14:54:57 - 03/07/26" (DD/MM/YY) stamp next to the accepted line, read as
  // epoch ms. Torn may print trade times in TCT (UTC) or in your local timezone
  // depending on your account's time setting, and the page doesn't say which, so of
  // the two readings this returns the one CLOSER to now (for a just-completed trade
  // that is the right one). null when no readable stamp is on the page.
  function acceptedTimeMs(text) {
    const m = text.match(/(\d{2}):(\d{2}):(\d{2})\s*-\s*(\d{2})\/(\d{2})\/(\d{4}|\d{2})[\s\S]{0,60}?the trade was accepted by/i);
    if (!m) return null;
    const HH = +m[1], MM = +m[2], SS = +m[3], dd = +m[4], mo = +m[5], y = m[6].length === 4 ? +m[6] : 2000 + +m[6];
    const now = Date.now();
    let best = null;
    for (const t of [new Date(y, mo - 1, dd, HH, MM, SS).getTime(), Date.UTC(y, mo - 1, dd, HH, MM, SS)]) {
      if (Number.isFinite(t) && (best == null || Math.abs(now - t) < Math.abs(now - best))) best = t;
    }
    return best;
  }

  // Unix seconds the trade was accepted (now if the stamp can't be read). Previously
  // this always read the stamp as LOCAL time, so with Torn showing TCT a sale could be
  // booked hours off - onto the wrong day in the Daily breakdown.
  function acceptedTsSeconds(text) {
    const t = acceptedTimeMs(text);
    return Math.floor((t == null ? Date.now() : t) / 1000);
  }

  // How long ago (seconds) the "trade was accepted" line is, versus now. A completed-
  // trade log page looks identical whether the trade just happened or you opened it
  // from Past Trades months later, so this is what tells auto-logging the two apart.
  // Taking the closer of the two timezone readings (see acceptedTimeMs) means a just-
  // completed trade is ~0s old, while a genuinely old trade is far past the window
  // under both. Unreadable timestamp -> 0 (treat as fresh; never drop a real trade
  // over an unparsed time).
  function tradeAgeSeconds(text) {
    const t = acceptedTimeMs(text);
    return t == null ? 0 : Math.abs(Date.now() - t) / 1000;
  }
  // Only a freshly completed trade should auto-log; older than this (under both
  // timezone readings) means you're browsing history, so record nothing.
  const TRADE_FRESH_WINDOW_SEC = 3600; // 1 hour

  // ---- Trade-reader diagnostics -------------------------------------------------
  // A completed trade that never records is otherwise a black box: the reader just
  // returns at whichever gate failed and leaves nothing behind. This keeps a tiny
  // per-trade-id record of the furthest stage readTradeLog reached and why it
  // stopped, surfaced in the debug export so a miss (a changed/mobile trade.php DOM,
  // an unresolved self-name, half-rendered columns) can be root-caused from a user's
  // export instead of guessed at. Read-only; stores short stage labels, player names
  // and a few class-name hints only - never page HTML, money, or anything sensitive.
  const recentTradeAttempts = [];
  const TRADE_ATTEMPT_LIMIT = 6;
  function recordTradeAttempt(tradeId, stage, extra) {
    try {
      const id = String(tradeId == null ? '?' : tradeId);
      let rec = recentTradeAttempts.find((r) => r.tradeId === id);
      if (!rec) {
        rec = { tradeId: id };
        recentTradeAttempts.unshift(rec);
        if (recentTradeAttempts.length > TRADE_ATTEMPT_LIMIT) recentTradeAttempts.length = TRADE_ATTEMPT_LIMIT;
      }
      rec.stage = stage;
      rec.at = new Date().toISOString();
      if (extra) Object.assign(rec, extra);
      // Mirror the furthest stage into the durable, synced trace and count it, so a
      // trade that "isn't tracked" shows its exact failing gate in the cloud doc.
      Diag.trade(rec);
      Diag.bump('tradeStage:' + String(stage));
    } catch (e) { /* diagnostics must never break the reader */ }
  }
  // When `.trade-cont` is missing, sample what trade-ish containers DO exist so a
  // changed/hashed/mobile layout is diagnosable without dumping raw HTML.
  function tradeContainerHint() {
    try {
      const nodes = Array.from(document.querySelectorAll('[class*="trade"], [class*="Trade"]')).slice(0, 5);
      const candidates = nodes.map((el) => String(el.className || el.tagName || '').slice(0, 48));
      const body = document.body ? document.body.textContent || '' : '';
      return {
        acceptedInText: /the trade was accepted by/i.test(body),
        candidates,
        hasUserLeft: !!document.querySelector('.user.left'),
        hasUserRight: !!document.querySelector('.user.right')
      };
    } catch (e) { return { error: String((e && e.message) || e) }; }
  }

  // Non-sensitive snapshot of one trade column when its side fails to resolve:
  // counts and flags only, never names, item names or amounts. Tells a later
  // export whether the column was empty, mid-render, or shaped differently.
  function tradeSideHint(userEl) {
    if (!userEl) return { present: false };
    const txt = String(userEl.textContent || '');
    return {
      present: true,
      rows: userEl.querySelectorAll ? userEl.querySelectorAll('.cont .name').length : 0,
      hasCont: !!(userEl.querySelector && userEl.querySelector('.cont')),
      moneyLine: /\$[\d,]+\s*in trade/i.test(txt),
      noMoneyLine: /no money in trade/i.test(txt),
    };
  }

  // Thin guard wrapper: a throw anywhere in the reader (getSelfIdentity,
  // parseTradeSide, addLot, recordSale) is captured as a diagnostic instead of
  // silently aborting the trade with no trace of why.
  function readTradeLog() {
    try { readTradeLogImpl(); } catch (e) { Diag.error('readTradeLog', e); }
  }

  function readTradeLogImpl() {
    if (!settings.trackTrades) { Diag.bump('tradeGate:trackTradesOff'); return; }
    // These two gates are the only places a trade can die BEFORE recordTradeAttempt, so
    // without a counter here a whole class of "trades never tracked" (a renamed/moved
    // ID= param, a Past-Trades SPA route, PDA) would leave an empty trade trace and tell
    // us nothing. Count the gate and record the URL shape (digits masked to '#') once so
    // the actual param layout is visible without a second round-trip to the user.
    if (!isTradeLogPage()) { Diag.bump('tradeGate:notLogPage'); Diag.note('tradeUrl', maskUrlShape()); return; }
    const tradeId = currentTradeId();
    if (!tradeId) { Diag.bump('tradeGate:noTradeId'); Diag.note('tradeUrl', maskUrlShape()); return; }
    if (isTradeProcessed(tradeId)) {
      // Once per trade id: this runs on every trade-page DOM change, and each note is a Diag write.
      if (readTradeLogImpl.noted !== tradeId) { readTradeLogImpl.noted = tradeId; recordTradeAttempt(tradeId, 'already-recorded'); }
      return;
    }

    const cont = document.querySelector('.trade-cont');
    if (!cont) { recordTradeAttempt(tradeId, 'no-trade-cont', { hint: tradeContainerHint() }); return; } // not rendered yet, OR the DOM changed - hint samples what IS present
    const pageText = document.body ? document.body.textContent : '';
    if (!/the trade was accepted by/i.test(pageText)) { recordTradeAttempt(tradeId, 'no-accepted-line'); return; } // not a completed/accepted trade

    const left = cont.querySelector('.user.left');
    const right = cont.querySelector('.user.right');
    if (!left || !right) { recordTradeAttempt(tradeId, 'no-user-columns', { leftFound: !!left, rightFound: !!right }); return; }

    const self = getSelfIdentity();
    if (!self || !self.name) { recordTradeAttempt(tradeId, 'no-self-identity', { selfIdFound: !!(self && self.id) }); return; } // can't tell which side is me - retry on a later load
    const norm = (s) => normalize(String(s || ''));
    // The two traders, from the authoritative "Trade between A & B" heading - used to
    // identify each column's owner despite the per-side "Hide item values" toggle that
    // current Torn concatenates onto the name header. Torn usernames carry no spaces,
    // so a single \S+ token per name is safe. No heading -> fall back to self only.
    const heading = (cont.textContent || '').match(/Trade between\s+(\S+)\s+&\s+(\S+)/i);
    const knownNames = heading ? [heading[1], heading[2]] : [self.name];
    const sides = [parseTradeSide(left, knownNames), parseTradeSide(right, knownNames)];
    if (!sides[0].resolved || !sides[1].resolved) { recordTradeAttempt(tradeId, 'sides-unresolved', { leftResolved: sides[0].resolved, rightResolved: sides[1].resolved, leftCol: tradeSideHint(left), rightCol: tradeSideHint(right) }); return; } // columns still rendering - retry, don't mark done
    let mine = null, theirs = null;
    if (norm(sides[0].name) === norm(self.name)) { mine = sides[0]; theirs = sides[1]; }
    else if (norm(sides[1].name) === norm(self.name)) { mine = sides[1]; theirs = sides[0]; }
    if (!mine) { recordTradeAttempt(tradeId, 'self-name-unmatched', { selfName: self.name, sideNames: [sides[0].name, sides[1].name] }); return; } // neither header matched my name; don't guess, don't mark done

    const tsSeconds = acceptedTsSeconds(pageText);

    // Don't log trades you're only viewing. A trade accepted more than an hour ago
    // (under either timezone reading) is Past-Trades browsing, not a live result, so
    // skip it - and leave the processed ledger untouched so re-viewing stays harmless.
    const tradeAge = tradeAgeSeconds(pageText);
    if (tradeAge > TRADE_FRESH_WINDOW_SEC) {
      recordTradeAttempt(tradeId, 'skipped-old-trade', { ageMin: Math.round(tradeAge / 60) });
      Diag.bump('tradeGate:skippedOld');
      return;
    }

    // BUY: I paid money for exactly one item type, and gave no items of my own.
    if (mine.money > 0 && mine.items.length === 0 && theirs.money === 0 && theirs.items.length === 1) {
      const it = theirs.items[0];
      const unitCost = mine.money / it.qty;
      const lotsBefore = JSON.parse(JSON.stringify(lots));
      const lotEntry = addLot(it.name, it.qty, unitCost, `trade:${tradeId}`, null, null, undefined, undefined, `trade:${tradeId}`);
      // Only a STORED lot counts as done: marking the trade first would lose it for
      // good, and a retry would add it a second time from memory.
      if (!lotEntry || !saveLots(lots)) {
        lots = lotsBefore;
        saveLots(lots);
        recordTradeAttempt(tradeId, 'record-failed');
        return;
      }
      journalEvent({ t: 'buy', key: `trade:${tradeId}`, kind: 'trade', q: it.qty, lot: lotEntry.id,
        name: normalize(lotEntry.itemName), cost: Math.round(lotEntry.unitCost), statsKey: lotEntry.statsKey ?? null });
      markTradeProcessed(tradeId);
      recordTradeAttempt(tradeId, 'recorded-buy', { item: it.name, qty: it.qty });
      renderAll();
      const verdict = judgeBuyPrice(it.name, breakeven(unitCost, currentFee()));
      const warn = verdict && verdict.underwater
        ? ` \u00B7 ABOVE your ${money(verdict.bench.unit)} sell price by ${money(-verdict.marginPerUnit)}/unit`
        : '';
      showToast(
        `FLIPR logged trade buy: ${it.qty}\u00D7 ${it.name} @ ${money(unitCost)}${warn}`,
        () => undoLotQty(lotEntry.id, it.qty)
      );
      return;
    }

    // SELL: I gave exactly one item type and got money for it (a trade has no tax).
    if (mine.items.length === 1 && mine.money === 0 && theirs.money > 0 && theirs.items.length === 0) {
      const it = mine.items[0];
      // Prefer the copies whose roll matches the trade row, so the profit is
      // booked against the copy that actually left: FIFO by name is only a guess
      // for unique weapons/armour, where each copy has its own cost.
      const prefer = it.stats ? (lot) => (lot.statsKey ?? null) === statsKeyOf(it.stats) : undefined;
      const rec = recordSale(it.name, it.qty, theirs.money, 0, 'trade', tsSeconds, null, prefer, `trade:${tradeId}`);
      if (!rec) {
        // Not stored (recordSale put Holdings back): leave the trade unmarked.
        recordTradeAttempt(tradeId, 'record-failed');
        return;
      }
      markTradeProcessed(tradeId);
      recordTradeAttempt(tradeId, 'recorded-sale', { item: it.name, qty: it.qty });
      renderAll();
      showToast(`FLIPR logged trade sale: ${it.qty}\u00D7 ${it.name} for ${money(theirs.money)} (no tax)`);
      return;
    }

    // Several item types, or an item-for-item swap: price it from a weav3r pricelist
    // when the player opts in (it asks whose list; see tryPricelistTrade).
    {
      const theirsEl = theirs === sides[0] ? left : right;
      let partnerId = null;
      for (const a of theirsEl.querySelectorAll('a[href*="XID="]')) {
        const m = (a.getAttribute('href') || '').match(/XID=(\d+)/);
        if (m) { partnerId = m[1]; break; }
      }
      if (!partnerId) partnerId = savedPartnerId(theirs.name);
      if (tryPricelistTrade(tradeId, mine, theirs, { partnerId, selfId: self.id || null })) return;
    }

    // Everything else is noted, not priced - marking it done so it can't re-toast.
    markTradeProcessed(tradeId);
    let why;
    if (mine.items.length > 1 || theirs.items.length > 1) why = 'several item types';
    else if (mine.items.length && theirs.items.length) why = 'item-for-item swap';
    else if (mine.money && theirs.money) why = 'money on both sides';
    else if (mine.items.length + theirs.items.length === 0) why = 'no items';
    else why = 'mixed items and money';
    recordTradeAttempt(tradeId, 'noted-not-priced', { why });
    showToast(`FLIPR: trade #${tradeId} not auto-priced (${why}) - log it by hand if you want it tracked`);
  }

  // Debounced entry point: trade.php is a React SPA that renders the log a moment
  // after navigation, so this is called from an observer, on hashchange, and once at
  // init; readTradeLog is idempotent (guards on the processed ledger) so extra calls
  // are harmless.
  let tradeScanScheduled = false;
  function scanTradeLog() {
    if (!/\/trade\.php/i.test(location.pathname)) return;
    startTradePoll(); // event triggers can be starved in the userscript sandbox - poll as a safety net
    if (tradeScanScheduled) return;
    tradeScanScheduled = true;
    setTimeout(() => {
      tradeScanScheduled = false;
      try { readTradeLog(); } catch (e) { log('readTradeLog failed', e); }
      try { annotateTradePage(); } catch (e) { Diag.error('annotateTradePage', e); }
    }, 400);
  }

  // Belt-and-suspenders invocation for the trade reader. Tampermonkey sandboxes the
  // script, and on Torn's trade SPA the event-based triggers can all miss (a
  // hashchange or pushState done on the page's real history never reaches our wrap),
  // so a completed trade you reach by clicking through the site could render with no
  // watcher ever calling readTradeLog. A bounded setInterval (which fires reliably in
  // the sandbox) closes that gap: it re-reads every 700ms until the trade is recorded,
  // we leave trade.php, or the cap is hit. readTradeLog self-dedupes on the processed
  // ledger and bails off trade.php, so the poll cannot double-count or leak.
  let tradePollTimer = null;
  function startTradePoll() {
    if (tradePollTimer) return;
    if (!settings.trackTrades) return;
    if (!/\/trade\.php/i.test(location.pathname)) return;
    let ticks = 0;
    tradePollTimer = setInterval(() => {
      ticks += 1;
      try { readTradeLog(); } catch (e) { log('trade poll readTradeLog failed', e); }
      const done = ticks >= 25 || !/\/trade\.php/i.test(location.pathname) ||
        (currentTradeId() && isTradeProcessed(currentTradeId()));
      if (done) { clearInterval(tradePollTimer); tradePollTimer = null; }
    }, 700);
  }

  // Persistent trade-log watcher. This used to attach a body-scoped subtree
  // MutationObserver (plus hashchange/popstate/pushState hooks) on EVERY Torn
  // page, firing scanTradeLog() on every DOM mutation site-wide - the single
  // biggest source of the PDA slowdown, since scanTradeLog only ever does
  // anything on trade.php and returned a no-op everywhere else while still
  // paying the observer cost. Now the whole watcher attaches only on trade.php,
  // so every non-trade page carries none of it. A completed trade is still
  // caught however you arrive at it (fresh load, Past-Trades click, or in-site
  // navigation) because that navigation lands you on trade.php, where this
  // arms. The short bounded trade poll (startTradePoll, trade.php-gated) remains
  // the safety net for in-sandbox nav events that can miss (the v2.41.0 reason).
  if (/\/trade\.php/i.test(location.pathname)) {
    window.addEventListener('hashchange', scanTradeLog);
    window.addEventListener('popstate', scanTradeLog);
    try {
      new MutationObserver(() => scanTradeLog())
        .observe(document.body || document.documentElement, { childList: true, subtree: true });
    } catch (e) {
      log('trade observer attach failed', e);
    }
    try {
      const wrapHist = (orig) => function () { const r = orig.apply(this, arguments); try { scanTradeLog(); } catch (e) { /* ignore */ } return r; };
      history.pushState = wrapHist(history.pushState);
      history.replaceState = wrapHist(history.replaceState);
    } catch (e) { /* history not writable - hashchange + observer still cover most cases */ }
    scanTradeLog();
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  MARKET TAX HELPER (click a listing -> price minus 5% tax, with Copy)
  ////////////////////////////////////////////////////////////////////////////
  // Read-only convenience for flipping: clicking a listing on the Item Market
  // pops a small chip showing that price minus Torn's 5% sales tax (what you
  // actually net if you sell at it), with a Copy button. See the COMPLIANCE NOTE
  // at the top - this only READS a price already on the page and copies a number
  // to the clipboard when YOU click Copy; it never fills, submits, or clicks any
  // Torn field for you.

  // Reads a listing price without ever gluing an adjacent cell's digits onto it,
  // via two rules: (1) the price is matched STRICTLY (proper thousands grouping, no
  // trailing digit) - the same fix used for purchase parsing, so a "$350" next to
  // "1 available" can never read as "$3,501"; (2) it is only read from a SHORT
  // element (a price cell), never a whole row's run-together text. Tolerates a
  // trailing word, e.g. "$611 each".
  const TAX_PRICE_RE = /\$\s*(\d{1,3}(?:,\d{3})*)(?![\d,])/;
  const TAX_PRICE_CELL_MAX_CHARS = 24;

  // Returns the price from the first LEAF price element inside `root` (root or a
  // descendant with no child elements of its own). A leaf's textContent is only its
  // own text, so a sibling cell's digits can never be concatenated in - that plus
  // strict money reads "$4,800" cleanly out of a listing row regardless of how the
  // row is otherwise structured. Searching descendants means a click anywhere in a
  // listing (its image, name, seller, Buy button) still finds that row's price cell.
  function priceInElement(root) {
    const candidates = [root, ...root.querySelectorAll('*')];
    for (const c of candidates) {
      if (c.childElementCount > 0) continue; // leaf elements only
      const text = (c.textContent || '').trim();
      if (!text || text.length > TAX_PRICE_CELL_MAX_CHARS) continue;
      const m = text.match(TAX_PRICE_RE);
      if (!m) continue;
      const n = parseInt(m[1].replace(/,/g, ''), 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  }

  // Walks up from the clicked node to the listing that holds a price cell and reads
  // it (see priceInElement). Stops once it climbs into a big multi-listing container
  // rather than guess, which also keeps the chip silent on empty-space clicks. An
  // earlier version additionally required a "buy/available" marker word at the SAME
  // level as the price to prove it was a listing; that was too strict and stopped
  // the chip firing on real listings (reported), so scoping is now done purely by
  // excluding the sidebar/header/chat in the click handler plus these size limits.
  function findMarketPriceNear(el) {
    let node = el;
    for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
      const text = node.textContent || '';
      if (text.length > 400) break; // climbed above the individual listing - stop
      const price = priceInElement(node);
      if (price != null) return price;
    }
    return null;
  }

  let taxPopoverEl = null;
  function hideTaxPopover() {
    if (taxPopoverEl) {
      taxPopoverEl.remove();
      taxPopoverEl = null;
    }
  }

  function showTaxPopover(clientX, clientY, price, afterTax) {
    hideTaxPopover();
    const pop = document.createElement('div');
    pop.id = 'flipr-tax-popover';
    pop.innerHTML = `
      <span class="flipr-tax-close" title="Dismiss">\u00D7</span>
      <div class="flipr-tax-orig">Market ${money(price)}</div>
      <div class="flipr-tax-net"><b>After 5% tax: ${money(afterTax)}</b></div>
      <button class="flipr-btn flipr-tax-copy" type="button">Copy ${money(afterTax)}</button>`;
    document.body.appendChild(pop);

    // Place near the cursor, clamped so it never spills off-screen.
    const pad = 8;
    const rect = pop.getBoundingClientRect();
    const left = Math.min(clientX + 12, window.innerWidth - rect.width - pad);
    const top = Math.min(clientY + 12, window.innerHeight - rect.height - pad);
    pop.style.left = Math.max(pad, left) + 'px';
    pop.style.top = Math.max(pad, top) + 'px';

    pop.querySelector('.flipr-tax-close').addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideTaxPopover();
    });
    const copyBtn = pop.querySelector('.flipr-tax-copy');
    copyBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      // Copy it formatted, exactly as the popover shows it ($8,141,897). A bare
      // integer was hard to read and looked wrong when pasted into chat or a DM.
      // If you ever need the raw number for a price input, strip the punctuation.
      const text = money(afterTax);
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(() => {});
      } catch (err) {
        // clipboard API unavailable - the number is still shown for manual copy
      }
      copyBtn.textContent = 'Copied!';
      setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = `Copy ${money(afterTax)}`; }, 1200);
    });
    taxPopoverEl = pop;
  }

  // The chip should only appear on a deliberate "about to buy this listing" click,
  // not on any click in the market (requested: it was too eager). For the row
  // listings that point is the Qty field you click to set how many to buy; the
  // weapon/armor grid cards have no Qty field, so there it is the Buy button / cart
  // icon. So: fire on a Qty input, or on a buy control.
  function isBuyIntentTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    if (target.closest('input')) return true; // Qty field (the numeric input)
    // A buy control: the "BUY" text button, or an icon-only buy/cart control that
    // carries the hint in its title/aria-label/class instead of visible text.
    const clickable = target.closest('a, button, [role="button"]');
    const attrs = [];
    for (const el of [target, clickable]) {
      if (!el || !el.getAttribute) continue;
      attrs.push(el.getAttribute('title') || '', el.getAttribute('aria-label') || '', el.getAttribute('class') || '');
    }
    if (/buy|cart|purchase/i.test(attrs.join(' '))) return true;
    if (clickable && /\bbuy\b/i.test(clickable.textContent || '')) return true;
    return false;
  }

  // One capture-phase, passive Item Market click handler (attached only there, see
  // the bottom wiring). It never preventDefault/stopPropagation, so it can't
  // interfere with the real page click (opening the listing, buying, etc.). It does
  // two independent jobs: capture a clicked weapon card's stats for the purchase
  // that follows, and show the after-tax chip.
  function onItemMarketClick(e) {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('#flipr-tax-popover')) return; // Copy/close handle their own clicks
    hideTaxPopover(); // any click elsewhere dismisses an open chip

    // Weapon/armor stats capture runs on EVERY buy-page click (Item Market AND
    // bazaar), independent of the tax-chip setting and of whether the click looks
    // like a "buy" - it reads the card under the click point and stashes its shown
    // Damage/Accuracy/Armor for the purchase confirmation that follows a beat later.
    // No-ops unless the click is on a real weapon/armor card, so clicking a plain
    // listing, a filter, or empty space stashes nothing.
    captureWeaponStatsFromClick(e);

    // The after-tax chip is an Item Market convenience only (a bazaar buy isn't
    // taxed the way an Item Market listing is), so it stays scoped to that page.
    if (!IS_ITEM_MARKET || !settings.marketTaxHelper) return;
    if (!isBuyIntentTarget(target)) return; // tax chip only on the Qty field or a Buy control
    // Scope to the market content by excluding our own UI and the page furniture
    // that lives on every page: the left menu/info panel (where "Money $X" is), the
    // header, and chat (where a message might contain a "$"). Uses SPECIFIC ids only
    // - broad [class*="sidebar"]/[class*="appHeader"] wildcards were dropped because
    // they could match the market content's own wrappers and silently kill every
    // click (reported: the chip stopped appearing entirely).
    if (target.closest('#flipr-panel, #flipr-tax-popover, .flipr-toast, #sidebar, #sidebarroot, #left-column, #header, #topHeaderWrapper, #chatRoot')) return;
    const price = findMarketPriceNear(target);
    if (price == null) return;
    const afterTax = Math.round(price * (1 - FEE_STANDARD));
    showTaxPopover(e.clientX, e.clientY, price, afterTax);
  }

  // Watching characterData mutations (see pageObserver below) means a single
  // real "you bought" confirmation can trigger this function several times
  // in a row - e.g. a React re-render touching nested text nodes fires the
  // observer once per node even though the final text only changed once.
  // Once a confirmation text has been processed, the EXACT same text is never
  // processed again for as long as it keeps being sighted (each sighting refreshes
  // its memory entry; entries only expire TTL after the last sighting). This is
  // what stops the slow-burn duplication (reported with a debug export: one 5x
  // Diesel purchase re-logged 18 times over ~44 minutes into a 90x row). Torn's
  // "You bought..." banner STAYS on the Item Market page and re-renders every
  // couple of minutes as the live listings update around it - each re-render is a
  // fresh mutation carrying the identical text, and the previous guard only
  // suppressed repeats for 4 seconds / 800ms. A page reload clears the banner and
  // this in-memory map together, so per-tab memory is exactly the right lifetime.
  //
  // The one real thing this can suppress: a genuine rebuy whose confirmation is
  // byte-identical (same seller, same qty, same price - the text includes all
  // three). That purchase is NOT lost: the API poll (reliable since the lookback
  // rewrite, see pollLog) stores it from its own log entry within seconds, and
  // finding no dom ticket for it, does so exactly once.
  const seenPurchaseTexts = new Map(); // exact text -> expiry (refreshed on every sighting)
  const SEEN_PURCHASE_TEXT_TTL_MS = 30 * 60 * 1000;
  function pruneSeenPurchaseTexts() {
    const now = Date.now();
    for (const [key, expiry] of seenPurchaseTexts) {
      if (expiry <= now) seenPurchaseTexts.delete(key);
    }
  }

  function tryLogPurchaseFromText(text, statsNode) {
    if (!settings.scanPageText) return;
    if (!isPurchasablePage()) return;
    if (!text) return;
    if (text.length > 300) {
      const matches = [];
      let m;
      while ((m = PURCHASE_LINE_EXTRACT_RE.exec(text))) matches.push(m[0]);

      if (matches.length > 1) {
        // A single live purchase confirmation only ever produces ONE "you
        // bought...total of $" occurrence in one mutation, even embedded in
        // a noisy blob (see the comment above PURCHASE_LINE_EXTRACT_RE).
        // Multiple occurrences landing in one mutation is the signature of a
        // list/feed widget re-rendering many past events at once (Torn's
        // header "events" dropdown does exactly this), not a fresh purchase -
        // reject the whole blob rather than risk re-logging any of several
        // already-seen purchases as fresh ones. Backstops isInsideHistoryFeed
        // for any feed container that selector list doesn't know about.
        log('skipped purchase text blob with multiple "you bought" occurrences (likely a history feed re-render)', matches.length);
        return;
      }

      if (matches.length === 1) {
        tryLogPurchaseFromText(matches[0].trim(), statsNode);
      } else {
        recordUnmatchedPurchaseText(`[${text.length} chars, no "...total of $" found] ${text.slice(0, 300)}`);
      }
      return;
    }

    pruneSeenPurchaseTexts();
    const alreadySeen = seenPurchaseTexts.has(text);
    seenPurchaseTexts.set(text, Date.now() + SEEN_PURCHASE_TEXT_TTL_MS); // record/refresh either way
    if (alreadySeen) {
      log('skipped already-processed confirmation text (persistent banner re-render)');
      return;
    }

    const mpInline = text.match(PURCHASE_CONFIRMATION_POINTS_INLINE_RE);
    if (mpInline) {
      const qty = parseInt(mpInline[1].replace(/,/g, ''), 10);
      const unitCost = parseInt(mpInline[2].replace(/,/g, ''), 10);
      if (qty && unitCost) logPurchaseIfNew('Points', qty, unitCost, 'dom-text');
      return;
    }

    const mbInline = text.match(PURCHASE_CONFIRMATION_BAZAAR_INLINE_RE);
    if (mbInline) {
      const qty = mbInline[1] ? parseInt(mbInline[1].replace(/,/g, ''), 10) : 1;
      const itemName = mbInline[2].trim();
      const total = parseInt(mbInline[3].replace(/,/g, ''), 10);
      const unitCost = qty ? total / qty : NaN;
      if (qty && itemName && Number.isFinite(unitCost)) {
        logPurchaseIfNew(itemName, qty, unitCost, 'dom-text', resolveWeaponStats(itemName, statsNode));
      }
      return;
    }

    const mp = text.match(PURCHASE_CONFIRMATION_POINTS_RE);
    if (mp) {
      const qty = parseInt(mp[1].replace(/,/g, ''), 10);
      const unitCost = parseInt(mp[2].replace(/,/g, ''), 10);
      if (qty && unitCost) logPurchaseIfNew('Points', qty, unitCost, 'dom-text');
      return;
    }

    const mb = text.match(PURCHASE_CONFIRMATION_BAZAAR_RE);
    if (mb) {
      const qty = mb[1] ? parseInt(mb[1].replace(/,/g, ''), 10) : 1;
      const itemName = mb[2].trim();
      const unitCost = parseInt(mb[3].replace(/,/g, ''), 10);
      if (qty && itemName && unitCost) {
        logPurchaseIfNew(itemName, qty, unitCost, 'dom-text', resolveWeaponStats(itemName, statsNode));
      }
      return;
    }

    const mm = text.match(PURCHASE_CONFIRMATION_MARKET_RE);
    if (mm) {
      const qty = mm[1] ? parseInt(mm[1].replace(/,/g, ''), 10) : 1;
      const itemName = mm[2].trim();
      const unitCost = parseInt(mm[3].replace(/,/g, ''), 10);
      if (qty && itemName && unitCost) {
        logPurchaseIfNew(itemName, qty, unitCost, 'dom-text', resolveWeaponStats(itemName, statsNode));
        return;
      }
    }

    const mGeneric = text.match(PURCHASE_CONFIRMATION_GENERIC_INLINE_RE);
    if (mGeneric) {
      const qty = mGeneric[1] ? parseInt(mGeneric[1].replace(/,/g, ''), 10) : 1;
      const itemName = mGeneric[2].trim();
      const total = parseInt(mGeneric[3].replace(/,/g, ''), 10);
      const unitCost = qty ? total / qty : NaN;
      if (qty && itemName && Number.isFinite(unitCost)) {
        logPurchaseIfNew(itemName, qty, unitCost, 'dom-text', resolveWeaponStats(itemName, statsNode));
        return;
      }
    }

    // Shops (foreign travel shops and city shops) have NO seller, so the wording drops
    // the "from X" that every other pattern anchors on:
    //   "You bought 28x Chamois Plushie for a total of $11,200"
    //
    // Checked LAST and ONLY on a shop page, both deliberately. With no seller clause this
    // pattern is inherently greedy, and on an Item Market confirmation
    //   "You bought 2x Erotic DVD from Illuminescense for a total of $9,035,798"
    // it captures "Erotic DVD from Illuminescense" as the item name. That is not just an
    // ugly label: the API log later records the same purchase as plain "Erotic DVD", the
    // two names do not match, the dedup guard cannot pair them, and the buy gets counted
    // TWICE. Confirmed live - it produced two 2x Erotic DVD lots at $4,517,899 from one
    // purchase. Running it after every seller-anchored pattern, and only where no seller
    // can exist, makes both failure paths impossible.
    if (isShopPage()) {
      const mShop = text.match(PURCHASE_CONFIRMATION_SHOP_RE);
      if (mShop) {
        const qty = mShop[1] ? parseInt(mShop[1].replace(/,/g, ''), 10) : 1;
        const itemName = mShop[2].trim();
        const total = parseInt(mShop[3].replace(/,/g, ''), 10);
        const unitCost = qty ? total / qty : NaN;
        if (qty && itemName && Number.isFinite(unitCost)) {
          logPurchaseIfNew(itemName, qty, unitCost, 'dom-text', resolveWeaponStats(itemName, statsNode));
          return;
        }
      }
    }

    // Contained "you bought" (the only reason this function gets called at
    // all - see scanMutationsForPurchaseText below) but matched none of the
    // known patterns.
    recordUnmatchedPurchaseText(text);
  }

  // Exposed so the single page-wide observer set up near the bottom of the
  // script (shared with price-field scanning, to avoid running two separate
  // whole-document MutationObservers) can call this per mutation batch.
  //
  // Handles two distinct kinds of DOM change: a brand new node appearing
  // (childList - what this originally only checked), and an EXISTING text
  // node's own content changing in place (characterData). The bazaar page's
  // inline confirmation turned out to be the second kind - it swaps an
  // existing label's text (e.g. "Are you sure...?" -> "You bought...")
  // rather than removing and re-inserting a whole new element, which a
  // childList-only observer never sees at all. That's why it was only ever
  // getting caught later, once the header's history dropdown rendered a
  // genuinely new set of nodes for the same event - the instant, on-page
  // path needs characterData watched too.
  // Torn's header "recent activity" dropdown (the clock icon) renders every
  // past event - including historically-worded "You bought..." rows using
  // the exact same phrasing a live confirmation uses - into a fixed
  // container, "#recent-history-wrapper .recent-history-content" (confirmed
  // via a real page dump). That dropdown can open on top of ANY page,
  // including the Bazaar/Item Market where a live purchase genuinely can
  // happen, so a page-URL check alone can't exclude it, and repeatedly
  // opening it was re-logging the same old purchases as brand new ones
  // (reported: Holdings/points qty multiplying every time it was opened).
  // Rather than keep trying to tell "historical" from "fresh" by the text
  // content (age-marker and multi-match heuristics both proved unreliable -
  // see PURCHASE_LINE_EXTRACT_RE usage above), this checks WHERE in the DOM
  // the text physically lives: anything inside that history dropdown (or the
  // events feed, or the Log page's own activity list) is never a live
  // confirmation and is skipped outright. A genuine on-page bazaar/market
  // confirmation renders inside the purchase page's own content, never
  // inside these containers, so this can't suppress a real one.
  const HISTORY_FEED_SELECTOR = '#recent-history-wrapper, .recent-history-content, #nav-events, .activity-log, #activityLog';
  function isInsideHistoryFeed(node) {
    const el = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    return !!(el && el.closest && el.closest(HISTORY_FEED_SELECTOR));
  }

  // A chat message can carry the exact "You bought Nx Item for a total of $X"
  // wording - someone pastes or shares their own transaction into faction/company
  // chat, the observer sees a brand new chat node whose text matches a
  // confirmation regex, and THEIR purchase gets logged as if it were yours
  // (reported: a faction-mate's shared buy landed in Holdings). All Torn chat
  // lives under #chatRoot (the same anchor the tax-popover exclusion uses), and a
  // genuine on-page purchase confirmation never renders inside it, so anything in
  // there is skipped outright - it can only ever be someone else's text.
  function isInsideChat(node) {
    const el = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    return !!(el && el.closest && el.closest('#chatRoot'));
  }

  function scanMutationsForPurchaseText(mutations) {
    for (const mutation of mutations) {
      if (mutation.type === 'characterData') {
        // Cheap "you bought" text test FIRST, before the DOM-walking
        // isInsideHistoryFeed(closest()) - the vast majority of mutations on a
        // busy page (chat, timers, live listings) are not purchase text, so this
        // skips the ancestor walk for all of them. The mutated text node is also
        // the anchor findWeaponStatsNear walks up from for nearby stat figures.
        const text = mutation.target.textContent;
        if (!text || !/you bought/i.test(text)) continue;
        if (isInsideHistoryFeed(mutation.target)) continue;
        if (isInsideChat(mutation.target)) continue;
        tryLogPurchaseFromText(text.trim(), mutation.target);
        continue;
      }
      for (const node of mutation.addedNodes) {
        const text = node.textContent;
        if (!text || !/you bought/i.test(text)) continue;
        if (isInsideHistoryFeed(node)) continue;
        if (isInsideChat(node)) continue;
        tryLogPurchaseFromText(text.trim(), node);
      }
    }
  }

  async function tornApiFetch(url) {
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.error) {
        const e = new Error(`Torn API ${data.error.code}: ${data.error.error}`);
        e.tornCode = data.error.code;
        throw e;
      }
      return data;
    } catch (e) {
      // The abort above is this request's own timeout, but the browser reports it as
      // a bare "signal is aborted without reason". Say what actually happened.
      if (e && e.name === 'AbortError') throw new Error(`Torn API request timed out after ${Math.round(FETCH_TIMEOUT_MS / 1000)}s`);
      throw e;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  // force: refetch even if fresh (the log named an item id the catalog lacks).
  async function ensureItemCatalog(apiKey, force) {
    // Also refetch when meta is empty (a catalog cached before the meta field existed),
    // so the Set-exchange-value tool gets item types + abroad buy prices without waiting
    // out the 24h age window.
    if (!force && Date.now() - itemCatalog.fetchedAt < ITEM_CATALOG_MAX_AGE_MS
        && Object.keys(itemCatalog.names).length
        && Object.keys(itemCatalog.meta || {}).length
        // ...and when it predates market value (Unrealized Profit needs it).
        && Object.values(itemCatalog.meta).some((m) => m && 'mv' in m)) {
      return itemCatalog;
    }
    const data = await tornApiFetch(`https://api.torn.com/torn/?selections=items&key=${apiKey}`);
    const names = {};
    const meta = {};
    // Record an item's type and foreign-shop buy price. buy_price is the base vendor
    // (abroad) price for collectibles like plushies/flowers - exactly the "bought abroad"
    // basis the Set-exchange tool falls back to. 0 means Torn lists no buy price.
    const addMeta = (id, it) => {
      meta[id] = { type: typeof it.type === 'string' ? it.type : '', buy: Number(it.buy_price) || 0,
        mv: Number(it.market_value) || 0 };
    };
    if (data.items && typeof data.items === 'object') {
      if (Array.isArray(data.items)) {
        for (const it of data.items) if (it && it.id != null) { names[it.id] = it.name; addMeta(it.id, it); }
      } else {
        for (const [id, it] of Object.entries(data.items)) {
          if (it && typeof it.name === 'string') { names[id] = it.name; addMeta(id, it); }
        }
      }
    }
    if (!Object.keys(names).length) {
      log('item catalog fetch returned no usable names', data);
      return itemCatalog; // keep whatever we had, don't overwrite with an empty map
    }
    itemCatalog = { fetchedAt: Date.now(), names, meta };
    saveItemCatalog(itemCatalog);
    return itemCatalog;
  }

  // True when a log entry names an item id the cached catalog doesn't know - a new
  // (e.g. event) item released after today's fetch. Without a refetch its buy/sale is
  // booked as "Item #id", which never matches the real name the page logged, so it
  // double-counts and its sale finds no cost.
  const CATALOG_FORCE_GAP_MS = 60 * 60 * 1000; // at most one forced refetch an hour
  let catalogForcedAt = 0;
  // Ids a forced refetch could not resolve. They never will (an event/deleted item id, or
  // a `data.item` that isn't an id at all), and without this every hour of runtime paid
  // for another whole-catalog download: a real export counted 114 forced refetches with
  // the same id still missing. In-memory only - one wasted refetch per page load at most.
  const catalogUnresolvableIds = new Set();
  function unknownCatalogIds(entries) {
    const out = [];
    for (const e of entries) {
      const d = (e && e.data) || {};
      const ids = (Array.isArray(d.items) ? d.items.map((it) => it && it.id) : []).concat(d.item);
      for (const id of ids) {
        if (id == null || itemCatalog.names[id]) continue;
        const k = String(id);
        if (catalogUnresolvableIds.has(k) || out.includes(k)) continue;
        out.push(k);
      }
    }
    return out;
  }

  function resolveItemName(id) {
    return itemCatalog.names[id] || `Item #${id}`;
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  LOGGED ITEM USE (a used drug/booster leaves Holdings with no proceeds)
  ////////////////////////////////////////////////////////////////////////////
  // Ported from the private build's inventory watch - the deduction half only.
  // A use is NEVER inferred from an inventory difference: a sale, a trade or a
  // market listing also takes stock away. Only a log entry saying the item was
  // used deducts, and it puts the cost into the "Traded for Points / Used"
  // ledger, never into profit.
  //
  // Which units it takes is decided by the last completed inventory reading
  // (Settings > Purchase detection > Check inventory): units that reading showed
  // OUTSIDE Holdings are spent first, and only the shortfall comes off Holdings
  // oldest-lot-first as a kind:'used' disposal (undoable). No reading at all ->
  // nothing deducted: guessing "all of it is tracked" would take cost basis for
  // units FLIPR never tracked.
  const INVENTORY_SNAPSHOT_KEY = 'flipr_inventory_v1';

  // { at, untracked: { lowercasedName: qty } }, computed at read time from the
  // inventory totals minus what Holdings held THEN. Anchoring on held-at-read
  // (not on live Holdings) is what stops a later use from inventing untracked
  // stock: deducting a use lowers Holdings, and comparing the old reading with
  // the new Holdings would call that difference untracked.
  function loadInventorySnapshot() {
    const s = readJSON(INVENTORY_SNAPSHOT_KEY, null);
    if (!s || typeof s !== 'object' || !s.at || !s.untracked || typeof s.untracked !== 'object') return null;
    return s;
  }
  function saveInventorySnapshot(snap) {
    return writeJSON(INVENTORY_SNAPSHOT_KEY, snap);
  }
  // Builds the snapshot from one completed inventory read. A category that failed
  // is simply absent, which makes its units look tracked (untracked 0): the
  // conservative direction - a use then takes cost basis off Holdings instead of
  // spending stock for free.
  function buildInventorySnapshot(rows) {
    const held = {};
    for (const l of lots) { const k = normalize(l.itemName); held[k] = (held[k] || 0) + (Number(l.qty) || 0); }
    const inv = {};
    for (const r of rows || []) { const k = normalize(r.name); inv[k] = (inv[k] || 0) + (Number(r.amount) || 0); }
    const untracked = {};
    for (const k of Object.keys(inv)) untracked[k] = Math.max(0, inv[k] - (held[k] || 0));
    return { at: Date.now(), untracked };
  }

  // A log entry that consumed items, from the live v2 shapes the private build
  // reads:  "Item use <name>" data.item = item id, one entry per use
  //         "Crime use items ..." data.items_used = { itemId: qty }
  // Pure shape test, so the id can be claimed before anything is recorded.
  function isLogUseEntry(entry) {
    const d = (entry && entry.details) || {};
    const title = String(d.title || '');
    if (/^item use /i.test(title)) return true;
    return /^crime use items/i.test(title) && !!(entry.data && entry.data.items_used && typeof entry.data.items_used === 'object');
  }
  function parseLogUse(entry) {
    const d = (entry && entry.details) || {};
    const data = (entry && entry.data) || {};
    const title = String(d.title || '');
    const out = [];
    if (/^item use /i.test(title)) {
      const name = itemCatalog.names[Number(data.item)] || title.replace(/^item use /i, '').trim();
      if (name) out.push({ name, qty: 1 });
    } else if (data.items_used && typeof data.items_used === 'object') {
      for (const [id, qty] of Object.entries(data.items_used)) {
        const name = itemCatalog.names[Number(id)];
        const n = Number(qty) || 0;
        if (name && n > 0) out.push({ name, qty: n });
      }
    }
    return out;
  }

  // One detected use of `qty`: spend stock the reading showed outside Holdings
  // first (that spent counter is saved, so a reload cannot spend it again), and
  // only the shortfall off Holdings.
  function applyLogUse(itemName, qty, tsMs, logId) {
    qty = Number(qty);
    if (!(qty > 0)) return null;
    const snap = loadInventorySnapshot();
    if (!snap) return null;
    const key = normalize(itemName);
    const untracked = Number(snap.untracked[key]) || 0;
    let left = qty;
    let snapSaved = false;
    if (untracked > 0) {
      const take = Math.min(left, untracked);
      snap.untracked[key] = untracked - take;
      snapSaved = saveInventorySnapshot(snap);
      left -= take;
    }
    if (left <= 0) return true; // all from stock outside Holdings: handled, not a failure
    const rec = takeHoldingAsUsed(itemName, left, tsMs, logId);
    // The Holdings take failed: put the untracked units back, or the retry would
    // spend them again and this use would vanish.
    if (!rec && snapSaved) {
      snap.untracked[key] = untracked;
      saveInventorySnapshot(snap);
    }
    return rec;
  }

  function takeHoldingAsUsed(itemName, qty, tsMs, logId) {
    const lotsBefore = JSON.parse(JSON.stringify(lots)); // restore point: the take mutates lots in place
    const open = lots.filter((l) => l.qty > 0 && String(l.itemName).toLowerCase() === String(itemName).toLowerCase()).sort((a, b) => a.ts - b.ts);
    let left = qty;
    const snap = [];
    for (const l of open) {
      if (left <= 0) break;
      const take = Math.min(left, Number(l.qty) || 0);
      if (take <= 0) continue;
      l.qty -= take; left -= take;
      const s = JSON.parse(JSON.stringify(l));
      s.id = `${l.id}:used:${Date.now()}:${snap.length}`;
      s.qty = take;
      snap.push(s);
    }
    if (!snap.length) return null;
    lots = lots.filter((l) => l.qty > 0);
    const cost = snap.reduce((n, l) => n + l.qty * l.unitCost, 0);
    const rec = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: Number(tsMs) || Date.now(), itemName, statsKey: snap[0].statsKey ?? null,
      qty: snap.reduce((n, l) => n + l.qty, 0), cost,
      kind: 'used', pointsValue: 0, lots: snap,
    };
    if (logId != null) rec.logId = String(logId);
    disposals.push(rec);
    // Holdings first, the record second, and back out of both if either write fails:
    // a saved row without the Holdings change would make Undo ADD the items, and a
    // Holdings change without the row would lose the deduction with nothing to undo.
    if (!saveLots(lots)) {
      lots = lotsBefore;
      disposals.pop();
      noteBatchSave(false);
      return null;
    }
    if (!saveDisposals()) {
      disposals.pop();
      lots = lotsBefore;
      saveLots(lots); // best effort: if this also fails, in-memory and storage differ
      noteBatchSave(false);
      return null;
    }
    if (rec.logId) {
      journalEvent({ t: 'use', key: rec.logId, name: normalize(itemName), disp: rec.id,
        lots: Object.fromEntries(snap.map((s) => [s.id.split(':used:')[0], s.qty])) });
    }
    return rec;
  }

  // 'points market' is a guess at the category string, unverified against a
  // real log entry - if it's wrong this category just never matches (falls
  // through to the normal "skipped" diagnostic list below), no harm done.
  // 'shops' covers the city shops - Torn files them under category "Item shop buy"
  // (type 4200) with an `area` field. A real sample was area:103 (a city shop).
  const PURCHASE_LOG_CATEGORIES = new Set(['item market', 'bazaars', 'points market', 'shops']);

  // Flat single-item shop buys, recognized by EXACT log-type id rather than the
  // category string. 4200 = "Item shop buy" (city shops). 4201 = "Item abroad Buy"
  // (foreign/travel shops) is a DISTINCT type whose category string was NOT verified
  // to be 'shops' - the earlier code assumed one 'shops' category covered abroad too,
  // which would silently skip 4201 on the API path (a suspect for the reported
  // "missed some purchases"). Matching by type id makes the flat-shop branch below
  // fire for abroad buys whatever category string Torn stamps on them. Both share the
  // flat { item, quantity, cost_each, cost_total, area } data shape. If a live 4201
  // pull later shows a different shape, add an explicit branch; type-id recognition
  // is still correct for routing it here instead of dropping it as "not a purchase".
  const FLAT_SHOP_LOG_TYPE_IDS = new Set([4200, 4201]);

  // data.log turned out ambiguous from a browser JSON-tree view alone - it
  // could be a real array or an object keyed by opaque/numeric-looking IDs
  // (Torn's v1 log endpoint used the latter). Handling both defensively:
  // an unconfirmed shape here previously meant the poller ran cleanly every
  // cycle, advanced its watermark, and silently logged zero purchases no
  // matter what was actually bought (reported: real purchases never showed
  // up over a ~15-minute test window with no errors surfaced anywhere).
  function extractLogEntries(data) {
    const raw = data && data.log;
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object') return Object.values(raw);
    return [];
  }

  // Diagnostic snapshot of the most recent poll, surfaced in the debug
  // export so a miss can be root-caused from a pasted export instead of
  // guessed at - see buildDebugExport() below.
  let lastPollDebug = { at: null, since: null, fetchedCount: null, matchedCount: 0, skipped: [], error: null };

  // Log-shape capture. The API user log carries Museum exchanges
  // (plushies/flowers -> points) and player trades ("Trade completed" / "Trade
  // money outgoing" / "Trade items incoming"), but FLIPR skips them (they are
  // neither a purchase nor a market-sale type id). To build auto-detection -
  // move a museum exchange's items into the disposals ledger with the points
  // gained, and record a completed trade - we need the exact log TYPE ID and the
  // raw `data` object of one real entry of each kind (Torn does not publish a
  // schema for `data`; it must be read off a live entry). This grabs ONE full
  // example per distinct type id into the debug export: museum exchanges, trades,
  // and any sell FLIPR does not recognise yet (an abroad sell). Capture-only,
  // read-only, test-build-only: it changes nothing about what the poll records.
  const LOG_SHAPE_SAMPLE_LIMIT = 24;
  const logShapeSamples = [];
  function captureLogShape(entry, details, category, title, typeId) {
    try {
      const isTrade = category === 'trades' || /trade/.test(title);
      const isMuseum = category === 'museum' || /museum/.test(title);
      // A sell Torn logged that FLIPR does not recognise (the abroad/travel shop
      // sell has never been sampled, see SALE_LOG_TYPE_IDS): keep one example per
      // type id so its details.id and data shape can be read straight from a
      // player's debug export instead of asking them for an API log paste.
      const isUnhandledSell = !isTrade && !isMuseum && /sell|sold/.test(title) && !SALE_LOG_TYPE_IDS.has(typeId);
      if (!isTrade && !isMuseum && !isUnhandledSell) return;
      // These entries are never marked processed, so the rolling lookback re-sees
      // them every poll - dedup by type id (title as a fallback) so the sample
      // cannot grow unbounded; just count repeats.
      const key = Number.isFinite(typeId) ? 't' + typeId : 'x' + String(title || 'unknown');
      const existing = logShapeSamples.find((s) => s._key === key);
      if (existing) { existing.seen++; return; }
      if (logShapeSamples.length >= LOG_SHAPE_SAMPLE_LIMIT) return;
      logShapeSamples.push({
        _key: key,
        logTypeId: Number.isFinite(typeId) ? typeId : null,
        title: details.title,
        category: details.category,
        seen: 1,
        // The complete entry exactly as Torn returned it - data/params/log/id/timestamp.
        raw: entry,
      });
    } catch (e) { /* diagnostics must never break the poll */ }
  }

  // Whether processLogEntries will claim this entry's log id. Mirrors the claim sites in
  // the loop below (sale, museum, purchase) WITHOUT side effects, so the whole batch's
  // ids can be claimed and saved before any record is written. Keep the two in step.
  function reloadLedgers() {
    lots = loadLots();
    salesData = loadSales();
    pointsLots = loadPointsStats();
    sellBench = loadSellBench();
    disposals = loadDisposals();
  }
  // Only when storage really changed: reloading replaces the row objects the panel's
  // buttons hold, so every reload has to be followed by a redraw.
  let ledgerSig = null;
  function reloadLedgersIfChanged() {
    const sig = [STORAGE_KEY, SALES_KEY, POINTS_STATS_KEY, DISPOSALS_KEY, SELL_BENCH_KEY].map((k) => Store.get(k, '')).join('\u0001');
    if (sig === ledgerSig) return;
    ledgerSig = sig;
    reloadLedgers();
    renderAll();
  }
  function logEntryWillBeClaimed(entry) {
    const details = entry.details || {};
    const category = String(details.category || '').toLowerCase();
    const title = String(details.title || '').toLowerCase();
    const typeId = Number(details.id);
    if (SALE_LOG_TYPE_IDS.has(typeId)) return true;
    if (typeId === MUSEUM_EXCHANGE_LOG_TYPE_ID) return true;
    if (FLAT_SHOP_LOG_TYPE_IDS.has(typeId)) return true;
    if (isLogUseEntry(entry)) return true;
    return PURCHASE_LOG_CATEGORIES.has(category) && /buy|purchase/.test(title);
  }

  function processLogEntries(entries) {
    let maxTimestamp = logState.lastTimestamp;
    let matchedCount = 0;
    const skipped = [];
    // Oldest first, so lots are recorded in the order they actually happened.
    const sorted = [...entries].sort((a, b) => a.timestamp - b.timestamp);

    // Claim before record. Every id this batch will write is claimed and SAVED here,
    // before a single lot/sale/points record exists. On the PDA a page navigation can
    // reload the script between a record's save and the ledger save; the next load then
    // re-reads the last 15 minutes, sees those entries as new, and records them again.
    // Persisting the ledger first means a sale or lot can never reach storage without
    // the memory that it was already recorded. If the ledger cannot be saved (storage
    // full), nothing is recorded at all: the in-memory claims are rolled back, the
    // watermark stays put, and the next tick tries again.
    const claimedThisBatch = new Set();
    for (const entry of sorted) {
      const id = entry.id;
      if (id === undefined || id === null || id === '') continue;
      if (isLogIdProcessed(id)) continue;
      if (!logEntryWillBeClaimed(entry)) continue;
      if (markLogIdProcessed(id)) claimedThisBatch.add(String(id));
    }
    if (processedLogIdsDirty) {
      if (!saveProcessedLogIds(processedLogIds)) {
        for (const id of claimedThisBatch) {
          const at = processedLogIds.indexOf(id);
          if (at >= 0) processedLogIds.splice(at, 1);
          processedLogIdSet.delete(id);
        }
        processedLogIdsDirty = false;
        setLogStatus("Paused: can't save (storage full)");
        return { matchedCount: 0, skipped: [], paused: true };
      }
      processedLogIdsDirty = false;
    }

    // The claimed-id list was saved once for the whole batch above, not once per entry:
    // a 300-entry import used to rewrite the ~40 KB list 300 times and make every other
    // open tab reload it 300 times. All of this runs synchronously, so nothing can read
    // storage between an entry's lot write and the batch save.
    const processedThisBatch = new Set();
    // The raw stored ledgers as they were before the entry now being recorded, so a
    // failed write can undo that one entry and nothing recorded ahead of it.
    let entryBefore = [];
    let journalBefore = 0;
    logBatchActive = true;
    logBatchSaveFailed = false;
    try {
    for (const entry of sorted) {
      if (logBatchSaveFailed) break;
      maxTimestamp = Math.max(maxTimestamp, entry.timestamp);
      if (importCutoffMs) importEntryTsMs = (Number(entry.timestamp) || 0) * 1000;

      // Durable idempotency (the "once stored, never stored again" guarantee for
      // the API path): an entry id already turned into a lot is never processed
      // again - across reloads, overlapping polls, or another open tab that got
      // to it first. This is what makes appending safe the way BUSTR's rebuild-
      // from-log model is safe by construction. Entries with no id (unexpected)
      // fall through to the watermark alone, exactly as before this ledger existed.
      // Ids claimed above for THIS batch are processed once (a repeat of the same id
      // inside the batch is skipped), even though the ledger already contains them.
      const entryId = entry.id;
      const hasEntryId = entryId !== undefined && entryId !== null && entryId !== '';
      if (hasEntryId) {
        const k = String(entryId);
        if (claimedThisBatch.has(k)) {
          if (processedThisBatch.has(k)) continue;
          processedThisBatch.add(k);
          entryBefore = [STORAGE_KEY, SALES_KEY, POINTS_STATS_KEY, DISPOSALS_KEY, SELL_BENCH_KEY, PENDING_TICKETS_KEY]
            .map((key) => [key, Store.get(key, null)]);
          journalBefore = journalRead().length;
        } else if (isLogIdProcessed(entryId)) {
          continue;
        }
      }

      const details = entry.details || {};
      const category = String(details.category || '').toLowerCase();
      const title = String(details.title || '').toLowerCase();
      const typeId = Number(details.id);
      // Grab a full example of Museum/Trade entries (which skip below)
      // so their type id + data shape can be read from the debug export. No-op for
      // everything else; never alters routing.
      captureLogShape(entry, details, category, title, typeId);
      // A city-shop (4200) or abroad (4201) buy, recognized by type id. These
      // bypass the category/title purchase gate below so an abroad buy whose
      // category string is not 'shops' is still captured, not skipped.
      const isFlatShopType = FLAT_SHOP_LOG_TYPE_IDS.has(typeId);

      // Sales (realized profit) are detected by EXACT log-type id, confirmed off the
      // live log - no title-regex guessing. Claim the id first (same rule as buys)
      // so no reload/re-poll/other-tab can ever record the same sale twice. Handled
      // before the purchase check below, which would otherwise skip a sell as
      // "not a purchase".
      if (SALE_LOG_TYPE_IDS.has(typeId)) {
        if (hasEntryId) markLogIdProcessed(entryId);
        // Counters answer the PozoLMS-shaped question directly: a device with
        // saleEntrySeen > 0 but saleEntryRecorded == 0 is a sell-parsing/recording
        // bug (the id was already claimed above, so the sale is otherwise lost with
        // no trace); saleEntrySeen == 0 means this account simply had no market
        // sells and any missing sales are the player-trade path instead.
        Diag.bump('saleEntrySeen');
        const stored = Diag.guard('processSaleEntry', () => processSaleEntry(entry, typeId));
        if (stored) { matchedCount++; Diag.bump('saleEntryRecorded'); }
        else {
          Diag.bump('saleEntryDropped');
          if (skipped.length < 20) skipped.push({ title: details.title, category: details.category, typeId, rawData: entry.data });
          // The abroad shop sell's data shape is unconfirmed (only its type id is
          // known), so an unparsed 4211 must not stay claimed forever: give the id
          // back and a later parser fix can still import it. The entry is re-seen
          // on every poll, and nothing was recorded (recordSale rejects before it
          // touches anything), so no duplicate is possible.
          if (hasEntryId && typeId === SALE_TYPE_SHOP_ABROAD) unmarkLogIdProcessed(entryId);
        }
        continue;
      }

      // Museum exchange (type 7000): move the consumed plushies/flowers/
      // artifact out of Holdings into the disposals ledger, points pre-filled. Claim the
      // id first (same rule as sales/buys) so no re-poll or other open tab can ever
      // double-apply it. Guarded so a parse slip can never break the poll. See
      // processMuseumExchange / museumSetMatcher.
      if (typeId === MUSEUM_EXCHANGE_LOG_TYPE_ID) {
        Diag.bump('museumSeen');
        if (hasEntryId) markLogIdProcessed(entryId);
        const museumRec = Diag.guard('processMuseumExchange', () => processMuseumExchange(entry));
        if (museumRec) matchedCount++;
        continue;
      }

      // A logged item use (a drug/booster consumed): neither a sale nor a purchase.
      // Claim the id first (same rule as sales/buys) so no re-poll or other open tab
      // can deduct the same use twice, then take it off Holdings (see applyLogUse).
      // Skipped while replaying old entries: the inventory reading is from today, so
      // an old use would be judged against stock it never touched.
      if (isLogUseEntry(entry)) {
        Diag.bump('logUseSeen');
        if (hasEntryId) markLogIdProcessed(entryId);
        if (importCutoffMs) { Diag.bump('logUseSkippedImport'); continue; }
        const uses = parseLogUse(entry);
        let applied = 0;
        for (const u of uses) {
          const rec = Diag.guard('applyLogUse', () => applyLogUse(u.name, u.qty, (Number(entry.timestamp) || 0) * 1000, entry.id));
          if (rec) { applied++; matchedCount++; Diag.bump('logUseApplied'); }
        }
        // Nothing was deducted: hand the id back so a later poll retries it.
        // After a PARTIAL success it stays claimed - a retry would deduct the
        // succeeded items a second time.
        if (!applied && hasEntryId) unmarkLogIdProcessed(entryId);
        continue;
      }

      // Matches "buy" or "purchase" in the title - the only confirmed real
      // sample used "Item market buy", but a Bazaar purchase's exact title
      // has never been observed live, so this stays deliberately broad.
      if (!isFlatShopType && (!PURCHASE_LOG_CATEGORIES.has(category) || !/buy|purchase/.test(title))) {
        if (skipped.length < 20) skipped.push({ title: details.title, category: details.category, typeId });
        log('log entry skipped (not a purchase)', details.title, details.category);
        continue;
      }

      // This IS a purchase entry - claim its id now, before logging its items, so
      // no later poll/reload/tab can ever turn it into a second lot regardless of
      // how (or whether) each of its items parses below.
      if (hasEntryId) markLogIdProcessed(entryId);

      // Points market buys are a single flat purchase (quantity/cost_each/
      // cost_total directly on `data`), confirmed against a real log entry:
      // { seller, quantity: 30, cost_each: 31200, cost_total: 936000,
      // listing_id }. Handled separately from item market/bazaar, which use
      // an items[] array of {id, qty, cost_each} instead - assuming every
      // purchase category shared that same items[] shape was the earlier
      // bug here (confirmed via a debug export: points market buys always
      // fell through to "skipped" because they have no items array at all).
      if (category === 'points market') {
        const data = entry.data || {};
        const qty = Number(data.quantity) || 0;
        const unitCost = Number(data.cost_each ?? (data.cost_total != null && qty ? data.cost_total / qty : NaN));
        if (qty && Number.isFinite(unitCost)) {
          matchedCount++;
          logPurchaseIfNew('Points', qty, unitCost, `api-log:${entry.id}`, undefined, undefined, undefined, entry.timestamp * 1000);
        } else {
          // Unparsed purchase shape: hand the id back so a later poll (or a fixed parser
          // behind "Import missed logs") can still record this buy - see
          // unmarkLogIdProcessed.
          Diag.bump('purchaseUnparsed');
          if (hasEntryId) unmarkLogIdProcessed(entryId);
          if (skipped.length < 20) skipped.push({ title: details.title, category: details.category, rawData: entry.data });
        }
        continue;
      }

      // Shops log a SINGLE item flat on `data`, with no items[] array at all:
      //   { item: 172, quantity: 1, cost_each: 95, cost_total: 95, area: 103 }
      // confirmed from a real "Item shop buy" (type 4200) entry. Same flat shape as the
      // points market, and handled here for the same reason: without it, every shop
      // purchase falls into the "no items[] array" skip below and is lost silently.
      // Also handles abroad buys (type 4201) via isFlatShopType, even if their
      // category string is not 'shops' - see FLAT_SHOP_LOG_TYPE_IDS above.
      if (category === 'shops' || isFlatShopType) {
        // Dedicated counter so a post-rollout debug export can confirm abroad
        // buys are being caught on the API path (closes the "missed purchases"
        // question with evidence rather than a guess).
        if (typeId === 4201) Diag.bump('abroadSeen');
        const data = entry.data || {};
        const qty = Number(data.quantity) || 0;
        const unitCost = Number(data.cost_each ?? (data.cost_total != null && qty ? data.cost_total / qty : NaN));
        if (data.item != null && qty && Number.isFinite(unitCost)) {
          matchedCount++;
          logPurchaseIfNew(resolveItemName(data.item), qty, unitCost, `api-log:${entry.id}`, undefined, undefined, undefined, entry.timestamp * 1000);
        } else {
          Diag.bump('purchaseUnparsed');
          if (hasEntryId) unmarkLogIdProcessed(entryId);
          if (skipped.length < 20) skipped.push({ title: details.title, category: details.category, rawData: entry.data });
        }
        continue;
      }

      const items = entry.data && entry.data.items;
      if (!Array.isArray(items)) {
        // Known purchase category (title/category matched) but no items[]
        // array - a shape mismatch we haven't seen yet. Captures the raw
        // payload so the next miss like this is diagnosable straight from a
        // debug export instead of needing a fresh live API pull every time.
        // The id goes back: a shape we cannot read today must not be claimed
        // forever (see unmarkLogIdProcessed).
        Diag.bump('purchaseUnparsed');
        if (hasEntryId) unmarkLogIdProcessed(entryId);
        if (skipped.length < 20) skipped.push({ title: details.title, category: details.category, rawData: entry.data });
        log('log entry skipped (purchase category but no items[] array)', details.title, details.category);
        continue;
      }
      // CONFIRMED against a real "Bazaar buy" (type 1225) log entry: the cost fields sit
      // on `data`, NOT on each item. The items[] entries carry only {id, uid, qty}:
      //   data: { seller, items: [{id:428, uid:0, qty:1}], cost_each: 16819999,
      //           cost_total: 16819999 }
      // Reading cost off the item alone therefore produced NaN for every bazaar purchase
      // and dropped it silently - a Casino Pass bought from a bazaar never reached
      // Holdings even though the log entry existed and passed the category/title filter.
      const dataCostEach = Number(entry.data.cost_each);
      const dataCostTotal = Number(entry.data.cost_total);
      const totalQty = items.reduce((n, it) => n + (Number(it.qty) || 0), 0);
      const matchedBeforeItems = matchedCount;

      for (const item of items) {
        const qty = Number(item.qty) || 0;
        // Per-item fields win when present (the "Item market buy" shape), then fall back
        // to the entry-level ones. cost_total covers the whole purchase, so it divides by
        // the total quantity, not this item's.
        const unitCost = Number(
          item.cost_each
          ?? item.price
          ?? (item.cost_total != null && qty ? item.cost_total / qty : undefined)
          ?? (Number.isFinite(dataCostEach) ? dataCostEach : undefined)
          ?? (Number.isFinite(dataCostTotal) && totalQty ? dataCostTotal / totalQty : NaN)
        );
        if (!qty || !Number.isFinite(unitCost)) {
          // Known purchase category/title and a real items[] array, but this
          // particular item's cost fields didn't parse - previously silently
          // dropped with no trace at all (confirmed via a debug export:
          // fetchedCount:2, matchedCount:0, skipped:[] - a poll that fetched
          // real entries but left zero record of why none of them logged).
          // Captured here the same way every other skip reason already is.
          if (skipped.length < 20) skipped.push({ title: details.title, category: details.category, rawItem: item });
          continue;
        }
        matchedCount++;
        // item.uid (per-copy instance id, null for stackables) rides along so a
        // later sale can match this exact copy - see consumeLotsForSale.
        logPurchaseIfNew(resolveItemName(item.id), qty, unitCost, `api-log:${entry.id}`, undefined, item.uid, entry.data && entry.data.seller, entry.timestamp * 1000);
      }
      // A real items[] array where not one item yielded a qty + cost: same unknown
      // shape as the branch above, so the id goes back instead of being burned.
      if (matchedCount === matchedBeforeItems) {
        Diag.bump('purchaseUnparsed');
        if (hasEntryId) unmarkLogIdProcessed(entryId);
      }
    }
    } finally {
      // Belt and braces: a later claim can leave the ledger dirty (only when a huge
      // batch evicted an early id from the FIFO while processing). Save it, and clear
      // the flag only once the save actually succeeded, so a failure is retried.
      if (processedLogIdsDirty) {
        if (saveProcessedLogIds(processedLogIds)) processedLogIdsDirty = false;
      }
      logBatchActive = false;
      journalEndBatch(logBatchSaveFailed ? journalBefore : undefined);
    }
    // A sale or lot whose write failed (finding G1). The entry's id is claimed, so the
    // log can never retry it on its own: this has to be undone here or the sale is lost.
    // Same pause as a ledger that could not be saved - claims rolled back, watermark left
    // alone, "Paused: can't save", next tick re-fetches the batch. The half-written
    // in-memory state is dropped for the storage copies so a retry cannot double-count.
    if (logBatchSaveFailed) {
      logBatchSaveFailed = false;
      // Entries before the failing one are stored: they stay claimed.
      const stored = new Set([...processedThisBatch].slice(0, -1));
      for (const [key, raw] of entryBefore) {
        try { if (raw == null) Store.del(key); else if (Store.get(key, null) !== raw) Store.set(key, raw); } catch (e) { log('batch restore failed', key, e); }
      }
      for (const id of claimedThisBatch) {
        if (stored.has(id)) continue;
        const at = processedLogIds.indexOf(id);
        if (at >= 0) processedLogIds.splice(at, 1);
        processedLogIdSet.delete(id);
      }
      processedLogIdsDirty = false;
      // The claims reached storage before the record failed; write the rollback back too,
      // or a page reload would load them again and the paused entry would never retry.
      saveProcessedLogIds(processedLogIds);
      reloadLedgers();
      setLogStatus("Paused: can't save (storage full)");
      return { matchedCount: 0, skipped: [], paused: true };
    }
    if (maxTimestamp > logState.lastTimestamp) {
      logState = { lastTimestamp: maxTimestamp };
      saveLogState(logState);
    }
    return { matchedCount, skipped };
  }

  let logPollInFlight = false;
  let lastPollOkSec = 0; // start time of this page load's last successful poll (see pollLog)
  // Set once Torn rejects the key outright (incorrect key / access level too low).
  // Torn warns that hammering the API with a bad key can get your IP temporarily
  // banned, so once a poll comes back with a fatal key error we stop polling
  // entirely instead of retrying every 5s forever. Cleared only when a new key is
  // saved (see the Save handler in renderApiKeySection). Ported from BUSTR.
  let logPollFatalError = false;
  // Consecutive failed polls (transient errors only: network/HTTP/timeout). A short
  // exponential backoff stops a flaky connection from hammering Torn every 5 s and
  // filling the debug export with the same error; a success, or Scan now (force),
  // clears it. Capped at a minute, far inside the 15-min rolling lookback, so a
  // backed-off poll cannot miss a purchase.
  let pollFailStreak = 0;
  let pollBackoffUntil = 0;
  function pollBackoffMs(streak) {
    // 5 s, 10 s, 20 s, 40 s, then the 60 s cap: the first failure costs nothing,
    // and a long outage settles at one request a minute.
    return Math.min(60000, LOG_POLL_INTERVAL_MS * Math.pow(2, Math.min(Math.max(streak, 1) - 1, 4)));
  }

  // ---- First-run backfill (Traskki, 2026-11-18) --------------------------------
  // A fresh install only looks back 15 min, so everything bought before install
  // had no cost and its later sale showed no profit. Once, for a NEW user only (no
  // sales recorded, nothing added by hand), page through the BACKFILL_DAYS before
  // FLIPR's first record and replay those entries through the normal processLogEntries
  // path, oldest first, so buys become lots and sales match against them.
  // New users only because on-page (DOM) buys and API buys are not cross-deduped:
  // the window ends 2 min before the earliest lot/disposal/points lot, so it can
  // never overlap anything FLIPR already recorded.
  function loadBackfillState() {
    const p = readJSON(BACKFILL_KEY, {});
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  }
  function saveBackfillState(st) {
    return writeJSON(BACKFILL_KEY, st);
  }
  const BACKFILL_TAB_ID = Math.random().toString(36).slice(2, 10);

  // Every log entry in [fromSec, toSec], paging back from the newest (Torn returns
  // newest first, 100 per call). toSec 0 = up to now. Used by both the first-run
  // backfill and the live poll: a single limit=100 call silently dropped everything
  // older than the newest 100 after a gap (hidden tab, PDA manual scan, busy busting).
  // stopSec: stop paging once a page reaches this time too (the live poll passes
  // "where my last good poll already looked", so a busy account doesn't page the
  // whole 15-min window every 5 s).
  async function fetchLogRange(apiKey, fromSec, toSec, onPage, stopSec) {
    const all = [];
    const seen = new Set();
    let cursor = toSec || Infinity;
    let pages = 0;
    let capped = false;
    for (;;) {
      if (onPage) onPage(pages + 1);
      const toPart = Number.isFinite(cursor) ? `&to=${cursor}` : '';
      const data = await tornApiFetch(`https://api.torn.com/v2/user/log?key=${apiKey}&from=${fromSec}${toPart}&limit=100`);
      pages++;
      const got = extractLogEntries(data);
      let oldest = Infinity;
      let added = 0;
      for (const e of got) {
        const k = e && e.id != null ? String(e.id) : JSON.stringify(e); // id-less rows must not collide
        if (!seen.has(k)) { seen.add(k); all.push(e); added++; }
        const t = Number(e && e.timestamp);
        if (t < oldest) oldest = t;
      }
      // Done when the page wasn't full or reached the window start. `to` is
      // inclusive, so the next page restarts AT the oldest second (ids dedupe the
      // overlap); a page with nothing new means that second alone overflows a
      // page, so step past it.
      if (got.length < 100 || !(oldest > Math.max(fromSec, stopSec || 0))) break;
      if (pages >= BACKFILL_MAX_PAGES) { capped = true; break; }
      cursor = added > 0 && oldest < cursor ? oldest : Math.min(cursor, oldest) - 1;
      await new Promise((r) => setTimeout(r, BACKFILL_PAGE_GAP_MS));
    }
    return { entries: all, pages, capped };
  }
  function backfillEligible(st) {
    if (st.done || (Number(st.attempts) || 0) >= 3) return false;
    if ((Number(salesData && salesData.totals && salesData.totals.salesCount) || 0) > 0) return false;
    if (loadProcessedLogIds().length > 0) return false;
    if (lots.some((l) => l && l.source === 'manual-add')) return false;
    return true;
  }

  // force: the Settings button. It ignores the new-user gates and re-reads the last
  // BACKFILL_DAYS ending now, but every entry already in the processed-id ledger is
  // still skipped by processLogEntries, so only misses are recorded.
  async function runFirstRunBackfill(apiKey, force) {
    let st = loadBackfillState();
    if (!force && !backfillEligible(st)) return null;
    // One tab at a time: every open Torn tab runs its own poll. Claim a lock; the
    // claim is re-checked before replaying, so of two tabs that raced, only the last
    // writer imports (the other sees a foreign lock and backs off).
    if (st.lockId && st.lockId !== BACKFILL_TAB_ID && Number(st.lockUntil) > Date.now()) return { busy: true };
    const prevAttempts = Number(st.attempts) || 0;
    // The normal window is pinned on the first claim and reused. Recomputing it on a
    // re-run (a run whose results didn't save) slid it back a week each time, because
    // imported lots carry their real, older buy time in ts. Their id starts with the
    // ms they were CREATED, so "FLIPR's first record" uses whichever is later.
    // A forced run always looks at the last week ending now.
    const nowSec = Math.floor(Date.now() / 1000);
    let toSec = force ? nowSec : (Number(st.to) > 0 ? Number(st.to) : 0);
    if (!toSec) {
      const firstMs = [].concat(lots, disposals, pointsLots).reduce((m, r) => {
        const made = parseInt(String(r && r.id), 10);
        const t = Math.max(Number(r && r.ts) || 0, made > 1e12 ? made : 0);
        return t > 0 && t < m ? t : m;
      }, Infinity);
      toSec = Number.isFinite(firstMs) ? Math.min(nowSec, Math.floor(firstMs / 1000) - 120) : nowSec;
    }
    // The attempt counts at the claim, so a run that completes but can't save its
    // done flag stops after 3 tries instead of re-importing every 5 minutes. A forced
    // run does not spend one of those tries and does not touch the pinned window.
    st = Object.assign({}, st, { lockId: BACKFILL_TAB_ID, lockUntil: Date.now() + 5 * 60 * 1000 });
    if (!force) Object.assign(st, { to: toSec, attempts: prevAttempts + 1 });
    // A claim that can't be saved means nothing the import books could be saved either.
    if (!saveBackfillState(st)) return { error: 'could not save the import state (storage full)' };
    const fromSec = toSec - BACKFILL_DAYS * 86400;
    let all, pages, capped;
    try {
      ({ entries: all, pages, capped } = await fetchLogRange(apiKey, fromSec, toSec,
        (n) => setLogStatus(force
          ? `Re-reading your last ${BACKFILL_DAYS} days of log entries, page ${n}...`
          : `Importing your last ${BACKFILL_DAYS} days of buys and sales (one time only)... page ${n}`)));
    } catch (e) {
      const unlocked = Object.assign({}, st, { lockId: null, lockUntil: 0 });
      if (e && (e.tornCode === 2 || e.tornCode === 16)) { saveBackfillState(Object.assign(unlocked, { attempts: prevAttempts })); throw e; } // pollLog's key handling; a bad key isn't a try
      st = Object.assign(unlocked, { lastError: String(e && e.message).slice(0, 120) });
      saveBackfillState(st);
      Diag.error('backfill', e);
      return { error: String(e && e.message) };
    }
    // Another tab may have finished it, or taken the lock, while this one was paging.
    const latest = loadBackfillState();
    if (latest.lockId !== BACKFILL_TAB_ID) return { busy: true };
    if (!force && latest.done) return null;

    processedLogIds = loadProcessedLogIds();
    processedLogIdSet = new Set(processedLogIds);
    const idsBefore = processedLogIds.slice();
    const before = new Set(idsBefore);
    const prevLogState = Object.assign({}, logState);
    const salesBefore = Number(salesData.totals.salesCount) || 0;
    importQuiet = true;
    importCutoffMs = toSec * 1000;
    let replayPaused = false;
    try {
      const replay = processLogEntries(all);
      replayPaused = !!(replay && replay.paused);
    } finally {
      importQuiet = false;
      importCutoffMs = 0;
      importEntryTsMs = 0;
    }
    // The id ledger could not be saved, so nothing was recorded: do not mark the import
    // done (that would strand the week) and do not save a ledger or watermark. Release
    // the lock and take back this try too, so a full device cannot burn one of the three
    // attempts on a run that booked nothing (the restore save is best effort).
    if (replayPaused) {
      saveBackfillState(Object.assign({}, st, { lockId: null, lockUntil: 0, attempts: prevAttempts }));
      return { paused: true };
    }
    // Old entries must not move the live watermark (it would widen the next poll).
    logState = prevLogState;
    saveLogState(logState);
    const fresh = processedLogIds.filter((id) => !before.has(id));
    // A forced re-read keeps the order processLogEntries left (imported ids newest): put
    // first, a full ledger trimmed them all off and the next press booked them again.
    if (!force) {
      // First run only: imported ids go FIRST in the FIFO ledger, so they are evicted before
      // live ones.
      let ledger = fresh.concat(idsBefore);
      if (ledger.length > PROCESSED_LOG_IDS_MAX) ledger = ledger.slice(ledger.length - PROCESSED_LOG_IDS_MAX);
      processedLogIds = ledger;
      processedLogIdSet = new Set(ledger);
      saveProcessedLogIds(ledger);
    }
    const sales = (Number(salesData.totals.salesCount) || 0) - salesBefore;
    if (force) {
      // Keep the normal run's done/pinned window untouched; record this run alongside it.
      st = Object.assign({}, st, { lockId: null, lockUntil: 0,
        lastForced: { at: Date.now(), from: fromSec, to: toSec, pages, capped, fetched: all.length, imported: fresh.length, sales } });
      saveBackfillState(st);
      log('forced backfill done', st.lastForced);
      renderAll();
      showToast(`FLIPR re-read your log: ${fresh.length} missed entries imported` +
        (sales ? ` (${sales} sales)` : '') + (capped ? ' (busy week: only the newest part fit).' : '.'));
      return { imported: fresh.length, sales, capped };
    }
    st = { done: true, at: Date.now(), from: fromSec, to: toSec, pages, capped, fetched: all.length,
      imported: fresh.length, sales, attempts: Number(st.attempts) || 0 };
    saveBackfillState(st);
    log('first-run backfill done', st);
    renderAll();
    if (fresh.length) {
      showToast(`FLIPR imported ${fresh.length} buy/sell entries from the ${BACKFILL_DAYS} days before you installed it` +
        (capped ? ' (busy week: only the newest part fit).' : '.'));
    }
  }

  // Only one open tab auto-polls: every visible Torn window used to call the API 12
  // times a minute for the same data, against Torn's 100/min per-player cap that other
  // scripts share. A tab polls while it holds this short lease and renews it each tick;
  // a hidden or closed tab stops renewing, so another visible tab takes over within
  // POLL_LEASE_MS. Two tabs racing for a free lease both poll once - harmless, the
  // log-id ledger dedupes - and the loser backs off next tick. Device-local (not synced).
  const POLL_LEASE_KEY = 'flipr_poll_lease_v1';
  const POLL_LEASE_MS = 15000;
  function takePollLease() {
    let lease = null;
    try { lease = JSON.parse(Store.get(POLL_LEASE_KEY, 'null')); } catch (e) { /* treat as free */ }
    const now = Date.now();
    if (lease && lease.id !== BACKFILL_TAB_ID && Number(lease.until) > now) return false;
    try { Store.set(POLL_LEASE_KEY, JSON.stringify({ id: BACKFILL_TAB_ID, until: now + POLL_LEASE_MS })); } catch (e) { /* poll anyway */ }
    return true;
  }

  // force: a user-asked check (Scan now, key just saved) - skips the lease.
  async function pollLog(force) {
    const apiKey = getApiKey();
    if (logPollFatalError) return 'the API key was rejected';
    if (!apiKey || document.hidden) return;
    if (!force && Date.now() < pollBackoffUntil) return;
    // Lease before the in-flight check, so a long catch-up poll keeps renewing it
    // and another tab doesn't start a second catch-up in parallel.
    if (!force && !takePollLease()) return;
    if (logPollInFlight) return;
    logPollInFlight = true;
    try {
      await ensureItemCatalog(apiKey);
      // First run only: import the week before install BEFORE the live window, so
      // sales the live poll sees can match stock bought before FLIPR was installed.
      await runFirstRunBackfill(apiKey);
      // Rolling lookback, NOT a watermark (see LOG_POLL_LOOKBACK_SECONDS for why a
      // watermark silently loses late-published purchase entries). Re-fetching the
      // same window every poll is safe: purchase entries already stored are skipped
      // by the processed log-id ledger, non-purchase entries just re-classify as
      // skips. The watermark is still tracked, and when it is OLDER than the
      // lookback start (tab was closed for a while) the fetch starts from it
      // instead, so purchases made in that gap are backfilled too.
      const lookbackStart = Math.floor(Date.now() / 1000) - LOG_POLL_LOOKBACK_SECONDS;
      const since = logState.lastTimestamp
        ? Math.min(logState.lastTimestamp + 1, lookbackStart)
        : lookbackStart;
      // Pages back past the newest 100 when the window holds more (after a gap). One
      // call in the normal case; capped at BACKFILL_MAX_PAGES (4,000 entries).
      // After a good poll in this page load, only page back to 5 min before it (far
      // past Torn's ~26 s publish lag); the first poll after a load catches up fully.
      const pollStartSec = Math.floor(Date.now() / 1000);
      const { entries, capped } = await fetchLogRange(apiKey, since, 0, null, lastPollOkSec ? lastPollOkSec - 300 : 0);
      if (capped) Diag.bump('pollCapped');
      const unknownCatalog = unknownCatalogIds(entries);
      if (unknownCatalog.length && Date.now() - catalogForcedAt > CATALOG_FORCE_GAP_MS) {
        catalogForcedAt = Date.now();
        Diag.bump('catalogForced');
        await ensureItemCatalog(apiKey, true);
        // Still missing after a fresh full catalog: it will never resolve, so remember it
        // instead of paying for another whole-catalog download an hour from now.
        for (const id of unknownCatalog) if (!itemCatalog.names[id]) catalogUnresolvableIds.add(id);
      }
      // Refresh the durable dedup ledger from storage first, so a purchase that
      // another open tab (every tab runs its own poll on the same key) already
      // logged and recorded is skipped here instead of double-counted.
      processedLogIds = loadProcessedLogIds();
      processedLogIdSet = new Set(processedLogIds);
      reloadLedgersIfChanged(); // record on top of what that tab stored, not over it
      const { matchedCount, skipped, paused } = processLogEntries(entries);
      if (paused) {
        // Nothing was recorded because the id ledger could not be saved. Leave the
        // status message processLogEntries set ("Paused: can't save...") and do not
        // mark the poll successful, so the next tick does a full re-fetch and retries.
        lastPollDebug = { at: new Date().toISOString(), since, fetchedCount: entries.length, matchedCount: 0, skipped: [], error: 'paused: storage full' };
        return 'paused: storage full';
      }
      lastPollOkSec = pollStartSec;
      pollFailStreak = 0;
      pollBackoffUntil = 0;
      lastPollDebug = { at: new Date().toISOString(), since, fetchedCount: entries.length, matchedCount, skipped, error: null };
      setLogStatus(`Last checked ${new Date().toLocaleTimeString()}.`);
    } catch (e) {
      log('pollLog failed', e);
      lastPollDebug = { at: new Date().toISOString(), since: null, fetchedCount: null, matchedCount: 0, skipped: [], error: e.message };
      // Key errors are permanent and rare: always worth a debug entry.
      if (e && (e.tornCode === 2 || e.tornCode === 16)) Diag.error('pollLog', e);
      // Torn code 2 = incorrect key, 16 = access level too low. Both are
      // permanent for this key (a typo, a revoked key, or a key without the
      // `log` selection), not a transient network blip - so stop the auto-poll
      // instead of hammering the API with a key it will keep rejecting. Any
      // other error (network/HTTP/timeout) is left transient: the next tick
      // retries normally.
      if (e && e.tornCode === 16) {
        // The key is real but can't read the log (a Limited/Public key). Re-entering
        // the same key won't help, so point straight at the pre-filled key builder.
        // Reported: a player with a Limited key had to ask in chat what to do.
        logPollFatalError = true;
        apiKeyRejected = 16;
        refreshStatusLine();
        setLogStatus(
          'This key can\'t read your buy/sell log (Limited and Public keys can\'t). Auto-check paused. Make a key FLIPR can use, then paste it in Settings:',
          { href: CUSTOM_KEY_URL, text: 'Make a FLIPR key' }
        );
      } else if (e && e.tornCode === 2) {
        logPollFatalError = true;
        apiKeyRejected = 2;
        refreshStatusLine();
        setLogStatus(`API key rejected (${e.message}). Auto-check paused - re-enter your key in Settings.`);
      } else {
        pollFailStreak++;
        pollBackoffUntil = Date.now() + pollBackoffMs(pollFailStreak);
        // One debug entry per failing streak: the same network error every 5 s used
        // to fill the export's error list with hundreds of identical lines.
        if (pollFailStreak === 1) Diag.error('pollLog', e);
        setLogStatus(`Error: ${e.message}`);
      }
      return e.message;
    } finally {
      logPollInFlight = false;
    }
  }

  // Do NOT poll the instant the DOM appears. On a reload that is precisely when Torn
  // is building the page and every other userscript is starting up, and piling an API
  // call plus its processing onto that window is what makes a reload feel frozen.
  // A few seconds' grace costs nothing: the poll uses a rolling lookback, so a late
  // start cannot miss a purchase.
  const POLL_START_DELAY_MS = 4000;
  function startLogPolling() {
    // Manual-scan mode (PDA default): no poll on page load and no repeating
    // interval - this is the "scan on a button, not constantly / not a random
    // scan on every refresh" request. Capture is the instant on-page detection
    // (if on, it catches a buy as it happens) plus the "Scan now" button, which
    // runs pollLog() on demand. Desktop (manualScan off) is unchanged.
    if (settings.manualScan || logPollTimerStarted) return;
    logPollTimerStarted = true;
    setTimeout(() => {
      pollLog();
      // each tick re-checks manualScan, so switching it on stops the
      // auto-poll without a reload (the interval stays, idle).
      setInterval(() => { if (!settings.manualScan) pollLog(); }, LOG_POLL_INTERVAL_MS);
    }, POLL_START_DELAY_MS);
  }
  var logPollTimerStarted = false;

  ////////////////////////////////////////////////////////////////////////////
  ////  AUTO-DETECT: sell/listing price field
  ////////////////////////////////////////////////////////////////////////////
  // Best-effort heuristic: find a text/number input whose own attributes (or
  // nearby label text) suggest it's a price field, then check whether the
  // surrounding container's text names exactly one item we hold. If so, wire
  // the Sell Check panel to that item and poll the input's value (covers
  // both native typing and another script setting .value programmatically,
  // which may not fire an 'input' event).

  let boundPriceInput = null;
  let pricePollHandle = null;

  // Requires the input's OWN attributes to say "price" - deliberately drops
  // the weaker "nearby text says price" checks that used to fire on totally
  // unrelated inputs on busy pages like the Item Market browse view (report:
  // bound to a stray input there and produced a nonsense multi-million loss
  // figure from garbage price/qty values it picked up off that page).
  function looksLikePriceField(input) {
    const haystack = [
      input.name, input.id, input.placeholder, input.getAttribute('aria-label'),
    ].filter(Boolean).join(' ').toLowerCase();
    return /price/.test(haystack);
  }

  // Only ever looks inside an actual open dialog/modal - no fallback to
  // "form" or the input's own parent, since those match far too much of a
  // normal page (see looksLikePriceField comment above for why that matters).
  function findListingDialog(input) {
    return input.closest('[role="dialog"], .modal');
  }

  function findQtyNear(input, container) {
    const candidates = container.querySelectorAll('input[type="number"], input[type="text"]');
    for (const c of candidates) {
      if (c === input) continue;
      const haystack = [c.name, c.id, c.placeholder, c.getAttribute('aria-label')]
        .filter(Boolean).join(' ').toLowerCase();
      if (/qty|quantity/.test(haystack)) return c;
    }
    return null;
  }

  function bindPriceInput(input, lotEntry, dialog) {
    if (boundPriceInput === input) return;
    unbindPriceInput();
    boundPriceInput = input;
    log('bound to price input', input, 'matched lot', lotEntry.itemName, lotEntry.id);

    if (panel.classList.contains('flipr-collapsed')) {
      panel.classList.remove('flipr-collapsed');
      $('#flipr-toggle').textContent = '\u25BE';
      applyPanelPosition(); // same reason as the header toggle: restore the window's own on-screen spot
    }
    $('#flipr-check-item').value = lotEntry.id;

    const qtyInput = findQtyNear(input, dialog);
    const sync = () => {
      // If the listing dialog got closed, the input is still technically a
      // live object but detached from the page - stop polling it instead of
      // running forever every 600ms until some other dialog happens to bind.
      if (!document.contains(input)) {
        unbindPriceInput();
        return;
      }
      if (document.hidden) return; // tab backgrounded - nothing to sync against right now
      $('#flipr-check-price').value = input.value.replace(/[^0-9.]/g, '');
      if (qtyInput && qtyInput.value) $('#flipr-check-qty').value = qtyInput.value.replace(/[^0-9.]/g, '');
      renderSellCheckResult();
    };
    input.addEventListener('input', sync);
    input._fliprSync = sync;
    pricePollHandle = setInterval(sync, 600);
    sync();
  }

  function unbindPriceInput() {
    if (boundPriceInput && boundPriceInput._fliprSync) {
      boundPriceInput.removeEventListener('input', boundPriceInput._fliprSync);
    }
    if (pricePollHandle) clearInterval(pricePollHandle);
    boundPriceInput = null;
    pricePollHandle = null;
  }

  function scanForPriceField() {
    if (document.hidden) return; // tab backgrounded - nothing to bind to right now
    if (!getDisplayEntries().length) return;
    if (boundPriceInput && document.contains(boundPriceInput)) return; // already bound and still on page
    const inputs = document.querySelectorAll('input[type="text"], input[type="number"], input:not([type])');
    for (const input of inputs) {
      if (!looksLikePriceField(input)) continue;
      const dialog = findListingDialog(input);
      if (!dialog) continue; // only bind inside an actual open listing dialog, never on a browse/listing page
      const entry = matchEntryInText(dialog.textContent);
      if (entry) {
        bindPriceInput(input, entry, dialog);
        return;
      }
    }
  }

  let scanDebounce = null;
  const debouncedScan = () => {
    clearTimeout(scanDebounce);
    scanDebounce = setTimeout(scanForPriceField, 800);
  };

  // Page type computed once (a fresh page load re-runs this whole script, so it
  // never changes mid-life). Used to attach heavy per-page listeners only where
  // they can actually do something, instead of on every Torn page.
  const IS_ITEM_MARKET = isItemMarketPage();
  // The observer is needed anywhere you can BUY (the purchasable pages, for the
  // instant confirmation scan) or LIST something for sale (those same pages plus
  // the Items page, where an inventory sell can start - for the Sell Check
  // price-field auto-detect). Everywhere else it is not attached.
  const OBSERVE_THIS_PAGE = isPurchasablePage() || /\/item\.php/i.test(location.pathname);

  // The whole-document observer (purchase-text detection + sell-dialog price-field
  // detection) is the script's one hot path: with `characterData` + `subtree` it
  // fires on every chat message, timer tick, and live-listing update. Attaching it
  // only on buy/sell pages means the majority of Torn browsing costs nothing. The
  // API poll below still runs on every page, so a purchase is caught even if you
  // navigate away immediately. `characterData` is needed alongside `childList` so a
  // label's text changing in place (the bazaar page's inline confirmation) is seen
  // too, not just whole new nodes appearing.
  if (OBSERVE_THIS_PAGE) {
    const pageObserver = new MutationObserver((mutations) => {
      if (document.hidden) return;
      scanMutationsForPurchaseText(mutations);
      debouncedScan();
    });
    // documentElement rather than body for the same defensive reason the panel is
    // appended to it above: observing null throws, and observing <html> covers body
    // once it is parsed anyway, subtree included.
    pageObserver.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
    debouncedScan();
    // Catch up immediately on returning to the tab, rather than waiting for the
    // next incidental page mutation to trigger a rescan.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) debouncedScan();
    });
  }

  startLogPolling();

  // If the user has cloud sync on, reconcile with their cloud copy now that all
  // in-memory state and the panel are up (newest-device-wins; see CLOUD SYNC).
  CloudSync.initFromLoad();

  // Buy-page click handler: captures a clicked card's Damage/Accuracy/Armor (Item
  // Market AND bazaar) and, on the Item Market only, shows the after-5%-tax chip
  // (passive, read-only - see onItemMarketClick). Attached on every purchasable
  // page so bazaar buys get their stats too; the tax-chip portion self-gates to the
  // Item Market. Capture phase so the chip from a previous click is dismissed even
  // when the new click lands on a stopPropagation-ing element; Escape also closes it.
  if (isPurchasablePage()) {
    document.addEventListener('click', onItemMarketClick, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hideTaxPopover();
    });
  }

  ////////////////////////////////////////////////////////////////////////////
  ////  MARKET QUALITY OVERLAY (Item Market + Bazaar + Items page + Display Case)
  ////////////////////////////////////////////////////////////////////////////
  //
  // Draws a "Q %" quality badge and the bonus percentages onto each weapon/armour
  // listing so you can read the quality of what you are buying or holding at a
  // glance. FLIPR's own card readers do the reading; the base-stat numbers and the
  // quality formula are facts about the game, not code borrowed from anywhere.
  //
  // Quality is DERIVED, never fetched from an item-info API: Torn already renders
  // each listing's damage/accuracy (or armour) on the tile, and a fixed 0%-quality
  // base value per item is known, so quality is just how far above base this copy
  // sits:
  //     weapon: ((dmg - baseDmg) + (acc - baseAcc)) * 10
  //     armour: (armour - baseArmour) * 20
  //
  // Data sources per page - both read-only, both adding ZERO API calls:
  //   Bazaar      pure DOM. The item ID is in the tile's image URL; damage/
  //               accuracy/armour and the bonuses are on the tile.
  //   Item Market the newer React tiles carry no item ID, so the page's OWN
  //               responses (the sid=iMarket calls Torn already makes) are read via
  //               a pass-through fetch wrapper into an in-memory cache of
  //               {id, price, stats, bonuses}, and each tile is matched to it by
  //               price + stats. That cache is EPHEMERAL - never written to storage,
  //               never reused for anything else, capped in size, gone on reload -
  //               which is the boundary Torn staff confirmed is acceptable. The
  //               wrapper only observes; it never blocks or alters a response.
  //
  // If another quality-overlay script has already tagged a listing (a known marker
  // class), FLIPR steps aside on that tile so the two never draw over each other.

  // Base (0%-quality) Damage per item ID. Torn's own values (facts); keep in step
  // with the game as new weapons ship or their listings simply show no badge.
  const MQ_BASE_DAMAGE = {
    1: 17, 2: 16, 3: 20, 4: 11, 5: 21, 6: 25, 7: 28, 8: 34, 9: 40, 10: 61,
    11: 58, 12: 28, 13: 29, 14: 32, 15: 36, 16: 44, 17: 48, 18: 52, 19: 55, 20: 59,
    21: 64, 22: 41, 23: 39, 24: 45, 25: 48, 26: 56, 27: 55, 28: 59, 29: 61, 30: 64,
    31: 67, 63: 72, 76: 52, 98: 59, 99: 33, 100: 64, 108: 65, 109: 77, 110: 27, 111: 39,
    146: 65, 147: 22, 170: 60, 173: 24, 174: 50, 175: 1, 177: 61, 189: 42, 217: 57, 218: 35,
    219: 63, 223: 69, 224: 23, 225: 56, 227: 38, 228: 50, 230: 18, 231: 60, 232: 62, 233: 61,
    234: 31, 235: 22, 236: 35, 237: 62, 238: 29, 240: 78, 241: 50, 243: 30, 244: 15, 245: 13,
    247: 52, 248: 62, 249: 46, 250: 50, 251: 53, 252: 49, 253: 27, 254: 47, 255: 67, 289: 70,
    290: 70, 291: 70, 292: 70, 346: 40, 359: 16, 360: 53, 382: 75, 387: 67, 388: 74, 391: 57,
    393: 14, 395: 61, 397: 71, 398: 69, 399: 68, 400: 63, 401: 26, 402: 51, 438: 18, 439: 19,
    440: 1, 483: 42, 484: 46, 485: 40, 486: 38, 487: 39, 488: 37, 489: 35, 490: 46, 539: 36,
    545: 79, 546: 76, 547: 78, 548: 77, 549: 80, 599: 60, 600: 61, 604: 43, 605: 45, 612: 65,
    613: 47, 614: 60, 615: 64, 632: 48, 790: 5, 792: 17, 805: 18, 830: 95, 831: 54, 832: 21,
    837: 66, 838: 63, 839: 60, 844: 15, 845: 58, 846: 56, 850: 58, 871: 5, 874: 68, 1053: 41,
    1055: 35, 1056: 40, 1152: 76, 1153: 74, 1154: 73, 1155: 70, 1156: 68, 1157: 69, 1158: 62,
    1159: 51, 1173: 37, 1231: 29, 1255: 54, 1257: 1, 1296: 27
  };
  const MQ_BASE_ACCURACY = {
    1: 55, 2: 57, 3: 52, 4: 62, 5: 45, 6: 55, 7: 60, 8: 52, 9: 58, 10: 23,
    11: 52, 12: 53, 13: 52, 14: 56, 15: 54, 16: 58, 17: 51, 18: 49, 19: 38, 20: 36,
    21: 30, 22: 63, 23: 65, 24: 51, 25: 51, 26: 52, 27: 47, 28: 55, 29: 47, 30: 45,
    31: 41, 63: 28, 76: 24, 98: 24, 99: 57, 100: 24, 108: 43, 109: 39, 110: 52, 111: 51,
    146: 49, 147: 15, 170: 24, 173: 55, 174: 56, 175: 54, 177: 53, 189: 54, 217: 49, 218: 63,
    219: 55, 223: 52, 224: 52, 225: 62, 227: 48, 228: 48, 230: 22, 231: 46, 232: 50, 233: 55,
    234: 52, 235: 59, 236: 55, 237: 56, 238: 52, 240: 25, 241: 57, 243: 57, 244: 39, 245: 55,
    247: 55, 248: 53, 249: 47, 250: 53, 251: 51, 252: 62, 253: 41, 254: 52, 255: 39, 289: 54,
    290: 54, 291: 54, 292: 54, 346: 63, 359: 50, 360: 57, 382: 62, 387: 63, 388: 45, 391: 65,
    393: 54, 395: 60, 397: 28, 398: 50, 399: 57, 400: 35, 401: 33, 402: 60, 438: 42, 439: 43,
    440: 63, 483: 52, 484: 41, 485: 54, 486: 45, 487: 43, 488: 41, 489: 48, 490: 24, 539: 55,
    545: 38, 546: 47, 547: 46, 548: 45, 549: 36, 599: 48, 600: 41, 604: 45, 605: 48, 612: 52,
    613: 63, 614: 62, 615: 52, 632: 48, 790: 29, 792: 57, 805: 55, 830: 45, 831: 53, 832: 54,
    837: 36, 838: 60, 839: 45, 844: 45, 845: 53, 846: 52, 850: 50, 871: 59, 874: 57, 1053: 65,
    1055: 49, 1056: 47, 1152: 42, 1153: 44, 1154: 40, 1155: 45, 1156: 36, 1157: 49, 1158: 39,
    1159: 56, 1173: 67, 1231: 59, 1255: 52, 1257: 59, 1296: 58
  };
  const MQ_BASE_ARMOUR = {
    32: 20, 33: 32, 34: 34, 49: 31, 50: 36, 176: 23, 178: 30, 332: 38, 333: 40, 334: 42,
    348: 10, 538: 25, 640: 32, 641: 34, 642: 30, 643: 30, 644: 34, 645: 30, 646: 24, 647: 20,
    648: 20, 649: 20, 650: 20, 651: 38, 652: 38, 653: 38, 654: 38, 655: 35, 656: 45, 657: 45,
    658: 45, 659: 45, 660: 44, 661: 44, 662: 44, 663: 44, 664: 44, 665: 46, 666: 46, 667: 46,
    668: 46, 669: 46, 670: 49, 671: 49, 672: 49, 673: 49, 674: 49, 675: 40, 676: 52, 677: 52,
    678: 52, 679: 52, 680: 55, 681: 55, 682: 55, 683: 55, 684: 55, 848: 32, 1164: 38, 1165: 50,
    1166: 50, 1167: 50, 1168: 50, 1174: 39, 1307: 53, 1308: 53, 1309: 53, 1310: 53, 1311: 53,
    1355: 48, 1356: 48, 1357: 48, 1358: 48, 1359: 48
  };

  // Bonuses with a fixed effect and no percentage (shown as a bare name).
  const MQ_FIXED_BONUSES = new Set(['Smash', 'Sleep', 'Storage']);
  // Tier colours by how close to the top of its range the quality is (0-100%
  // normalised): weak -> strong. Two palettes so the badge reads on either theme.
  const MQ_TIER = {
    dark: ['#e4e4e4', '#57efea', '#c286ff', '#ffd700'],
    light: ['#717171', '#009590', '#8e19c1', '#e37100']
  };
  const MQ_CACHE_MAX = 1500;

  const mqCache = [];            // ephemeral Item Market listings (see section header)
  let mqProcessed = new WeakMap(); // tile -> last drawn signature, so a redraw is a no-op
  let mqStarted = false;
  let mqRaf = 0;

  // Item Market quality filter (HIGHLIGHT-only, non-destructive): glow the tiles whose
  // derived Q% is >= a minimum (and, optionally, that carry a named bonus). Torn's own
  // filters cannot target our Q%, so this fills that gap; it only marks tiles, never
  // hides or reorders them. State persists through Store (so IndexedDB when it is on);
  // the old direct-localStorage value is adopted once.
  const MQ_FILTER_KEY = 'mq_filter_v1'; // Store adds the flipr_ prefix: flipr_mq_filter_v1 on disk
  let mqFilter = { on: false, minQ: 0, bonus: '' };
  try {
    let raw = Store.get(MQ_FILTER_KEY, null);
    if (raw == null) {
      raw = localStorage.getItem(LS_PREFIX + MQ_FILTER_KEY);
      if (raw != null) Store.set(MQ_FILTER_KEY, raw);
    }
    const s = JSON.parse(raw || 'null');
    if (s && typeof s === 'object') mqFilter = { on: !!s.on, minQ: +s.minQ || 0, bonus: String(s.bonus || '') };
  } catch (e) { /* defaults */ }
  function mqSaveFilter() { try { Store.set(MQ_FILTER_KEY, JSON.stringify(mqFilter)); } catch (e) { /* ignore */ } }
  function mqMatchesFilter(quality, bonuses) {
    if (quality == null || quality < mqFilter.minQ) return false;
    const want = mqFilter.bonus.trim().toLowerCase();
    if (want && !(bonuses || []).some((b) => (b.name || '').toLowerCase().includes(want))) return false;
    return true;
  }

  const mqIsBazaar = () => /\/bazaar\.php/i.test(location.pathname);
  const mqIsInventory = () => /\/item\.php/i.test(location.pathname);
  const mqIsDisplayCase = () => /\/displaycase\.php/i.test(location.pathname);
  const mqIsArmoury = () => /\/factions\.php/i.test(location.pathname) && /tab=armoury/i.test(location.hash);

  // Coalesce the flurry of observer callbacks (Torn redraws the whole grid on any
  // scroll/filter) into one pass per frame. The signature gate below makes each
  // pass idempotent, so our own badge inserts can't drive an infinite loop.
  function mqSchedule() {
    if (mqRaf) return;
    mqRaf = requestAnimationFrame(() => { mqRaf = 0; try { mqProcessCurrent(); } catch (e) {} });
  }

  function mqBase(itemID) {
    const id = String(itemID);
    if (!(id in MQ_BASE_DAMAGE) && !(id in MQ_BASE_ACCURACY) && !(id in MQ_BASE_ARMOUR)) return null;
    return { dmg: MQ_BASE_DAMAGE[id] || 0, acc: MQ_BASE_ACCURACY[id] || 0, armour: MQ_BASE_ARMOUR[id] || 0 };
  }

  // Quality as a number (percent), or null if the item isn't in the base tables.
  function mqQuality(itemID, dmg, acc, armour) {
    const base = mqBase(itemID);
    if (!base) return null;
    if (armour != null && armour > 0) return (armour - base.armour) * 20;
    if (dmg == null && acc == null) return null;
    return (((dmg || 0) - base.dmg) + ((acc || 0) - base.acc)) * 10;
  }

  const mqDark = () => !!(document.body && document.body.classList.contains('dark-mode'));

  function mqTierColour(quality, maxRange) {
    const norm = (Math.min(Math.max(quality, 0), maxRange) / maxRange) * 100;
    const t = mqDark() ? MQ_TIER.dark : MQ_TIER.light;
    if (norm <= 25) return t[0];
    if (norm <= 50) return t[1];
    if (norm <= 75) return t[2];
    return t[3];
  }

  // Draw (or replace) the "Q %" pill over the tile's image.
  function mqInjectBadge(imageWrapper, quality, maxRange) {
    if (!imageWrapper) return;
    const clamped = Math.min(Math.max(quality, 0), maxRange);
    const old = imageWrapper.querySelector('.flipr-q-badge');
    if (old) old.remove();
    const dark = mqDark();
    const badge = document.createElement('div');
    badge.className = 'flipr-q-badge';
    badge.textContent = 'Q ' + clamped.toFixed(1) + '%';
    badge.style.cssText = 'position:absolute;top:2px;left:2px;padding:1px 3px;border-radius:3px;' +
      'font-size:11px;font-weight:bold;z-index:5;pointer-events:none;line-height:1.2;' +
      'background:' + (dark ? 'rgba(0,0,0,0.8)' : 'rgba(255,255,255,0.9)') + ';' +
      'color:' + mqTierColour(quality, maxRange) + ';';
    if (getComputedStyle(imageWrapper).position === 'static') imageWrapper.style.position = 'relative';
    imageWrapper.appendChild(badge);
  }

  // Draw (or replace) the bonuses under the item's name as compact FLIPR-purple
  // pills - a distinct, at-a-glance row rather than a plain text list.
  function mqInjectBonuses(titleEl, bonuses, insertBeforeEl, inline) {
    if (!titleEl) return;
    const old = titleEl.querySelector('.flipr-mq-bonuses');
    if (old) old.remove();
    if (!bonuses || !bonuses.length) return;
    const dark = mqDark();
    const box = document.createElement('div');
    box.className = 'flipr-mq-bonuses';
    // inline mode (compact "Your items" list rows): sit to the RIGHT of the name
    // text instead of a block below it, which in a fixed-height row overflows and
    // overlaps the next row. Grid/market layouts use the block-below default.
    box.style.cssText = inline
      ? 'display:inline-flex;flex-wrap:wrap;gap:3px;margin-left:6px;vertical-align:middle;'
      : 'display:flex;flex-wrap:wrap;gap:3px;margin-top:2px;';
    for (const b of bonuses) {
      const pill = document.createElement('span');
      pill.style.cssText = 'display:inline-block;padding:1px 6px;border-radius:9px;' +
        'font-size:10px;font-weight:600;line-height:1.4;white-space:nowrap;' +
        'background:' + (dark ? 'rgba(150,90,220,0.22)' : 'rgba(120,40,180,0.1)') + ';' +
        'color:' + (dark ? '#e8d1ff' : '#5b1785') + ';' +
        'border:1px solid ' + (dark ? 'rgba(180,130,240,0.35)' : 'rgba(120,40,180,0.25)') + ';';
      if (MQ_FIXED_BONUSES.has(b.name)) pill.textContent = b.name;
      else if (b.value != null && b.value !== '') pill.textContent = b.name + ' ' + b.value + (b.pct ? '%' : '');
      else pill.textContent = b.name;
      box.appendChild(pill);
    }
    if (insertBeforeEl && insertBeforeEl.parentNode === titleEl) titleEl.insertBefore(box, insertBeforeEl);
    else titleEl.appendChild(box);
  }

  // Torn's bonus tooltips are HTML inside an attribute ("<b>Quicken</b><br>..."). Parse
  // them in an INERT document: a detached <div> in the live page still fetches any
  // <img> in the markup and fires its handlers; a DOMParser document never runs or
  // loads anything. Returns that document's <body> (query it like the old <div>).
  function parseTitleHtml(html) {
    return new DOMParser().parseFromString(String(html || ''), 'text/html').body;
  }
  // Fallback bonus name from the icon's class: "bonus-attachment-sure-shot" -> "Sure Shot".
  function bonusNameFromClass(cls) {
    const nm = String(cls || '').match(/bonus-attachment-([a-z0-9-]+)/i);
    return nm && nm[1] ? nm[1].replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : '';
  }

  // Bazaar bonus icons carry the name/description in data attributes; the title can
  // be a little HTML (<b>Name</b>...). Stat icons (damage/accuracy/armour) live in a
  // different group but are excluded here defensively.
  function mqReadBazaarBonuses(tile) {
    const out = [];
    const icons = tile.querySelectorAll('[class*="iconBonuses___"] i, i[data-bonus-attachment-title]');
    for (const icon of icons) {
      const cls = icon.getAttribute('class') || '';
      if (/bonus-attachment-item-(damage|accuracy|armou?r|defen[cs]e)-bonus/i.test(cls)) continue;
      const rawTitle = icon.getAttribute('data-bonus-attachment-title') || '';
      const rawDesc = icon.getAttribute('data-bonus-attachment-description') || '';
      if (!rawTitle && !rawDesc) continue;
      const tmp = parseTitleHtml(rawTitle);
      const bold = tmp.querySelector('b');
      const name = ((bold ? bold.textContent : tmp.textContent) || '').trim();
      if (!name) continue;
      const descText = ((tmp.textContent || '').replace(name, '').trim()) || rawDesc;
      const num = descText.match(/(\d+(?:\.\d+)?)/);
      const value = num ? num[1] : null;
      const pct = value != null && new RegExp(value.replace('.', '\\.') + '\\s*%').test(descText);
      out.push({ name, value, pct });
    }
    return out;
  }

  // Item Market bonuses come from the cached listing (shape is best-effort: read a
  // name and, if present, a percentage). The quality badge does not depend on this.
  function mqApiBonuses(arr) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const b of arr) {
      if (!b) continue;
      const name = String(b.title || b.type || b.name || '').trim();
      if (!name) continue;
      const value = (b.value != null && b.value !== '') ? b.value : null;
      const desc = String(b.description || '');
      const pct = value != null && new RegExp(String(value).replace('.', '\\.') + '\\s*%').test(desc);
      out.push({ name, value, pct });
    }
    return out;
  }

  const mqRound2 = (n) => (n == null ? null : Math.round(n * 100) / 100);

  function mqPlausible(quality, maxRange) {
    // A wrong cache match or a mis-read shows up as a wildly out-of-band number;
    // clamp the display but refuse to draw an obviously nonsense badge.
    return quality > -60 && quality < maxRange + 120;
  }

  // ---- Bazaar (pure DOM) --------------------------------------------------
  function mqProcessBazaar() {
    const tiles = document.querySelectorAll('#bazaarRoot [class*="item___"]');
    for (const tile of tiles) {
      if (tile.querySelector('.openmarket-quality-box')) continue; // another quality script already tagged this tile
      const img = tile.querySelector('[class*="imgContainer___"] img');
      if (!img) continue;
      const m = (img.src || '').match(/\/images\/items\/(\d+)\//);
      if (!m || !mqBase(m[1])) continue;
      const itemID = m[1];
      const stats = readCardStats(tile);
      if (!stats) continue;
      const quality = mqQuality(itemID, stats.dmg, stats.acc, stats.armor);
      if (quality == null) continue;
      const maxRange = (stats.armor != null && stats.armor > 0) ? 100 : 300;
      if (!mqPlausible(quality, maxRange)) continue;
      const bonuses = mqReadBazaarBonuses(tile);
      const sig = itemID + '|' + stats.dmg + '|' + stats.acc + '|' + stats.armor + '|' +
        bonuses.map((b) => b.name + b.value).join(',');
      if (mqProcessed.get(tile) === sig) continue;
      const imageWrapper = tile.querySelector('[class*="imgBar___"]') || img.parentElement;
      const titleEl = tile.querySelector('[class*="description___"]');
      const stockEl = titleEl ? titleEl.querySelector('[class*="amount___"]') : null;
      mqInjectBadge(imageWrapper, quality, maxRange);
      mqInjectBonuses(titleEl, bonuses, stockEl);
      mqProcessed.set(tile, sig);
    }
  }

  // ---- Item Market (fetch cache + tile matching) --------------------------
  function mqPushCache(items) {
    const seen = new Set(mqCache.map((i) => i.listingID));
    for (const it of items) if (it && !seen.has(it.listingID)) { seen.add(it.listingID); mqCache.push(it); }
    if (mqCache.length > MQ_CACHE_MAX) mqCache.splice(0, mqCache.length - MQ_CACHE_MAX);
  }

  function mqMatchCache(tile) {
    const priceEl = tile.querySelector('[class*="priceAndTotal___"] span');
    const price = priceEl ? parseInt((priceEl.textContent || '').replace(/[^\d]/g, ''), 10) : 0;
    if (!price) return null;
    const stats = readCardStats(tile) || { dmg: null, acc: null, armor: null };
    const dmg = mqRound2(stats.dmg), acc = mqRound2(stats.acc), armor = mqRound2(stats.armor);
    const hits = mqCache.filter((it) => {
      if (it.minPrice !== price) return false;
      if (it.armor && it.armor > 0) return mqRound2(it.armor) === armor;
      return mqRound2(it.damage) === dmg && mqRound2(it.accuracy) === acc;
    });
    return hits.length === 1 ? hits[0] : null; // 0 or ambiguous: don't guess
  }

  // The Item Market list is a CSS grid with FIXED 115px rows (grid-template-rows:
  // 115px 115px ...), so a second bonus pill - or a long name that wraps - grows
  // past the 115px cell and bleeds into the card below. Let each row size to its
  // OWN content instead - at least Torn's original 115px, taller only where the
  // extra pill/name actually needs it - via one injected stylesheet that beats
  // Torn's hashed class rules. Removed again when the overlay is switched off.
  //
  // We deliberately do NOT pin a fixed 140px row or force a tile min-height any more:
  // that stretched every SHORT weapon tile (and the image Torn sizes to fill it) taller
  // than its content, which is what mangled the weapon images. minmax(115px,auto) keeps
  // the native look on normal tiles and only grows the ones that overflow.
  function mqEnsureMarketGridStyle() {
    if (document.getElementById('flipr-mq-grid')) return;
    const st = document.createElement('style');
    st.id = 'flipr-mq-grid';
    // Two-underscore substring matches Torn's hashed classes (itemList__x /
    // itemTile__x) whether the build uses two or three underscores. "itemList__"
    // matches only the grid, not itemListWrapper__ (no "__" right after "itemList").
    st.textContent =
      '[class*="itemList__"]{grid-template-rows:none !important;grid-auto-rows:minmax(115px,auto) !important;}';
    (document.head || document.documentElement).appendChild(st);
  }

  function mqProcessItemMarket() {
    // Root id can drift; fall back to a document-wide tile query so a renamed
    // container never silently kills the overlay.
    let tiles = document.querySelectorAll('#item-market-root [class*="itemTile___"]');
    if (!tiles.length) tiles = document.querySelectorAll('[class*="itemTile___"]');
    let drew = 0; // weapon/armour tiles on this page (categories like energy drinks have none)
    for (const tile of tiles) {
      if (tile.querySelector('.openmarket-quality-box')) continue; // another quality script already tagged this tile

      // Preferred path: read the item ID straight from the tile image, exactly
      // like the Bazaar. No fetch, no cache, no cross-context anything - so when
      // it works it is the most reliable and most compliant route.
      let itemID = null, dmg = null, acc = null, armour = null, bonuses = [], listingSig = '';
      const img = tile.querySelector('img');
      const m = img && (img.src || '').match(/\/images\/items\/(\d+)\//);
      if (m && mqBase(m[1])) {
        const stats = readCardStats(tile);
        if (!stats) continue;
        itemID = m[1];
        dmg = stats.dmg; acc = stats.acc; armour = stats.armor;
        bonuses = mqReadBazaarBonuses(tile);
      } else {
        // Fallback: the ID is not in the DOM, so match the tile to a listing we
        // observed Torn fetch (ephemeral cache - see the fetch wrapper below).
        if (!mqCache.length) continue;
        const cached = mqMatchCache(tile);
        if (!cached || !mqBase(cached.itemID)) continue;
        itemID = cached.itemID;
        dmg = cached.damage || null; acc = cached.accuracy || null; armour = cached.armor || null;
        bonuses = mqApiBonuses(cached.bonuses);
        listingSig = '|' + cached.listingID;
      }

      const quality = mqQuality(itemID, dmg, acc, armour);
      if (quality == null) continue;
      const maxRange = (armour != null && armour > 0) ? 100 : 300;
      if (!mqPlausible(quality, maxRange)) continue;
      drew++; // a weapon/armour tile we own the overlay for (counted even if the redraw is a no-op)
      const filterSig = mqFilter.on ? ('|F' + mqFilter.minQ + ':' + mqFilter.bonus) : '';
      const sig = itemID + listingSig + '|' + dmg + '|' + acc + '|' + armour + '|' +
        bonuses.map((b) => b.name + b.value).join(',') + filterSig;
      if (mqProcessed.get(tile) === sig) continue;
      const imageWrapper = tile.querySelector('[class*="tileImage___"]') || (img && img.parentElement);
      const titleEl = tile.querySelector('div > [class*="title___"]') || tile.querySelector('[class*="title___"]');
      mqInjectBadge(imageWrapper, quality, maxRange);
      mqInjectBonuses(titleEl, bonuses, null);
      tile.classList.toggle('flipr-mq-match', mqFilter.on && mqMatchesFilter(quality, bonuses)); // highlight-only filter
      mqProcessed.set(tile, sig);
    }
    // Only reshape the grid and show the filter when this category actually has
    // weapons/armour. On energy drinks / other non-gear categories we draw nothing,
    // so leave Torn's native layout alone (the 140px override mangled small tiles).
    if (drew) { mqEnsureMarketGridStyle(); mqEnsureFilterStyle(); mqEnsureFilterBar(); }
    else {
      const gs = document.getElementById('flipr-mq-grid');
      if (gs) gs.remove();
      mqRemoveFilterBar();
    }
  }

  // ---- Item Market quality filter (highlight-only) ------------------------
  function mqEnsureFilterStyle() {
    if (document.getElementById('flipr-mq-filter-style')) return;
    const st = document.createElement('style');
    st.id = 'flipr-mq-filter-style';
    st.textContent =
      '.flipr-mq-match{outline:2px solid #b06bf0 !important;outline-offset:-2px !important;' +
      'box-shadow:0 0 12px rgba(176,107,240,0.75) !important;border-radius:5px;}' +
      '#flipr-mq-filter{position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:99998;' +
      'display:flex;align-items:center;gap:7px;padding:6px 10px;border-radius:9px;font:600 12px/1.3 inherit;' +
      'background:rgba(20,16,28,0.96);color:#e8d1ff;border:1px solid rgba(180,130,240,0.45);' +
      'box-shadow:0 3px 12px rgba(0,0,0,0.55);}' +
      '#flipr-mq-filter input[type=number]{width:46px;}#flipr-mq-filter input[type=text]{width:96px;}' +
      '#flipr-mq-filter input{background:rgba(255,255,255,0.06);color:#f2e8ff;border:1px solid rgba(180,130,240,0.4);' +
      'border-radius:5px;padding:2px 5px;font:inherit;}' +
      '#flipr-mq-filter label{display:flex;align-items:center;gap:4px;white-space:nowrap;}' +
      '#flipr-mq-filter .flipr-mq-x{cursor:pointer;opacity:0.7;padding:0 2px;}#flipr-mq-filter .flipr-mq-x:hover{opacity:1;}';
    (document.head || document.documentElement).appendChild(st);
  }

  function mqRemoveFilterBar() {
    const b = document.getElementById('flipr-mq-filter');
    if (b) b.remove();
  }

  // A small fixed control (bottom centre) for the Item Market only. Highlights tiles
  // whose derived Q% is >= "Q>=" and (if set) that carry the named bonus. Non-
  // destructive: it never hides or reorders, just glows the matches.
  function mqEnsureFilterBar() {
    if (document.getElementById('flipr-mq-filter')) return;
    const bar = document.createElement('div');
    bar.id = 'flipr-mq-filter';
    const tag = document.createElement('span'); tag.textContent = 'FLIPR filter'; tag.style.cssText = 'font-weight:800;letter-spacing:0.2px;';
    const onWrap = document.createElement('label');
    const onBox = document.createElement('input'); onBox.type = 'checkbox'; onBox.checked = mqFilter.on;
    onWrap.appendChild(onBox); onWrap.appendChild(document.createTextNode('on'));
    const qWrap = document.createElement('label'); qWrap.appendChild(document.createTextNode('Q>='));
    const qIn = document.createElement('input'); qIn.type = 'number'; qIn.step = '1'; qIn.value = String(mqFilter.minQ); qWrap.appendChild(qIn);
    const bWrap = document.createElement('label'); bWrap.appendChild(document.createTextNode('bonus'));
    const bIn = document.createElement('input'); bIn.type = 'text'; bIn.placeholder = 'any'; bIn.value = mqFilter.bonus; bWrap.appendChild(bIn);
    const x = document.createElement('span'); x.className = 'flipr-mq-x'; x.textContent = 'x'; x.title = 'Hide this bar (turns the filter off)';
    const sync = () => { mqFilter.on = onBox.checked; mqFilter.minQ = +qIn.value || 0; mqFilter.bonus = bIn.value || ''; mqSaveFilter(); mqSchedule(); };
    onBox.addEventListener('change', sync);
    qIn.addEventListener('input', sync);
    bIn.addEventListener('input', sync);
    x.addEventListener('click', () => { mqFilter.on = false; mqSaveFilter(); document.querySelectorAll('.flipr-mq-match').forEach((el) => el.classList.remove('flipr-mq-match')); mqRemoveFilterBar(); });
    bar.appendChild(tag); bar.appendChild(onWrap); bar.appendChild(qWrap); bar.appendChild(bWrap); bar.appendChild(x);
    (document.body || document.documentElement).appendChild(bar);
  }

  // Pass-through wrapper on the page's own fetch: it reads the Item Market listing
  // responses Torn already requests and does nothing else - never blocks, never
  // alters, never issues a request of its own. Guarded so it installs at most once.
  function mqInstallFetchHook() {
    // FLIPR runs in the userscript sandbox (it uses GM_* storage), so plain
    // window.fetch here is the sandbox's copy, NOT the fetch Torn's page calls -
    // wrapping it would observe nothing. unsafeWindow is the real page window, so
    // its fetch is the one Torn's Item Market actually uses. Fall back to window
    // for engines (e.g. Torn PDA) that run us in the page and expose no
    // unsafeWindow; both cases are guarded so nothing ever throws.
    let pageWin;
    try { pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window; }
    catch (e) { pageWin = window; }
    if (!pageWin || pageWin.__fliprMqFetchHooked) return;
    const original = pageWin.fetch;
    if (typeof original !== 'function') return;
    pageWin.__fliprMqFetchHooked = true;
    pageWin.fetch = function (...args) {
      const out = original.apply(this, args);
      try {
        const a0 = args[0];
        const url = (a0 && typeof a0 === 'object' && a0.url) ? String(a0.url) : String(a0 || '');
        if (/sid=iMarket/i.test(url) && out && typeof out.then === 'function') {
          out.then((resp) => {
            try {
              resp.clone().json().then((data) => {
                if (data && Array.isArray(data.items) && data.items.length) {
                  mqPushCache(data.items);
                  mqSchedule();
                }
              }).catch(() => {});
            } catch (e) { /* cross-context read refused: DOM path still covers it */ }
          }).catch(() => {});
        }
      } catch (e) { /* never let our observation break the page's fetch */ }
      return out;
    };
  }

  // ---- Items page / inventory (pure DOM) ----------------------------------
  // item.php lists each owned weapon/armour as an <li data-item="ID"> whose
  // damage/accuracy (or armour) sit in an inline .bonuses-wrap - the SAME
  // bonus-attachment icon markup the bazaar uses - so readCardStats reads it with
  // no expansion and no API call. The item ID is right on the tile (data-item),
  // so quality is derived exactly like the bazaar. Empty bonus slots render as
  // bonus-attachment-blank-* icons and are skipped; a real weapon bonus (Poison
  // etc.) carries its own icon + value span, read best-effort below.
  // The intrinsic weapon bonus (Poison, Slow, ...) is the icon carrying a
  // non-empty data-bonusid; empty slots have data-bonusid="", the damage/accuracy
  // stat icons carry none (they use a value <span> instead, read as quality), and
  // the player's attached mods (Reflex Sight etc.) are a different group without a
  // bonusid - so this cleanly reads the weapon bonus and nothing else. The tooltip
  // name/effect lives ENTITY-ENCODED in the icon's title ("&lt;b&gt;Slow&lt;/b&gt;
  // &lt;br&gt;25% chance to ..."), so it is decoded once, then the bold is the
  // name and the first percentage in the rest is the value (e.g. Poison: 96%).
  function mqReadInventoryBonuses(tile) {
    const out = [];
    const wrap = tile.querySelector('.bonuses-wrap');
    if (!wrap) return out;
    const decode = (html) => { const ta = document.createElement('textarea'); ta.innerHTML = html || ''; return ta.value; };
    for (const icon of wrap.querySelectorAll('i[data-bonusid]')) {
      if (!icon.getAttribute('data-bonusid')) continue; // empty slot
      const holder = parseTitleHtml(decode(icon.getAttribute('title') || ''));
      const bold = holder.querySelector('b');
      let name = ((bold ? bold.textContent : '') || '').trim();
      if (!name) name = bonusNameFromClass(icon.getAttribute('class'));
      if (!name) continue;
      const desc = (holder.textContent || '').replace(name, '').trim();
      const pm = desc.match(/(\d+(?:\.\d+)?)\s*%/);
      out.push({ name, value: pm ? pm[1] : null, pct: !!pm });
    }
    return out;
  }

  function mqProcessInventory() {
    const tiles = document.querySelectorAll('li[data-item]');
    for (const tile of tiles) {
      if (tile.querySelector('.openmarket-quality-box')) continue; // another quality script already tagged this tile
      const itemID = tile.getAttribute('data-item');
      if (!itemID || !mqBase(itemID)) continue; // only weapons/armour we have a base for
      const stats = readCardStats(tile);
      if (!stats) continue;
      const quality = mqQuality(itemID, stats.dmg, stats.acc, stats.armor);
      if (quality == null) continue;
      const maxRange = (stats.armor != null && stats.armor > 0) ? 100 : 300;
      if (!mqPlausible(quality, maxRange)) continue;
      const bonuses = mqReadInventoryBonuses(tile);
      const sig = itemID + '|' + stats.dmg + '|' + stats.acc + '|' + stats.armor + '|' +
        bonuses.map((b) => b.name + b.value).join(',');
      if (mqProcessed.get(tile) === sig) continue;
      const imageWrapper = tile.querySelector('.thumbnail') || tile.querySelector('.item-plate');
      const nameWrap = tile.querySelector('.name-wrap') || tile.querySelector('.title');
      mqInjectBadge(imageWrapper, quality, maxRange);
      mqInjectBonuses(nameWrap, bonuses, null, true); // inline: right of the name in the compact list
      mqProcessed.set(tile, sig);
    }
  }

  // Diagnostic only: when the debug export is built while ON the Items page, keep
  // a compact sample of how the tiles are actually displayed - the name element,
  // the tile's visible text (that is where a stack count would show), any
  // quantity-ish element with its class, stats, data attributes and image id.
  // Nothing here is used for logic yet; it exists so a page-based holdings check
  // can be built from the real markup instead of assumptions. One sample per
  // item id+name, capped, and no raw HTML.
  const ITEMS_PAGE_SAMPLE_MAX = 40;
  function captureItemsPageSample() {
    try {
      if (!/\/item\.php/i.test(location.pathname)) return { onPage: false };
      const tiles = Array.from(document.querySelectorAll('li[data-item]'));
      const out = { onPage: true, tileCount: tiles.length, qtyEls: [], sampled: [] };
      const seen = new Set();
      for (const tile of tiles) {
        const id = tile.getAttribute('data-item');
        const nameEl = tile.querySelector('.name-wrap') || tile.querySelector('.title') || tile.querySelector('.name');
        const name = nameEl ? String(nameEl.textContent || '').trim() : '';
        const sig = id + '|' + name;
        if (seen.has(sig)) continue;
        seen.add(sig);
        for (const el of Array.from(tile.querySelectorAll('[class*="qty"], [class*="amount"], [class*="count"]')).slice(0, 4)) {
          const t = String(el.textContent || '').trim();
          if (t) out.qtyEls.push({ cls: String(el.className || '').slice(0, 60), text: t.slice(0, 40) });
        }
        const img = tile.querySelector('img[src*="/images/items/"]');
        out.sampled.push({
          itemId: id,
          name: name.slice(0, 80),
          text: String(tile.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220),
          stats: readCardStats(tile),
          imgId: img ? (((img.getAttribute('src') || '').match(/\/images\/items\/(\d+)\//) || [])[1] || null) : null,
          dataAttrs: Array.from(tile.attributes || []).map((a) => a.name).filter((n) => n.indexOf('data-') === 0).slice(0, 8),
          bonusIcons: tile.querySelectorAll('i[class*="bonus-attachment-"]').length,
        });
        if (out.sampled.length >= ITEMS_PAGE_SAMPLE_MAX) break;
      }
      return out;
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  // ---- Display case (pure DOM) --------------------------------------------
  // displaycase.php is CLASSIC (not React). Each grid tile is:
  //   li.torn-divider
  //     div.b-item-name  > span "Leather Vest"          <- name (SIBLING of the wrap)
  //     div.b-item-wrap                                 <- the tile we scan
  //       span.item-plate > img.torn-item               <- image
  //       div.item-hover[itemid="32"]                   <- item ID lives here
  //       div.item-bonuses
  //         div.iconbonuses   (the weapon bonus attachment, e.g. Shock)
  //         div.infobonuses   (the stat icons: damage/accuracy or defence + value)
  // So the ID comes off .item-hover[itemid], the stats are read by readCardStats from
  // .infobonuses' bonus-attachment icons (same markup the bazaar uses), and the weapon
  // bonus is read from .item-bonuses (skipping the stat icons). The badge goes into the
  // .b-item-wrap itself (appended last, so it sits above the .item-hover overlay), and
  // the pills go into the sibling .b-item-name via the parent <li>. Works on anyone's
  // case you view, not just your own - no expansion, no API call.
  function mqReadDisplayCaseBonuses(wrap) {
    const out = [];
    const box = wrap.querySelector('.item-bonuses') || wrap;
    for (const span of box.querySelectorAll('span.bonus-attachment')) {
      const icon = span.querySelector('i');
      const cls = (icon && icon.getAttribute('class')) || '';
      if (/bonus-attachment-item-(damage|accuracy|armou?r|defen[cs]e)-bonus/i.test(cls)) continue; // stat -> quality, not a bonus
      if (/bonus-attachment-blank/i.test(cls)) continue; // empty slot
      const rawTitle = span.getAttribute('title') || (icon && icon.getAttribute('title')) || '';
      const holder = parseTitleHtml(rawTitle); // display-case titles are real HTML (<b>Name</b><br>...)
      const bold = holder.querySelector('b');
      let name = ((bold ? bold.textContent : '') || '').trim();
      if (!name) name = bonusNameFromClass(cls);
      if (!name) continue;
      const desc = (holder.textContent || '').replace(name, '').trim();
      const pm = desc.match(/(\d+(?:\.\d+)?)\s*%/);
      out.push({ name, value: pm ? pm[1] : null, pct: !!pm });
    }
    return out;
  }

  function mqProcessDisplayCase() {
    const wraps = document.querySelectorAll('.b-item-wrap');
    for (const wrap of wraps) {
      if (wrap.querySelector('.openmarket-quality-box')) continue; // another quality script already tagged this tile
      const hover = wrap.querySelector('.item-hover[itemid]');
      let itemID = hover ? hover.getAttribute('itemid') : null;
      if (!itemID) {
        const img = wrap.querySelector('img[src*="/images/items/"]');
        if (img) { const m = (img.src || '').match(/\/images\/items\/(\d+)\//); itemID = m ? m[1] : null; }
      }
      if (!itemID || !mqBase(itemID)) continue; // only weapons/armour we have a base for
      const stats = readCardStats(wrap);
      if (!stats) continue;
      const quality = mqQuality(itemID, stats.dmg, stats.acc, stats.armor);
      if (quality == null) continue;
      const maxRange = (stats.armor != null && stats.armor > 0) ? 100 : 300;
      if (!mqPlausible(quality, maxRange)) continue;
      const bonuses = mqReadDisplayCaseBonuses(wrap);
      const sig = itemID + '|' + stats.dmg + '|' + stats.acc + '|' + stats.armor + '|' +
        bonuses.map((b) => b.name + b.value).join(',');
      if (mqProcessed.get(wrap) === sig) continue;
      const li = wrap.closest('li');
      const nameEl = (li && li.querySelector('.b-item-name')) || wrap.querySelector('.b-item-name');
      mqInjectBadge(wrap, quality, maxRange); // into .b-item-wrap, above the .item-hover overlay
      mqInjectBonuses(nameEl, bonuses, null, true); // inline: right of the name
      mqProcessed.set(wrap, sig);
    }
  }

  // ---- Faction Armory (pure DOM, AJAX/SPA tab) ----------------------------
  // factions.php?step=your#/tab=armoury is a React tab (tiles hydrate late), so the
  // body-scoped observer in mqStart re-runs this as the list renders. It has TWO layouts
  // (a view toggle), both handled here:
  //   LIST view:  ul.item-list > li
  //     div.img-wrap[data-itemid="108"] > img.torn-item   <- image + item ID (attribute)
  //     div.name.bold.t-overflow                          <- item name
  //     ul.bonuses > li.left > i.bonus-attachment-item-damage-bonus + span   <- stat
  //                                i.bonus-attachment-item-accuracy-bonus     <- stat
  //                                i.bonus-attachment-<name>[title]           <- weapon bonus
  //   GRID view:  ul.items-cont > li
  //     div.thumbnail-wrap > div.thumbnail > div.image-wrap > img[src=/images/items/26/..] <- id in src
  //     div.title-wrap > div.name-wrap.bold ... .t-overflow                   <- item name
  //     ul.bonuses-wrap > li > i.bonus-attachment-item-(damage|accuracy|defence)-bonus + span
  // The stat icons use the SAME bonus-attachment markup as the bazaar (incl. "defence" for
  // armour), so readCardStats reads either ul unchanged and quality is derived like
  // elsewhere. The id comes from .img-wrap[data-itemid] when present, else the image src.
  // Badge goes on the image wrapper (.img-wrap or .thumbnail), pills next to the name
  // (.name or .name-wrap). Only items we have a base for are tagged, so medical/drug/
  // booster/temporary rows skip.
  function mqReadArmouryBonuses(li) {
    const out = [];
    const box = li.querySelector('ul.bonuses-wrap') || li.querySelector('ul.bonuses') || li;
    for (const icon of box.querySelectorAll('i[class*="bonus-attachment-"]')) {
      const cls = icon.getAttribute('class') || '';
      if (/bonus-attachment-item-(damage|accuracy|armou?r|defen[cs]e)-bonus/i.test(cls)) continue; // stat -> quality, not a bonus
      if (/bonus-attachment-blank/i.test(cls)) continue; // empty slot
      const holder = parseTitleHtml(icon.getAttribute('title')); // armoury titles are real HTML (<b>Quicken</b><br>...)
      const bold = holder.querySelector('b');
      let name = ((bold ? bold.textContent : '') || '').trim();
      if (!name) name = bonusNameFromClass(cls);
      if (!name) continue;
      const desc = (holder.textContent || '').replace(name, '').trim();
      const pm = desc.match(/(\d+(?:\.\d+)?)\s*%/);
      out.push({ name, value: pm ? pm[1] : null, pct: !!pm });
    }
    return out;
  }

  function mqProcessArmoury() {
    // The armoury has two layouts depending on the view toggle: a LIST view
    // (ul.item-list > li, id on .img-wrap[data-itemid], stats in ul.bonuses, name in
    // .name, image in .img-wrap) and a GRID/tile view (ul.items-cont > li, no
    // data-itemid so the id is read from the image src, stats in ul.bonuses-wrap, name
    // in .name-wrap, image in .thumbnail). Handle both from one pass.
    const tiles = document.querySelectorAll('ul.item-list > li, ul.items-cont li');
    for (const tile of tiles) {
      if (tile.querySelector('.openmarket-quality-box')) continue; // another quality script already tagged this tile
      const wrap = tile.querySelector('.img-wrap[data-itemid]');
      let itemID = wrap ? wrap.getAttribute('data-itemid') : null;
      if (!itemID) {
        const img = tile.querySelector('img[src*="/images/items/"]');
        if (img) { const m = (img.getAttribute('src') || '').match(/\/images\/items\/(\d+)\//); itemID = m ? m[1] : null; }
      }
      if (!itemID || !mqBase(itemID)) continue; // only weapons/armour we have a base for
      const stats = readCardStats(tile);
      if (!stats) continue;
      const quality = mqQuality(itemID, stats.dmg, stats.acc, stats.armor);
      if (quality == null) continue;
      const maxRange = (stats.armor != null && stats.armor > 0) ? 100 : 300;
      if (!mqPlausible(quality, maxRange)) continue;
      const bonuses = mqReadArmouryBonuses(tile);
      const sig = itemID + '|' + stats.dmg + '|' + stats.acc + '|' + stats.armor + '|' +
        bonuses.map((b) => b.name + b.value).join(',');
      if (mqProcessed.get(tile) === sig) continue;
      const imageWrapper = wrap || tile.querySelector('.img-wrap') ||
        tile.querySelector('.thumbnail') || tile.querySelector('.thumbnail-wrap .image-wrap');
      const nameEl = tile.querySelector('.name-wrap') || tile.querySelector('.name');
      if (!imageWrapper || !nameEl) continue;
      mqInjectBadge(imageWrapper, quality, maxRange);
      mqInjectBonuses(nameEl, bonuses, null, true); // inline: right of the name
      mqProcessed.set(tile, sig);
    }
  }

  // ---- shared lifecycle ---------------------------------------------------
  // (The old per-page mqInitBazaar / mqInitItemMarket / mqWaitFor bootstrap and its
  // write-only observer vars were removed in 2.48.19-test - nothing called them since
  // mqStart below replaced them with one page-agnostic observer.)
  function mqProcessCurrent() {
    if (!settings.marketQuality) return;
    if (!isItemMarketPage()) mqRemoveFilterBar(); // filter UI is Item Market only
    if (isItemMarketPage()) mqProcessItemMarket();
    else if (mqIsBazaar()) mqProcessBazaar();
    else if (mqIsInventory()) mqProcessInventory();
    else if (mqIsDisplayCase()) mqProcessDisplayCase();
    else if (mqIsArmoury()) mqProcessArmoury();
  }

  function mqClearOverlay() {
    document.querySelectorAll('.flipr-q-badge, .flipr-mq-bonuses').forEach((el) => el.remove());
    document.querySelectorAll('.flipr-mq-match').forEach((el) => el.classList.remove('flipr-mq-match'));
    mqRemoveFilterBar();
    const gs = document.getElementById('flipr-mq-grid');
    if (gs) gs.remove(); // restore Torn's native row height
    mqProcessed = new WeakMap();
  }

  // Toggled live from Settings and by a cross-tab settings change.
  function applyMarketQuality() {
    if (settings.marketQuality) { mqProcessed = new WeakMap(); mqSchedule(); }
    else mqClearOverlay();
  }

  // Wire the overlay ONCE, page-agnostically. This script runs a single time, but
  // Torn navigates its sidebar via the History API (pushState) WITHOUT re-running any
  // userscript, so a per-page, one-shot init left every page you reached through the
  // menu (classically the Display Case) with no observer at all - it simply never ran.
  // Instead: install the Item Market fetch hook (harmless elsewhere), attach ONE
  // persistent body-scoped observer, and redraw on every client-side navigation.
  // mqProcessCurrent re-checks the URL each run and every processor queries the whole
  // document, so this one wiring covers Item Market, Bazaar, Items page and Display
  // Case alike - and keeps working after any SPA navigation. Drawing stays gated on
  // settings.marketQuality inside mqProcessCurrent, so the toggle still turns it off.
  function mqStart() {
    if (mqStarted) return;
    mqStarted = true;
    try { mqInstallFetchHook(); } catch (e) { /* only the Item Market cache fallback needs it */ }
    // Every page: drop the grid stylesheet once off the Item Market, and do no work
    // while the overlay is switched off.
    new MutationObserver(() => {
      if (!isItemMarketPage()) { const gs = document.getElementById('flipr-mq-grid'); if (gs) gs.remove(); }
      if (settings.marketQuality) mqSchedule();
    })
      .observe(document.body || document.documentElement, { childList: true, subtree: true });
    window.addEventListener('hashchange', mqSchedule);
    window.addEventListener('popstate', mqSchedule);
    try {
      const wrap = (orig) => function () { const r = orig.apply(this, arguments); try { mqSchedule(); } catch (e) { /* ignore */ } return r; };
      history.pushState = wrap(history.pushState);
      history.replaceState = wrap(history.replaceState);
    } catch (e) { /* history not writable - the observer still covers most cases */ }
    mqSchedule();
  }

  mqStart();

  log('FLIPR ready, version', SCRIPT_VERSION);
})();

// ===========================================================================
// Bazaar Prices on the Item Market (second, independent panel)
// ---------------------------------------------------------------------------
// Its own DOM and state; it touches nothing in the FLIPR IIFE above. On the Item
// Market it lists the cheapest bazaar listings for the item you are viewing, so you
// can buy from a bazaar and skip Torn's 5% market tax. It is the ONLY part of this
// file that talks to weav3r.dev, and it sends only the item id (see FLIPR_W3 near the
// top). Settings > "Bazaar Prices panel" turns it off completely (no requests).
// ===========================================================================
(() => {
  'use strict';

  const DEBUG = false;
  const log = (...a) => { if (DEBUG) console.log('[FLIPR-BZR]', ...a); };

  const VERIFY_TOP = 3; // how many of the cheapest rows to confirm against Torn live

  const CACHE_TTL_MS = 60 * 1000; // reuse a weav3r response for 60s per item (freshness vs load)
  // Re-fetch the item currently on screen this often, so prices do not sit frozen
  // while you look at them. Only ever ONE item (the one you are viewing), so this adds
  // about 1 call/min to weav3r.
  const AUTO_REFRESH_MS = 60 * 1000;
  const MAX_ROWS = 8; // how many of the cheapest bazaars to list
  const POLL_MS = 900; // re-check which item is on screen (DOM only, NO network - the market is a SPA)
  // Hard floor between actual weav3r network calls, GLOBAL across items. Even if you
  // click through items faster than this, weav3r is hit at most once per this window
  // (so a worst-case ceiling of ~30 calls/min), which keeps this polite to a
  // community API. Normal single-item viewing is unaffected: the timer is old, so the
  // first look fetches instantly. Raise it to be gentler, lower it to feel snappier.
  const MIN_FETCH_GAP_MS = 2000;
  const FETCH_TIMEOUT_MS = 12000;
  const POS_KEY = 'flipr_bzr_pos_v1';
  const COLLAPSED_KEY = 'flipr_bzr_collapsed_v1';
  const ON_KEY = 'flipr_bzr_on'; // '0' = off (Settings tick); anything else = on
  function bzrEnabled() { try { return localStorage.getItem(ON_KEY) !== '0'; } catch (e) { return true; } }

  ////  ITEM MARKET + ITEM-ID DETECTION  ////
  function isItemMarketPage() {
    const u = location.href.toLowerCase();
    return u.includes('imarket.php') || u.includes('sid=itemmarket') || u.includes('item-market');
  }
  function itemIdFromUrl() {
    const m = location.href.match(/item(?:id)?=(\d+)/i);
    return m ? m[1] : null;
  }
  // Item images carry the STABLE /images/items/{id}/ path (not a hashed class). The
  // viewed item repeats its image once per listing row, so the most frequent id wins.
  function itemFromImages() {
    const counts = new Map();
    const names = new Map();
    document.querySelectorAll('img[src*="/images/items/"]').forEach((img) => {
      const m = img.src.match(/\/images\/items\/(\d+)\//);
      if (!m) return;
      const id = m[1];
      counts.set(id, (counts.get(id) || 0) + 1);
      const alt = (img.alt || '').trim();
      if (alt && !names.has(id)) names.set(id, alt);
    });
    let best = null;
    let bestVotes = 0;
    for (const [id, n] of counts) {
      if (n > bestVotes) { best = id; bestVotes = n; }
    }
    return best ? { id: best, name: names.get(best) || '', votes: bestVotes } : null;
  }
  // The item name, resolved from the item id independently of HOW the id was found
  // (URL detection gives no name on its own). Torn sets each item image's `alt` to
  // the item name; if that is missing, fall back to the category-grid cell's text,
  // skipping listing rows (they contain "available" and a seller name, not the item).
  function nameForId(id) {
    const imgs = document.querySelectorAll(`img[src*="/images/items/${id}/"]`);
    for (const img of imgs) {
      const alt = (img.alt || '').trim();
      if (alt) return alt;
    }
    for (const img of imgs) {
      const box = img.closest('li,[class*="item" i]') || img.parentElement;
      if (!box) continue;
      const t = (box.textContent || '').replace(/\s+/g, ' ').trim();
      if (/available/i.test(t)) continue; // a listing row (Seller ... N available), not the item name
      const m = t.match(/^([A-Za-z][A-Za-z '&.-]{1,38}?)\s*(?:\$|\()/);
      if (m && m[1].trim().length > 1) return m[1].trim();
    }
    return '';
  }

  // Fully automatic: URL first (cheap - just a regex), then, ONLY if the URL has no
  // id, the most-frequent item image on the page. The item NAME is not resolved here
  // (that is a DOM query) - it is looked up only when the item actually changes (see
  // tick), so the per-tick cost on the Item Market is just a regex and a compare, not
  // a full-page image scan. That per-tick DOM work was what bogged the page down over
  // time. No manual override (a stuck bad id like "0" was worse than an occasional miss).
  // The image fallback walks EVERY item image on the page, which on a category view
  // is a lot, and the URL carries no item id there - so this used to run every 900ms.
  // Cache it: the page cannot meaningfully change faster than this anyway.
  let imgScanAt = 0;
  let imgScanResult = null;
  function itemFromImagesCached() {
    if (Date.now() - imgScanAt < 3000) return imgScanResult;
    imgScanAt = Date.now();
    imgScanResult = itemFromImages();
    return imgScanResult;
  }

  // WHICH ITEM ARE YOU LOOKING AT. On the new React Item Market a category view shows
  // many items at once, so "most frequent image" only ever guesses whichever item has
  // the most listings on screen - not the one you care about. A CLICK on a tile is the
  // real signal of intent, so a click picks the item and PINS it: the panel then stays
  // on that item while you move the mouse across other tiles or down to the panel to
  // open a bazaar. Hovering deliberately does NOT change it - if it did, you could never
  // travel to the panel to click a listing without the item switching out from under
  // you. Purely passive: we read the id off the tile's item image in the capture phase,
  // no preventDefault, never touching Torn's own click handling.
  let focusItem = null; // { id, name } - the tile you clicked; stays until you click another

  // The item behind a click. Walks up from the click target and accepts an ancestor
  // only while every item image inside it is the SAME item - i.e. one tile (the image
  // may repeat in an expanded buy row). The moment it reaches a container holding
  // several DIFFERENT items (the grid, the sidebar) it stops and returns nothing rather
  // than grabbing the first image on the page. That false "nearest image" match was why
  // a click on empty space kept pinning an unrelated sidebar item (#6, "default").
  function tileItemFromClick(node) {
    const parse = (img) => {
      const m = img && img.src && img.src.match(/\/images\/items\/(\d+)\//);
      return m && m[1] !== '0' ? { id: m[1], name: (img.alt || '').trim() } : null;
    };
    let el = node && node.nodeType === 1 ? node : (node && node.parentElement);
    for (let i = 0; el && i < 8; i++, el = el.parentElement) {
      if (el.matches && el.matches('img[src*="/images/items/"]')) return parse(el); // the image itself
      if (!el.querySelectorAll) continue;
      const imgs = el.querySelectorAll('img[src*="/images/items/"]');
      if (!imgs.length) continue;
      let hit = null, mixed = false;
      for (const img of imgs) {
        const got = parse(img);
        if (!got) continue;
        if (!hit) hit = got;
        else if (got.id !== hit.id) { mixed = true; break; }
      }
      if (mixed) return null; // this ancestor spans several items (the grid): refuse to guess
      if (hit) return hit;    // one item, possibly repeated in an expanded row: that is the tile
    }
    return null;
  }
  document.addEventListener('click', (e) => {
    if (!isItemMarketPage()) return;
    const hit = tileItemFromClick(e.target);
    if (hit) focusItem = hit; // a click is deliberate: pin this item
  }, true);

  function detectItem() {
    const urlId = itemIdFromUrl();
    if (urlId && urlId !== '0') return { id: urlId, source: 'url' };
    if (focusItem) return { id: focusItem.id, source: 'click' }; // the tile you clicked, pinned
    // Nothing clicked yet: fall back to the most-listed item so the panel is not empty.
    const img = itemFromImagesCached();
    if (img && img.id !== '0') return { id: img.id, source: `image x${img.votes}` };
    return null;
  }

  ////  WEAV3R FETCH (+ per-item cache)  ////
  // Shape: { listings: [ { price, quantity, player_id, player_name }, ... ] }
  // Shared transport (top of file): limit=10, shared 429 cooldown, optional weav3r key.
  function fetchWeav3r(itemId) {
    return FLIPR_W3.listings(itemId);
  }
  const cache = new Map();
  const CACHE_MAX_ITEMS = 40; // each entry holds ~100 listings; unbounded growth was a slow leak
  let lastFetchAt = 0;
  async function getListings(itemId) {
    const c = cache.get(itemId);
    if (c && Date.now() - c.at < CACHE_TTL_MS) return c; // cache hit: instant, no network, no throttle
    // Global network throttle: if we hit weav3r too recently, hold off and let the
    // caller retry on a later poll. This makes fast item-switching impossible to burst.
    if (Date.now() - lastFetchAt < MIN_FETCH_GAP_MS) return { throttled: true };
    lastFetchAt = Date.now();
    const res = await fetchWeav3r(itemId);
    if (res.cooldownMs) {
      // Rate limited: keep showing the last good prices for this item if we have any,
      // and make the error expire when the cooldown does so the panel retries then.
      if (c && c.listings) return c;
      const secs = Math.ceil(res.cooldownMs / 1000);
      const err = { at: Date.now() - CACHE_TTL_MS + res.cooldownMs, error: `weav3r rate limit - retrying in ~${secs}s` };
      cache.set(itemId, err);
      return err;
    }
    const entry = { at: Date.now(), ...res };
    // Evict the oldest entry once the cache is full (Map keeps insertion order), so a
    // long browsing session cannot slowly eat memory.
    if (cache.size >= CACHE_MAX_ITEMS) cache.delete(cache.keys().next().value);
    cache.set(itemId, entry);
    return entry;
  }

  // Live row-confirmation REMOVED (Torn Nov 2026 lockdown): this used to ask Torn whether
  // weav3r's cheapest rows were still there (user/{id}/bazaar) and mark them live/gone.
  // Torn now returns an EMPTY array for every player but the key owner, so the check could
  // only ever no-op while spending one request per row. Rows are shown exactly as weav3r
  // reports them, with their crawl age, so the user can judge freshness themselves.

  ////  PANEL  ////
  const money = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('en-US');

  const style = document.createElement('style');
  style.textContent = `
    #flipr-bzr {
      position: fixed; z-index: 999998; width: 280px;
      background: var(--flipr-bg, #1c1c1c); color: var(--flipr-text, #eee); border: 1px solid var(--flipr-border, #3a3a3a); border-radius: 6px;
      font: 12px/1.4 -apple-system, Segoe UI, Roboto, sans-serif;
      box-shadow: var(--flipr-shadow, 0 6px 20px rgba(0,0,0,.5)); user-select: none;
    }
    #flipr-bzr .fp-head {
      display: flex; align-items: center; gap: 6px; padding: 7px 9px;
      background: var(--flipr-surface, #262626); border-bottom: 1px solid var(--flipr-border, #3a3a3a); border-radius: 6px 6px 0 0;
      cursor: grab; touch-action: none;
    }
    #flipr-bzr .fp-head:active { cursor: grabbing; }
    #flipr-bzr .fp-title { font-weight: 700; color: var(--flipr-accent, #7cc); flex: 1; white-space: nowrap; }
    /* Bigger hit area: this button was small enough to miss, and a miss used to
       collapse the panel. It is now roomier AND wrapped in .fp-actions below. */
    #flipr-bzr .fp-btn { background: var(--flipr-btn, #3a3a3a); color: var(--flipr-text, #eee); border: 0; border-radius: 3px; cursor: pointer; padding: 4px 11px; font-size: 13px; line-height: 1; }
    /* Refresh is the one control in this panel you actually press, so it gets a real
       target instead of the same size as the decorative buttons. */
    #flipr-bzr .fp-btn#fp-refresh { padding: 7px 16px; font-size: 18px; font-weight: 700; }
    #flipr-bzr .fp-btn:hover { background: var(--flipr-btn-hover, #4a4a4a); }
    /* Dead zone around the buttons: still drags the panel, never minimizes it. */
    #flipr-bzr .fp-actions { display: inline-flex; align-items: center; padding: 3px 7px; }
    #flipr-bzr .fp-head-mini { display: none; color: var(--flipr-accent, #7cc); font-weight: 700; font-size: 16px; }
    #flipr-bzr .fp-toggle { color: var(--flipr-accent, #7cc); font-size: 12px; }
    #flipr-bzr .fp-body { padding: 9px; }
    /* Collapsed = a small round draggable button, same idea as FLIPR's panel. */
    #flipr-bzr.fp-collapsed { width: 44px; height: 44px; border-radius: 50%; overflow: hidden; }
    #flipr-bzr.fp-collapsed .fp-body { display: none; }
    #flipr-bzr.fp-collapsed .fp-head { width: 100%; height: 100%; border-radius: 50%; justify-content: center; padding: 0; border-bottom: 0; }
    #flipr-bzr.fp-collapsed .fp-head-full { display: none; }
    #flipr-bzr.fp-collapsed .fp-head-mini { display: inline; }
    #flipr-bzr .fp-item { font-weight: 700; margin-bottom: 2px; }
    #flipr-bzr .fp-sub { color: var(--flipr-dim, #999); font-size: 11px; margin-bottom: 8px; }
    #flipr-bzr .fp-row { display: flex; align-items: baseline; gap: 6px; padding: 3px 0; border-top: 1px solid var(--flipr-divider, #2a2a2a); }
    #flipr-bzr .fp-row:first-child { border-top: 0; }
    #flipr-bzr .fp-price { color: var(--flipr-profit, #6c6); font-weight: 700; white-space: nowrap; }
    #flipr-bzr .fp-qty { color: var(--flipr-label, #bbb); white-space: nowrap; }
    #flipr-bzr .fp-seller { color: #4aa3ff; text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; text-align: right; }
    #flipr-bzr .fp-seller:hover { text-decoration: underline; }
    #flipr-bzr .fp-empty { color: var(--flipr-dim, #999); padding: 6px 0; }
    #flipr-bzr .fp-hint { color: var(--flipr-faint, #8a8a8a); font-size: 10px; margin-top: 6px; }
    /* Docked (FLIPR is in Torn's bottom bar): "closed" hides the panel and the B button
       beside FLIPR's F button opens it, instead of the floating round puck. */
    #flipr-bzr.fp-docked.fp-collapsed { display: none; }
    #flipr-bzr-dock-btn { display: inline-flex; align-items: center; justify-content: center;
      box-sizing: border-box; width: 24px; height: 24px; padding: 0; border-radius: 4px;
      background: linear-gradient(180deg, #4fb583 0%, #2f8f5b 50%, #24704a 100%); color: #fff; border: 1px solid #1a5738; box-shadow: none; text-shadow: 0 1px 0 rgba(0,0,0,0.5);
      font-weight: bold; font-size: 14px; line-height: 1; text-indent: 0; cursor: pointer;
      user-select: none; vertical-align: middle; }
    #flipr-bzr-dock-btn:hover { background: linear-gradient(180deg, #5fc695 0%, #38a569 50%, #2b7f54 100%); color: #fff; }
  `;
  (document.head || document.documentElement).appendChild(style);

  const panel = document.createElement('div');
  panel.id = 'flipr-bzr';
  panel.style.display = 'none';
  panel.innerHTML = `
    <div class="fp-head">
      <span class="fp-title fp-head-full">Bazaar Prices</span>
      <span class="fp-head-mini" title="Bazaar Prices">B</span>
      <span class="fp-actions fp-head-full"><button class="fp-btn" id="fp-refresh" title="Refresh now">&#8635;</button></span>
      <span class="fp-toggle fp-head-full" title="Minimize">&#9662;</span>
    </div>
    <div class="fp-body">
      <div class="fp-item" id="fp-item">Open an item on the Item Market</div>
      <div class="fp-sub" id="fp-sub"></div>
      <div id="fp-list"></div>
      <div class="fp-hint">Cheapest bazaars for the item you are viewing. Buying from a bazaar skips Torn's 5% market tax. Data: weav3r.dev (W3B-opted-in bazaars only since Torn's Nov 2026 API change).</div>
    </div>
  `;
  (document.body || document.documentElement).appendChild(panel);

  const $ = (sel) => panel.querySelector(sel);
  const itemEl = $('#fp-item');
  const subEl = $('#fp-sub');
  const listEl = $('#fp-list');
  let bazaarDragging = false; // true while the user is dragging THIS panel (pauses auto-dock)

  // ONE shared saved position (top-left corner) for BOTH the expanded panel and the
  // collapsed button, so the panel always opens exactly where the button was left, and
  // the button drops exactly where the panel was (the user wanted this; FLIPR keeps the
  // two separate on purpose instead). Every apply re-clamps for the CURRENT size, so
  // neither state can end up off-screen.
  function clamp(top, left) {
    const rect = panel.getBoundingClientRect();
    const maxTop = Math.max(0, window.innerHeight - rect.height);
    const maxLeft = Math.max(0, window.innerWidth - rect.width);
    return { top: Math.min(Math.max(0, top), maxTop), left: Math.min(Math.max(0, left), maxLeft) };
  }
  function applyPos(top, left) {
    const c = clamp(top, left);
    panel.style.top = c.top + 'px';
    panel.style.left = c.left + 'px';
    panel.style.right = 'auto';
    return c;
  }
  function savePos(top, left) {
    try { localStorage.setItem(POS_KEY, JSON.stringify({ top, left })); } catch (e) { /* ignore */ }
  }
  function loadPos() {
    try {
      const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (p && typeof p.top === 'number' && typeof p.left === 'number') return p;
    } catch (e) { /* ignore */ }
    return null;
  }
  // Place the panel at its saved corner (or the default top-right), clamped for the
  // size it is RIGHT NOW. Called after any collapse/expand and on resize.
  function reflow() {
    const p = loadPos();
    if (!p) { panel.style.top = '90px'; panel.style.right = '12px'; panel.style.left = 'auto'; return; }
    const c = applyPos(p.top, p.left);
    savePos(c.top, c.left); // persist the clamped result so both states stay in agreement
  }
  function setCollapsed(state) {
    panel.classList.toggle('fp-collapsed', state);
    try { localStorage.setItem(COLLAPSED_KEY, state ? '1' : '0'); } catch (e) { /* ignore */ }
    reflow(); // re-place at the SAME shared corner, re-clamped for the new size
    avoidFliprOverlap();
  }

  // Keep this panel from overlapping the FLIPR panel. If the two share horizontal
  // space AND overlap vertically, move this one clear: below FLIPR when it is the
  // lower of the two, above FLIPR when it is the upper one. So opening a tall FLIPR
  // tab (Profits with lots of sales, etc.) PUSHES the Bazaar panel down instead of
  // hiding it behind FLIPR. Never runs mid-drag, and does nothing when the two are
  // side by side or dragged far apart (no horizontal overlap = they are left alone).
  const OVERLAP_GAP = 8;
  function avoidFliprOverlap() {
    if (bazaarDragging || panel.style.display === 'none') return;
    const fp = document.getElementById('flipr-panel');
    if (!fp) return;
    const fr = fp.getBoundingClientRect();
    const br = panel.getBoundingClientRect();
    const horiz = br.left < fr.right && br.right > fr.left;
    const vert = br.top < fr.bottom && br.bottom > fr.top;
    if (!horiz || !vert) return;
    const targetTop = br.top >= fr.top ? fr.bottom + OVERLAP_GAP : fr.top - br.height - OVERLAP_GAP;
    const c = applyPos(targetTop, br.left);
    savePos(c.top, c.left);
  }

  // Restore the collapsed state FIRST (so the size is right when we place it), then
  // position at the saved shared corner. A resize/zoom can't strand it off-screen.
  if (localStorage.getItem(COLLAPSED_KEY) === '1') panel.classList.add('fp-collapsed');
  reflow();
  window.addEventListener('resize', reflow);
  window.addEventListener('resize', avoidFliprOverlap);
  // Reposition the instant the FLIPR panel changes size (a tab opening tall content),
  // so it can never grow down over the Bazaar panel.
  const fliprEl = document.getElementById('flipr-panel');
  if (fliprEl && typeof ResizeObserver === 'function') {
    let rafPending = false;
    new ResizeObserver(() => {
      // Debounce to one run per animation frame, and defer OUT of the observer
      // callback with rAF, so a burst of FLIPR re-renders on the live Item Market
      // cannot pile up synchronous layout work (the "ResizeObserver loop" freeze).
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => { rafPending = false; avoidFliprOverlap(); });
    }).observe(fliprEl);
  }
  avoidFliprOverlap();

  $('#fp-refresh').addEventListener('click', () => {
    const it = detectItem();
    if (it) cache.delete(it.id);
    lastRenderedId = null;
    tick();
  });

  // Pointer drag + click-to-expand (a click on the collapsed round button expands it).
  (function makeDraggable() {
    const head = $('.fp-head');
    let dragging = false;
    let moved = false;
    let suppressToggle = false;
    let sx = 0, sy = 0, ox = 0, oy = 0;
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.fp-btn')) return; // buttons handle their own click
      dragging = true;
      bazaarDragging = true;
      moved = false;
      // A press in the buffer AROUND the buttons (.fp-actions) must never minimize:
      // the refresh button is small and missing it by a few pixels used to collapse
      // the panel. That zone still DRAGS, it just does not toggle on a click.
      suppressToggle = !!e.target.closest('.fp-actions');
      const rect = panel.getBoundingClientRect();
      ox = rect.left; oy = rect.top; sx = e.clientX; sy = e.clientY;
      panel.style.left = ox + 'px';
      panel.style.top = oy + 'px';
      panel.style.right = 'auto';
      head.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
      applyPos(oy + dy, ox + dx); // clamp LIVE, so it can never be dragged past the edge (like FLIPR)
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      bazaarDragging = false;
      if (!moved) {
        // A tap on the header (not a drag) toggles collapse both ways, same as
        // clicking FLIPR's header - EXCEPT in the button buffer zone (see above),
        // where a mis-aimed click should do nothing rather than minimize.
        if (!suppressToggle) setCollapsed(!panel.classList.contains('fp-collapsed'));
        return;
      }
      const rect = panel.getBoundingClientRect();
      savePos(rect.top, rect.left); // already clamped live during the move
      avoidFliprOverlap(); // if dropped on top of FLIPR, snap clear of it
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
  })();

  ////  RENDER + MAIN LOOP  ////
  function renderListings(itemId, entry) {
    listEl.innerHTML = '';
    if (entry.error) {
      const d = document.createElement('div');
      d.className = 'fp-empty';
      d.textContent = `Could not load bazaar data (${entry.error}).`;
      listEl.appendChild(d);
      return;
    }
    // Anything Torn has confirmed sold is dropped outright - that is the whole point
    // of verifying, so you stop clicking through to listings that no longer exist.
    const rows = [...(entry.listings || [])]
      .filter((l) => l.__verified !== 'gone')
      .sort((a, b) => a.price - b.price)
      .slice(0, MAX_ROWS);
    // the cheapest row is the one you would act on, so its freshness heads the panel
    lastCheckedAt = rows.length ? (Number(rows[0].last_checked) || 0) : 0;
    if (!rows.length) {
      const d = document.createElement('div');
      d.className = 'fp-empty';
      d.textContent = "No bazaar listings for this item on weav3r. Since Torn's Nov-2026 API lockdown weav3r only sees bazaars of players registered there who opted in, so coverage is thinner - this may not mean nobody is selling.";
      listEl.appendChild(d);
      return;
    }
    for (const l of rows) {
      const row = document.createElement('div');
      row.className = 'fp-row';
      const price = document.createElement('span');
      price.className = 'fp-price';
      price.textContent = money(l.price);
      const qty = document.createElement('span');
      qty.className = 'fp-qty';
      qty.textContent = `x${Number(l.quantity).toLocaleString('en-US')}`;
      const seller = document.createElement('a');
      seller.className = 'fp-seller';
      seller.textContent = l.player_name || `#${l.player_id}`;
      const rowAge = ageOf(Number(l.last_checked) || 0);
      seller.title = `Open ${l.player_name || l.player_id}'s bazaar`
        + (rowAge ? ` - weav3r last checked it ${rowAge} ago` : '')
        + (l.__verified === 'live' ? ' - CONFIRMED live with Torn just now' : '');
      // a confirmed row is worth acting on immediately; unverified ones are not marked
      if (l.__verified === 'live') price.style.textShadow = '0 0 6px rgba(110,204,110,.9)';
      seller.target = '_blank';
      seller.rel = 'noopener';
      seller.href = `https://www.torn.com/bazaar.php?userId=${l.player_id}&highlightItem=${itemId}#/`;
      row.appendChild(price);
      row.appendChild(qty);
      row.appendChild(seller);
      listEl.appendChild(row);
    }
  }

  let lastRenderedId = null;
  let lastRenderedAt = 0;  // when the on-screen numbers were fetched
  let lastCount = 0;       // how many listings that fetch returned
  let lastCheckedAt = 0;   // weav3r's last_checked for the CHEAPEST listing on screen

  // Turn an epoch-seconds stamp into a short age like '39s' or '2m 10s'.
  function ageOf(epochSecs) {
    if (!epochSecs) return '';
    const secs = Math.max(0, Math.round(Date.now() / 1000 - epochSecs));
    if (secs < 90) return secs + 's';
    return Math.floor(secs / 60) + 'm ' + (secs % 60) + 's';
  }

  // How stale the data is. NB: do NOT use weav3r's generated_at - that is just when
  // the response was built, so it always reads ~0 and tells you nothing (two probe
  // runs 307s apart had generated_at 306s apart). last_checked is when weav3r
  // actually re-verified that bazaar, which is the number that matters.
  function dataAgeLabel() {
    const a = ageOf(lastCheckedAt);
    return a ? 'checked ' + a + ' ago' : '';
  }
  let inFlight = false;

  // Always together with FLIPR's dock: when FLIPR sits in Torn's bottom bar (its F
  // button exists), a B button sits right after it and opens/closes this panel. It
  // follows F if F is dragged to another slot. Not docked -> no button, the floating
  // panel and puck behave as before. DOM-only, runs every tick (cheap).
  function syncDock() {
    const f = document.getElementById('flipr-dock-btn');
    let b = document.getElementById('flipr-bzr-dock-btn');
    const want = !!(f && f.parentNode) && bzrEnabled();
    panel.classList.toggle('fp-docked', want);
    if (!want) { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement('button');
      b.id = 'flipr-bzr-dock-btn';
      b.type = 'button';
      b.className = f.className; // same bar-button styling and hit area as F
      b.textContent = 'B';
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!isItemMarketPage()) return; // nothing to show off the Item Market
        setCollapsed(!panel.classList.contains('fp-collapsed'));
      });
    }
    b.title = isItemMarketPage() ? 'Bazaar Prices - open/close' : 'Bazaar Prices (opens on the Item Market)';
    if (f.style.width) { b.style.width = f.style.width; b.style.height = f.style.height; }
    if (f.nextElementSibling !== b) f.after(b);
  }

  async function tick() {
    try { syncDock(); } catch (e) { log('syncDock failed', e); }
    if (!isItemMarketPage() || !bzrEnabled()) { panel.style.display = 'none'; return; }
    panel.style.display = '';

    const it = detectItem();
    if (!it) {
      itemEl.textContent = 'No item detected';
      subEl.textContent = 'Click an item on the Item Market to see its bazaar prices.';
      if (lastRenderedId !== 'none') { listEl.innerHTML = ''; lastRenderedId = 'none'; }
      return;
    }
    if (inFlight) return;

    if (it.id === lastRenderedId) {
      // Same item still on screen. Past the refresh window, drop the cached copy and
      // fall through to re-fetch; otherwise just keep the age label counting up so it
      // is obvious how fresh these prices are.
      if (Date.now() - lastRenderedAt >= AUTO_REFRESH_MS) {
        cache.delete(it.id);
        lastRenderedId = null;
      } else {
        subEl.textContent = `via ${it.source} - ${lastCount} listing(s) - ${dataAgeLabel()}`;
        return;
      }
    }

    inFlight = true;
    const name = nameForId(it.id); // DOM lookup only here, when the item actually changed
    itemEl.textContent = name ? `${name} (#${it.id})` : `Item #${it.id}`;
    subEl.textContent = `via ${it.source} - loading...`;
    try {
      const entry = await getListings(it.id);
      // Throttled: the global gap has not elapsed. Leave lastRenderedId unset so the
      // next poll retries once the gap passes, and show that we are holding, not stuck.
      if (entry.throttled) { subEl.textContent = `via ${it.source} - waiting...`; return; }
      const now = detectItem();
      if (!now || now.id !== it.id) return;
      renderListings(it.id, entry);
      // (Live Torn confirmation of the top rows removed Nov 2026 - see the note where
      // verifyTopListings used to live. weav3r rows now stand on their own crawl age.)
      const count = entry.listings ? entry.listings.length : 0;
      subEl.textContent = entry.error ? `via ${it.source}` : `via ${it.source} - ${count} listing(s) - ${dataAgeLabel()}`;
      lastRenderedId = it.id;
      lastRenderedAt = Date.now();
      lastCount = count;
    } finally {
      inFlight = false;
    }
  }

  // Staggered start, same reasoning as the log poll: let the page finish first.
  setTimeout(() => { tick(); setInterval(tick, POLL_MS); }, 2500);
  log('FLIPR Bazaar add-on loaded');
})();
