# Changelog

## 0.1.0 – 2026-11-30

- First release: `PaymentSettled` announcements with local Kokoro TTS, SSE delivery, the Dashboard Soundbox page and the browser client.
- Bursts: a client speaks at most `maxQueue` (default 5) waiting announcements and reports the rest as skipped; audio expiry counts from delivery, not creation.
- Per-screen filters on the Soundbox page: choose channels (one stream each, one shared queue) and payment methods. Payloads include `paymentMethods`; new `GET /payment-announcer/filter-options`; client options `getChannelTokens`, `filter`, `setChannelTokens()`, `setFilter()`.
- Soundbox page follows the Dashboard layout: status badge and Enable sound in the title row, Recent announcements table with order links, Playback and Announce side cards. Payloads include `orderId`. Works with Dashboard 3.7 and 3.8.
