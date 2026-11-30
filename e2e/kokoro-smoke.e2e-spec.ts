import { describe, expect, it } from 'vitest';

import { KokoroTtsStrategy } from '../src';

// Downloads (~92 MB, once) and runs the real Kokoro model. Opt-in: RUN_KOKORO_SMOKE=1 pnpm test
describe.skipIf(!process.env.RUN_KOKORO_SMOKE)('Kokoro smoke test (real model)', () => {
    it('synthesizes an announcement into a playable 16-bit WAV, reusing the loaded model', async () => {
        const tts = new KokoroTtsStrategy({ dtype: 'q8' });
        const first = await tts.synthesize({ text: 'Alex Morgan paid 125 dollars.', voice: 'af_heart' });
        const started = Date.now();
        const second = await tts.synthesize({ text: 'Sam paid 49 euros and 90 cents.', voice: 'af_heart' });
        const secondMs = Date.now() - started;

        for (const audio of [first, second]) {
            expect(audio.contentType).toBe('audio/wav');
            expect(audio.buffer.toString('ascii', 0, 4)).toBe('RIFF');
            expect(audio.buffer.readUInt16LE(20)).toBe(1); // PCM
            expect(audio.buffer.readUInt16LE(34)).toBe(16); // 16-bit
            expect(audio.buffer.readUInt32LE(24)).toBe(24000);
            expect(audio.durationMs).toBeGreaterThan(1000);
            expect(audio.durationMs).toBeLessThan(8000);
        }
        expect(tts.status()).toBe('ready');
        // second call must not reload the model
        expect(secondMs).toBeLessThan(10_000);
    }, 300_000);
});
