import { InjectableStrategy } from '@vendure/core';

export interface SynthesizeInput {
    text: string;
    voice: string;
    speed?: number;
}

export interface GeneratedAudio {
    buffer: Buffer;
    /** e.g. `audio/wav` */
    contentType: string;
    /** e.g. `wav` */
    extension: string;
    durationMs?: number;
}

/**
 * @description
 * Turns announcement text into audio. Implement this to swap Kokoro for another engine; nothing else in
 * the plugin knows which engine is used.
 *
 * Errors thrown from `init` are treated as model-loading failures, errors from `synthesize` as
 * per-announcement failures.
 */
export interface TextToSpeechStrategy extends InjectableStrategy {
    readonly key: string;
    synthesize(input: SynthesizeInput): Promise<GeneratedAudio>;
    /** Throws a helpful error if `voice` cannot be used. Called once at bootstrap. */
    validateVoice?(voice: string): void | Promise<void>;
    /** Loaded-and-ready state, for health checks. */
    status?(): TtsStatus;
}

export type TtsStatus = 'idle' | 'loading' | 'ready' | 'failed';
