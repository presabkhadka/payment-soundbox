import { Injector, Logger, ProcessContext } from '@vendure/core';

import { DEFAULT_MODEL_ID, loggerCtx } from '../constants';

import { GeneratedAudio, SynthesizeInput, TextToSpeechStrategy, TtsStatus } from './text-to-speech-strategy';
import { encodeWavPcm16 } from './wav';

/** The slice of the `kokoro-js` 1.x API this strategy relies on (verified against 1.2.1's typings). */
interface KokoroModule {
    KokoroTTS: {
        from_pretrained(
            modelId: string,
            options: { dtype?: KokoroDtype; device?: 'cpu' | 'wasm' | 'webgpu' | null },
        ): Promise<KokoroInstance>;
    };
}
interface KokoroInstance {
    readonly voices: Readonly<Record<string, { language: string; name: string }>>;
    generate(
        text: string,
        options: { voice?: string; speed?: number },
    ): Promise<{ audio: Float32Array; sampling_rate: number }>;
}
interface TransformersEnv {
    cacheDir: string | null;
    allowRemoteModels: boolean;
}

export type KokoroDtype = 'fp32' | 'fp16' | 'q8' | 'q4' | 'q4f16';
const DTYPES: KokoroDtype[] = ['fp32', 'fp16', 'q8', 'q4', 'q4f16'];

export interface KokoroTtsStrategyOptions {
    /** Hugging Face model id. Default `onnx-community/Kokoro-82M-v1.0-ONNX`. */
    modelId?: string;
    /** Model precision. `q8` (default) uses ~450 MB RAM; `fp32`/`q4` are ~35% faster but use ~950 MB. */
    dtype?: KokoroDtype;
    /** Where model files are cached. Default: inside `node_modules/@huggingface/transformers/.cache`. */
    cacheDir?: string;
    /** Set `false` for offline servers that have the model pre-cached in `cacheDir`. Default `true`. */
    allowRemoteModels?: boolean;
    /** Load the model when the server process starts instead of on the first announcement. Default `false`. */
    preload?: boolean;
    /** Give up on one synthesis after this many ms. Default `30000`. */
    synthesisTimeoutMs?: number;
}

/**
 * @description
 * Local, free text-to-speech with Kokoro 82M via `kokoro-js` (ONNX Runtime on the CPU).
 *
 * The model is loaded once per process, on first use (or at startup with `preload: true`), and shared by
 * every announcement. Concurrent first calls share the same load. A failed load is retried on the
 * next call.
 */
export class KokoroTtsStrategy implements TextToSpeechStrategy {
    readonly key = 'kokoro';
    private readonly options: Required<Omit<KokoroTtsStrategyOptions, 'cacheDir'>> & { cacheDir?: string };
    private loading: Promise<KokoroInstance> | undefined;
    private state: TtsStatus = 'idle';

    constructor(options: KokoroTtsStrategyOptions = {}) {
        this.options = {
            modelId: options.modelId ?? DEFAULT_MODEL_ID,
            dtype: options.dtype ?? 'q8',
            cacheDir: options.cacheDir,
            allowRemoteModels: options.allowRemoteModels ?? true,
            preload: options.preload ?? false,
            synthesisTimeoutMs: options.synthesisTimeoutMs ?? 30_000,
        };
        if (!DTYPES.includes(this.options.dtype)) {
            throw new Error(`KokoroTtsStrategy: dtype must be one of ${DTYPES.join(', ')}`);
        }
        if (!(this.options.synthesisTimeoutMs > 0)) {
            throw new Error('KokoroTtsStrategy: synthesisTimeoutMs must be > 0');
        }
    }

    init(injector: Injector) {
        if (this.options.preload && injector.get(ProcessContext).isServer) {
            this.load().catch(() => undefined); // logged in load(); retried on first use
        }
    }

    status(): TtsStatus {
        return this.state;
    }

    validateVoice(voice: string) {
        // Kokoro-js 1.x only accepts its English voices: a = US English, b = British English.
        if (!/^[ab][fm]_[a-z]+$/.test(voice)) {
            throw new Error(
                `Voice "${voice}" is not supported by kokoro-js. Use an English voice such as af_heart, ` +
                    'af_bella, am_michael, bf_emma or bm_george.',
            );
        }
    }

    async synthesize({ text, voice, speed }: SynthesizeInput): Promise<GeneratedAudio> {
        if (!text?.trim()) {
            throw new Error('Cannot synthesize empty text');
        }
        const tts = await this.load();
        if (!tts.voices[voice]) {
            throw new Error(`Voice "${voice}" not found. Available: ${Object.keys(tts.voices).join(', ')}`);
        }
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
                () => reject(new Error(`Synthesis timed out after ${this.options.synthesisTimeoutMs} ms`)),
                this.options.synthesisTimeoutMs,
            );
        });
        try {
            const raw = await Promise.race([tts.generate(text, { voice, speed }), timeout]);
            return {
                buffer: encodeWavPcm16(raw.audio, raw.sampling_rate),
                contentType: 'audio/wav',
                extension: 'wav',
                durationMs: Math.round((raw.audio.length / raw.sampling_rate) * 1000),
            };
        } finally {
            clearTimeout(timer);
        }
    }

    private load(): Promise<KokoroInstance> {
        if (!this.loading) {
            this.loading = this.loadModel().catch(err => {
                this.loading = undefined; // allow a later retry
                this.state = 'failed';
                Logger.error(`Kokoro model failed to load: ${(err as Error).message}`, loggerCtx);
                throw err;
            });
        }
        return this.loading;
    }

    private async loadModel(): Promise<KokoroInstance> {
        this.state = 'loading';
        const started = Date.now();
        // Loaded lazily so hosts that never announce (e.g. the worker) don't pay for ONNX Runtime.
        const transformers = (await import('@huggingface/transformers')) as unknown as { env: TransformersEnv };
        if (this.options.cacheDir) transformers.env.cacheDir = this.options.cacheDir;
        transformers.env.allowRemoteModels = this.options.allowRemoteModels;
        const { KokoroTTS } = (await import('kokoro-js')) as unknown as KokoroModule;
        const tts = await KokoroTTS.from_pretrained(this.options.modelId, { dtype: this.options.dtype, device: 'cpu' });
        this.state = 'ready';
        Logger.info(
            `announcement.tts.ready model=${this.options.modelId} dtype=${this.options.dtype} ms=${Date.now() - started}`,
            loggerCtx,
        );
        return tts;
    }
}
