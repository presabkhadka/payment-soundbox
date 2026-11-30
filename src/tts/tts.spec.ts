import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AudioCache, Semaphore } from './audio-cache';
import { KokoroTtsStrategy } from './kokoro-tts-strategy';
import { GeneratedAudio } from './text-to-speech-strategy';
import { encodeWavPcm16 } from './wav';

const kokoro = vi.hoisted(() => ({
    from_pretrained: vi.fn(),
    generate: vi.fn(),
}));
vi.mock('@huggingface/transformers', () => ({ env: { cacheDir: null, allowRemoteModels: true } }));
vi.mock('kokoro-js', () => ({ KokoroTTS: { from_pretrained: kokoro.from_pretrained } }));

const fakeAudio = (n = 10): GeneratedAudio => ({ buffer: Buffer.alloc(n), contentType: 'audio/wav', extension: 'wav' });

describe('encodeWavPcm16', () => {
    it('writes a valid 16-bit mono PCM header and clamps samples', () => {
        const wav = encodeWavPcm16(new Float32Array([0, 1, -1, 2, -2, 0.5]), 24000);
        expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
        expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
        expect(wav.readUInt16LE(20)).toBe(1); // PCM
        expect(wav.readUInt16LE(22)).toBe(1); // mono
        expect(wav.readUInt32LE(24)).toBe(24000);
        expect(wav.readUInt16LE(34)).toBe(16);
        expect(wav.readUInt32LE(40)).toBe(12);
        expect(wav.length).toBe(44 + 12);
        expect([0, 1, 2, 3, 4, 5].map(i => wav.readInt16LE(44 + i * 2))).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
    });
});

describe('Semaphore', () => {
    it('never runs more than `limit` tasks at once', async () => {
        const sem = new Semaphore(2);
        let active = 0;
        let peak = 0;
        const task = () =>
            sem.run(async () => {
                peak = Math.max(peak, ++active);
                await new Promise(r => setTimeout(r, 5));
                active--;
            });
        await Promise.all([task(), task(), task(), task(), task()]);
        expect(peak).toBe(2);
    });
});

describe('AudioCache', () => {
    it('shares one synthesis between concurrent callers', async () => {
        const cache = new AudioCache(60_000);
        const produce = vi.fn(async () => fakeAudio());
        const [a, b] = await Promise.all([cache.get('1', produce), cache.get('1', produce)]);
        expect(a).toBe(b);
        expect(produce).toHaveBeenCalledTimes(1);
    });
    it('drops entries after the TTL', async () => {
        let now = 0;
        const cache = new AudioCache(1000, 100, () => now);
        await cache.get('1', async () => fakeAudio());
        expect(cache.has('1')).toBe(true);
        now = 1001;
        expect(cache.has('1')).toBe(false);
    });
    it('does not cache failures', async () => {
        const cache = new AudioCache(60_000);
        await expect(cache.get('1', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
        await expect(cache.get('1', async () => fakeAudio())).resolves.toBeTruthy();
    });
    it('evicts the oldest entry beyond maxEntries', async () => {
        const cache = new AudioCache(60_000, 2);
        for (const k of ['a', 'b', 'c']) await cache.get(k, async () => fakeAudio());
        expect([cache.has('a'), cache.has('b'), cache.has('c')]).toEqual([false, true, true]);
    });
});

describe('KokoroTtsStrategy', () => {
    const instance = {
        voices: { af_heart: { name: 'Heart', language: 'en-us' } },
        generate: kokoro.generate,
    };
    beforeEach(() => {
        kokoro.from_pretrained.mockReset();
        kokoro.generate.mockReset();
        kokoro.generate.mockResolvedValue({ audio: new Float32Array(2400), sampling_rate: 24000 });
    });
    afterEach(() => vi.useRealTimers());

    it('loads the model once, even for concurrent first requests, and reuses it', async () => {
        kokoro.from_pretrained.mockImplementation(async () => {
            await new Promise(r => setTimeout(r, 10));
            return instance;
        });
        const tts = new KokoroTtsStrategy({ dtype: 'q8' });
        expect(tts.status()).toBe('idle');
        const results = await Promise.all([1, 2, 3].map(() => tts.synthesize({ text: 'Hi.', voice: 'af_heart' })));
        await tts.synthesize({ text: 'Again.', voice: 'af_heart' });
        expect(kokoro.from_pretrained).toHaveBeenCalledTimes(1);
        expect(kokoro.from_pretrained).toHaveBeenCalledWith('onnx-community/Kokoro-82M-v1.0-ONNX', {
            dtype: 'q8',
            device: 'cpu',
        });
        expect(kokoro.generate).toHaveBeenCalledTimes(4);
        expect(tts.status()).toBe('ready');
        expect(results[0]).toMatchObject({ contentType: 'audio/wav', extension: 'wav', durationMs: 100 });
        expect(results[0].buffer.length).toBe(44 + 2400 * 2);
    });

    it('rejects empty text before touching the model', async () => {
        const tts = new KokoroTtsStrategy();
        await expect(tts.synthesize({ text: '  ', voice: 'af_heart' })).rejects.toThrow(/empty/);
        expect(kokoro.from_pretrained).not.toHaveBeenCalled();
    });

    it('rejects unknown voices with the available list', async () => {
        kokoro.from_pretrained.mockResolvedValue(instance);
        const tts = new KokoroTtsStrategy();
        await expect(tts.synthesize({ text: 'Hi.', voice: 'af_nobody' })).rejects.toThrow(/Available: af_heart/);
        expect(() => tts.validateVoice('ef_dora')).toThrow(/not supported/);
        expect(() => tts.validateVoice('bm_george')).not.toThrow();
    });

    it('reports a failed load and retries on the next call', async () => {
        kokoro.from_pretrained.mockRejectedValueOnce(new Error('download failed')).mockResolvedValue(instance);
        const tts = new KokoroTtsStrategy();
        await expect(tts.synthesize({ text: 'Hi.', voice: 'af_heart' })).rejects.toThrow('download failed');
        expect(tts.status()).toBe('failed');
        await expect(tts.synthesize({ text: 'Hi.', voice: 'af_heart' })).resolves.toBeTruthy();
        expect(kokoro.from_pretrained).toHaveBeenCalledTimes(2);
    });

    it('surfaces inference errors and times out slow synthesis', async () => {
        kokoro.from_pretrained.mockResolvedValue(instance);
        const tts = new KokoroTtsStrategy({ synthesisTimeoutMs: 20 });
        kokoro.generate.mockRejectedValueOnce(new Error('onnx error'));
        await expect(tts.synthesize({ text: 'Hi.', voice: 'af_heart' })).rejects.toThrow('onnx error');
        kokoro.generate.mockImplementationOnce(() => new Promise(() => undefined));
        await expect(tts.synthesize({ text: 'Hi.', voice: 'af_heart' })).rejects.toThrow(/timed out/);
    });

    it('validates options', () => {
        expect(() => new KokoroTtsStrategy({ dtype: 'int3' as never })).toThrow(/dtype/);
        expect(() => new KokoroTtsStrategy({ synthesisTimeoutMs: 0 })).toThrow(/synthesisTimeoutMs/);
    });
});
