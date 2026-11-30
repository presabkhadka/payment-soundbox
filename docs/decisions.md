# Technical decisions (Phase 0)

Verified against `@vendure/core` 3.8.2, `kokoro-js` 1.2.1 (`@huggingface/transformers` 3.8.1), Node 24, Apple M4.

## Trigger
- `OrderStateTransitionEvent` (`fromState`, `toState`, `ctx`, `order`), filtered on `toState === 'PaymentSettled'`.
- Published inside `OrderService.transitionToState`'s transaction. `EventBus.ofType()` waits for the commit
  and **drops the event if the transaction rolls back**, then hands subscribers a ctx copy without the
  transaction manager. So subscribers only see committed transitions and can query safely with `event.ctx`.
- `event.order` relations are not guaranteed, so the listener reloads the order with `customer` + `channels`.
- Amount: `Order.totalWithTax` (getter, integer minor units) + `Order.currencyCode`.

## Kokoro
- `KokoroTTS.from_pretrained(modelId, { dtype, device })`; Node devices: `'cpu'` (also `wasm`/`webgpu` for browsers).
- `generate(text, { voice, speed })` → `RawAudio { audio: Float32Array, sampling_rate: 24000 }`.
- `RawAudio.toWav()` produces **32-bit float WAV** (format 3, ~4 bytes/sample). We encode **16-bit PCM WAV**
  ourselves instead: half the size and playable in every browser (incl. Safari).
- Only English voices are accepted by `generate` (`a*` = en-US, `b*` = en-GB); `tts.voices` lists them.
  Voice files for other languages ship in the package but `_validate_voice` rejects them.
- Kokoro's own normaliser turns `$12.50` into words, but only for `$`/`£`, so the plugin produces the
  currency words itself and leaves the number as digits (the phonemizer reads digits naturally).
- Model files are cached in `<node_modules>/@huggingface/transformers/.cache/` by default (wiped on reinstall).
  The plugin exposes `cacheDir` (sets `env.cacheDir`) and `allowRemoteModels` for offline deployments.

## Benchmark (M4, 3 short sentences, CPU)

| dtype | model file | RSS after warm-up | synth per sentence | load (cached) |
|---|---|---|---|---|
| **q8** (default) | 92 MB | ~450 MB | 0.9–1.4 s (RTF ~0.38) | 0.2 s |
| q4 | 304 MB | ~940 MB | 0.6–0.8 s | 7 s |
| fp32 | 321 MB | ~950 MB | 0.6–0.9 s | 8 s |

q8 is the default: half the memory, and the latency is hidden by pre-warming the clip as soon as the event fires.

## Architecture (agreed with the owner)
- **Audio is never stored.** On the event the server synthesizes into an in-memory TTL cache (default 60 s);
  `GET /payment-announcer/audio/:id` serves from the cache or re-synthesizes from the saved text on a miss.
- The DB keeps a small text-only `PaymentAnnouncement` row: unique `idempotencyKey = payment-settled:<orderId>`,
  status and acks.
- **SSE** delivery (`GET /payment-announcer/stream`), read with `fetch` streaming so the Admin bearer token and
  `vendure-token` channel header can be sent. Rows are dispatched by a per-process DB poller (nudged
  immediately by local events), so announcements raised in the worker or on another instance still arrive.
- No JobQueue: no inference runs in the event callback. Each server process loads its own model copy.
- Channel isolation: a row records the order's channel IDs; a client only gets rows whose channels include
  the channel of its request context, and must hold the `ReceivePaymentAnnouncements` permission there.
