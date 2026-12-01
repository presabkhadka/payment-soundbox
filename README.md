# @presabkhadka/vendure-plugin-payment-announcer

Speaks paid orders out loud on the shop counter: **"Alex Morgan paid 125 dollars."**

![The Soundbox page in the Vendure Dashboard](https://raw.githubusercontent.com/presabkhadka/payment-soundbox/main/docs/image.png)

- Triggers once per order, when it reaches `PaymentSettled`. Authorizations and partial payments never trigger it.
- Speech is generated **locally** with [Kokoro 82M](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) via `kokoro-js`. There's no paid API and no API key.
- Audio is **served and dropped**, never stored. Clips live in memory for `audioRetentionSeconds`.
- Browsers receive announcements over **Server-Sent Events**, scoped to their channel and permission.
- Includes a **Soundbox** page for the Vendure Dashboard, and a framework-agnostic browser client for custom POS apps.
- Announcement failures never affect the order or its payment.

Requires Vendure ≥ 3.7 (tested on 3.7.4 and 3.8.2) and Node ≥ 20.

## Install

### 1. Add the package

```bash
pnpm add @presabkhadka/vendure-plugin-payment-announcer
```

With pnpm, allow `onnxruntime-node` to run its install script. In `pnpm-workspace.yaml`, **add it to the lists you already have**. Don't paste a `[...]` list inside an existing one:

```yaml
# pnpm 11 and later
allowBuilds:
    onnxruntime-node: true

# pnpm 10
onlyBuiltDependencies:
    - onnxruntime-node
```

If pnpm already wrote `onnxruntime-node: set this to true or false` under `allowBuilds`, replace that placeholder with `true`.

**Linux servers and Docker:** `onnxruntime-node` 1.21, pinned by `@huggingface/transformers`, tries to download optional CUDA (GPU) binaries during install on Linux x64. That download can fail and abort the install. The plugin runs on the CPU, and the CPU binaries ship inside the npm package, so skip the download:

```bash
ONNXRUNTIME_NODE_INSTALL_CUDA=skip pnpm install
```

In a Dockerfile, use `ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip` before the install step. With npm you can instead add `onnxruntime-node-install-cuda=skip` to `.npmrc`.

### 2. Register the plugin

```ts
// vendure-config.ts
import { KokoroTtsStrategy, PaymentAnnouncerPlugin } from '@presabkhadka/vendure-plugin-payment-announcer';

plugins: [
    PaymentAnnouncerPlugin.init({
        voice: 'af_heart',
        allowGuestOrders: true,
        ttsStrategy: new KokoroTtsStrategy({ dtype: 'q8', cacheDir: './.cache/models', preload: true }),
    }),
],
```

### 3. Create the table

The plugin adds a `payment_announcement` table. With `synchronize: false`, which is the default for real databases, generate a migration, check it creates only that table, and run it:

```bash
pnpm exec vendure migrate -g payment-announcer   # writes src/migrations/<timestamp>-payment-announcer.ts
pnpm exec vendure migrate --run                  # or let runMigrations() apply it on the next start
```

Until the table exists, the server logs `relation "payment_announcement" does not exist` and nothing is announced.

### 4. Show the Soundbox page in the Dashboard

The Dashboard's Vite plugin has to find this package's Dashboard extension in `node_modules`. With **pnpm**, point its scanner at your project's `node_modules` in `vite.config.mts`:

```ts
vendureDashboardPlugin({
    vendureConfigPath: pathToFileURL('./src/vendure-config.ts'),
    // pnpm keeps packages under node_modules/.pnpm; without this the Soundbox page is missing.
    pluginPackageScanner: { nodeModulesRoot: resolve(__dirname, 'node_modules') },
    // ...
}),
```

Then rebuild the Dashboard, e.g. `pnpm build:dashboard` or restart `vendure dev`. **Sales → Soundbox** appears for users with the permission below.

### 5. Grant the permission

Grant the new **`ReceivePaymentAnnouncements`** permission to the roles that should hear announcements, for example a "Counter" role on one channel. SuperAdmins have it automatically.

## Using it

Open **Sales → Soundbox** in the Dashboard on the counter computer. Browsers block audio until the user interacts with the page, so after a reload click **Enable sound** in the title row once. If you have already clicked somewhere else in the tab, sound turns on by itself. Announcements then play one after another.

The page has:

- a status badge in the title row (Listening, Reconnecting, Not allowed);
- **Recent announcements:** a table with the time, the spoken sentence, a link to the order, the payment method and whether it was played, muted or skipped;
- **Playback:** volume and a mute toggle;
- **Announce:** which channels and payment methods this screen speaks (see below).

Under **Announce**, each Soundbox screen chooses what it speaks. The choice is saved in that browser, so different counters can differ:

- **Channels:** all channels where the admin has `ReceivePaymentAnnouncements` (the default), or specific ones. An order that belongs to several selected channels is spoken once.
- **Payment methods:** all (the default), or specific ones, e.g. only "Cash" at the cash desk.

"All" stays all: channels and payment methods added later are included automatically.

### Custom POS / storefront client

```ts
import { AnnouncementClient } from '@presabkhadka/vendure-plugin-payment-announcer/client';

const client = new AnnouncementClient({
    serverUrl: 'https://shop.example.com',
    getAuthToken: () => sessionToken,         // Admin API bearer token (omit when using cookie sessions)
    getChannelTokens: () => ['kathmandu-token', 'pokhara-token'],  // one stream per channel, one shared queue
    filter: a => a.paymentMethods?.includes('cash') ?? false,      // optional: only cash payments
    storageKey: 'soundbox-played',            // never replay after a reload
    onConnectionChange: status => render(status),
});
client.start();
enableButton.onclick = () => client.enableSound();
```

The client:
- keeps at most `maxQueue` announcements waiting (default `5`). During a burst the oldest waiting ones are dropped and reported through `onSkipped(announcement, 'backlog')`, so the speaker stays current instead of talking for minutes. Pass `maxQueue: Infinity` to speak everything;
- reconnects with exponential backoff;
- ignores ids it has already played;
- plays clips sequentially;
- releases object URLs after each clip;
- sends `delivered` and `played` acknowledgements.

## Options

| Option | Default | |
|---|---|---|
| `enabled` | `true` | Master switch |
| `ttsStrategy` | `new KokoroTtsStrategy()` | Any `TextToSpeechStrategy` |
| `voice` | `af_heart` | Kokoro English voices: `af_*`, `am_*` (US), `bf_*`, `bm_*` (UK) |
| `speed` | `1` | 0.5–2 |
| `announcementTemplate` | `{{customerName}} paid {{amountInWords}}.` | Tokens: `{{customerName}}`, `{{amountInWords}}`, `{{orderCode}}`. Unknown tokens fail at startup |
| `allowGuestOrders` | `false` | Announce orders without a registered customer account |
| `speakCustomerName` | `true` | `false` = privacy mode, always says `guestName` |
| `guestName` | `A customer` | |
| `currencyWords` | built-in list | e.g. `{ NPR: { major: ['rupee', 'rupees'], minor: ['paisa', 'paisa'] } }` |
| `maxTextLength` | `180` | |
| `audioRetentionSeconds` | `120` | How long audio stays fetchable and replayable, counted from when a client received the announcement (or from creation if none has yet). Also the in-memory cache lifetime |
| `maxConcurrentSynthesis` | `1` | Per process |
| `prewarmAudio` | `true` | Synthesize as soon as the order is paid |
| `pollIntervalMs` | `3000` | How often each server process checks for announcements created elsewhere |

`KokoroTtsStrategy` options: `modelId`, `dtype` (`q8`), `cacheDir`, `allowRemoteModels`, `preload`, `synthesisTimeoutMs`.

## Amounts

`Order.totalWithTax` is read in minor units and converted using the currency's ISO 4217 decimals:

| Order total | Spoken |
|---|---|
| USD 125.00 | 125 dollars |
| EUR 49.90 | 49 euros and 90 cents |
| JPY 500 | 500 yen |
| unlisted currencies | `Intl` names, e.g. "1234567 Swedish kronor" |

## Resources and deployment

Measured on an Apple M4 CPU with three short sentences:

| dtype | Download | Process RAM | Per announcement |
|---|---|---|---|
| **q8** (default) | 92 MB | ~450 MB | 0.9–1.4 s |
| fp32 / q4 | ~310 MB | ~950 MB | 0.6–0.9 s |

The browser does almost nothing: it receives a ~200-byte event and downloads a ~170 KB WAV.

- **Model cache.** The model downloads on first use to `node_modules/@huggingface/transformers/.cache` unless you set `cacheDir`. For offline servers, warm the cache once, then set `allowRemoteModels: false`.
- **Server processes only.** The model loads only in server processes, never in the worker. Each server process holds its own copy.
- **Multiple instances.** Announcements are written to the database, and every server process polls for new ones. A client connected to any instance receives every announcement, even when the payment was settled on another instance or in the worker. On a cache miss (another instance, or after a restart), the audio is re-synthesized from the saved sentence.
- **Proxies.** Put the SSE endpoint behind a proxy without response buffering. The plugin sends `X-Accel-Buffering: no` for nginx.

## Limitations

- **English only.** `kokoro-js` 1.x accepts only its English voices (`a*` US, `b*` UK), and amounts are phrased in English.
- **Memory.** Each Vendure server process loads its own copy of the model (~450 MB with `q8`).
- **What "played" means.** A `PLAYED` status means the browser played the clip. It can't tell whether anyone was there to hear it, or whether the speakers were on.
- **Muting.** Announcements that arrive while a Soundbox is muted are skipped, not saved for later.
- **Bursts.** Many payments settling at once are all recorded, each exactly once, and clips are generated one at a time (about 1 s each on a modern CPU). The Soundbox speaks only the newest 5 waiting announcements and lists the others as "skipped (backlog)".

The order link uses the order's database id. On stores with a custom `EntityIdStrategy` that encodes ids in the API, the link points to the wrong id.

## REST endpoints

All endpoints require `ReceivePaymentAnnouncements` on the channel given by the `vendure-token` header.

- `GET /payment-announcer/stream`: SSE `announcement` events, `{ id, orderId, orderCode, text, audioUrl, contentType, paymentMethods, createdAt }`. On connect, it replays recent unplayed announcements.
- `GET /payment-announcer/filter-options`: `{ channels: [{ id, code, token }], paymentMethods: [{ code, name }] }`, covering the channels where the user holds the permission and their payment methods.
- `GET /payment-announcer/audio/:id`: `audio/wav`, `Cache-Control: private, no-store`. Returns 404 for other channels' announcements and 410 once expired.
- `POST /payment-announcer/announcements/:id/ack`: `{ "stage": "delivered" | "played" }`.

## Development

```bash
pnpm test                       # unit + e2e (fake TTS, sql.js)
RUN_KOKORO_SMOKE=1 pnpm test    # also runs the real Kokoro model
E2E_DB=postgres TZ=Asia/Kathmandu E2E_PG_PASSWORD=… pnpm exec vitest run e2e   # e2e on a real (UTC) Postgres
pnpm spike                      # benchmark Kokoro dtypes
pnpm build
```

Design notes: [docs/decisions.md](docs/decisions.md).

## License

MIT. Kokoro model weights are Apache-2.0.

`kokoro-js` depends on [`phonemizer`](https://www.npmjs.com/package/phonemizer), a WebAssembly build of eSpeak NG. eSpeak NG is GPL-3.0 upstream, though the npm package declares Apache-2.0. Review this if your project has strict licence requirements.
