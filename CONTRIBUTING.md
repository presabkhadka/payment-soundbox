# Contributing

Issues and pull requests are welcome.

```bash
pnpm install
pnpm typecheck
pnpm test          # unit + e2e (Vendure test server on sql.js, fake TTS) — no model download
pnpm build
```

- On Linux x64, install with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip pnpm install`. Otherwise onnxruntime-node tries to download CUDA binaries that aren't needed. CI sets this too.
- `E2E_DB=postgres TZ=Asia/Kathmandu E2E_PG_PASSWORD=… pnpm exec vitest run e2e` runs the e2e suite on a real Postgres in a throwaway `e2e_*` database. sql.js can't show time-zone bugs, so CI runs this too.
- `RUN_KOKORO_SMOKE=1 pnpm test` also runs the real Kokoro model. It downloads ~92 MB once. Keep it out of CI.
- `pnpm spike [dtype]` benchmarks Kokoro load time, latency and memory.
- Add tests alongside changes: unit specs live next to the code (`src/**/*.spec.ts`), Vendure e2e specs in `e2e/`.
- The announcement path must never throw into Vendure's payment flow, and must never send one channel's announcements or audio to another channel. The e2e suite covers both; please keep it green.
