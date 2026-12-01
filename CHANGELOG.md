# Changelog

## 0.1.1 – 2026-12-01

- Fix: on Postgres, announcements were never delivered, replayed or served when the database's time zone differed from the server's (e.g. a UTC database behind a server in Asia/Kathmandu). The announcement's `createdAt` was set by the database's `now()` but compared in the server's local time, so every announcement looked hours old. It is now written by the app. Rows created by 0.1.0 under that setup are simply treated as old.
- The e2e suite can run on Postgres (`E2E_DB=postgres`). CI now also runs it against a UTC Postgres with `TZ=Asia/Kathmandu`.
- README install steps: the pnpm build-script allowlist (`allowBuilds` / `onlyBuiltDependencies`), the migration, and the Dashboard `pluginPackageScanner.nodeModulesRoot` setting that pnpm projects need for the Soundbox page to appear.

## 0.1.0 – 2026-11-30

- First release: `PaymentSettled` announcements with local Kokoro TTS, SSE delivery, the Dashboard Soundbox page and the browser client.
- Bursts: a client speaks at most `maxQueue` (default 5) waiting announcements and reports the rest as skipped; audio expiry counts from delivery, not creation.
- Per-screen filters on the Soundbox page: choose channels (one stream each, one shared queue) and payment methods. Payloads include `paymentMethods`; new `GET /payment-announcer/filter-options`; client options `getChannelTokens`, `filter`, `setChannelTokens()`, `setFilter()`.
- Soundbox page follows the Dashboard layout: status badge and Enable sound in the title row, Recent announcements table with order links, Playback and Announce side cards. Payloads include `orderId`. Works with Dashboard 3.7 and 3.8.
