// Phase 0 spike: load Kokoro in Node, synthesize a few announcements, report timings + memory.
// Usage: node scripts/spike-kokoro.mjs [dtype] [outDir]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KokoroTTS } from 'kokoro-js';

const dtype = process.argv[2] ?? 'q8';
const outDir = process.argv[3] ?? 'scratch';
mkdirSync(outDir, { recursive: true });
const mb = n => (n / 1024 / 1024).toFixed(0) + ' MB';

const t0 = performance.now();
const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype, device: 'cpu' });
console.log(`[${dtype}] load: ${(performance.now() - t0).toFixed(0)} ms, rss ${mb(process.memoryUsage().rss)}`);

const sentences = ['Alex Morgan paid 125 dollars.', 'Sam paid 49 euros and 90 cents.', 'A customer paid 20 dollars.'];
for (const [i, text] of sentences.entries()) {
    const t = performance.now();
    const audio = await tts.generate(text, { voice: 'af_heart' });
    const ms = performance.now() - t;
    const secs = audio.audio.length / audio.sampling_rate;
    console.log(`  "${text}" -> ${ms.toFixed(0)} ms, ${secs.toFixed(2)} s audio @ ${audio.sampling_rate} Hz, ` +
        `${audio.audio.constructor.name}, rtf ${(ms / 1000 / secs).toFixed(2)}, rss ${mb(process.memoryUsage().rss)}`);
    writeFileSync(join(outDir, `spike-${dtype}-${i}.wav`), Buffer.from(audio.toWav()));
}
