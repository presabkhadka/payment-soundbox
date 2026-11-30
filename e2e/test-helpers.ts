import { InitialData, LanguageCode, PaymentMethodHandler } from '@vendure/core';

import { GeneratedAudio, SynthesizeInput, TextToSpeechStrategy } from '../src';
import { encodeWavPcm16 } from '../src/tts/wav';

/** Authorizes on checkout; an admin must settle it, like a card capture. */
export const authorizeThenSettleHandler = new PaymentMethodHandler({
    code: 'test-authorize',
    description: [{ languageCode: LanguageCode.en, value: 'Test authorize-then-settle' }],
    args: {},
    createPayment: (_ctx, _order, amount) => ({ amount, state: 'Authorized' as const, transactionId: 'tx-auth' }),
    settlePayment: () => ({ success: true }),
});

/** Deterministic stand-in for Kokoro so CI never downloads a model. */
export class FakeTtsStrategy implements TextToSpeechStrategy {
    readonly key = 'fake';
    calls: SynthesizeInput[] = [];
    failWith: Error | undefined;

    /** Simulated synthesis time, to observe queuing. */
    delayMs = 0;
    active = 0;
    maxActive = 0;

    async synthesize(input: SynthesizeInput): Promise<GeneratedAudio> {
        this.calls.push(input);
        this.active++;
        this.maxActive = Math.max(this.maxActive, this.active);
        try {
            if (this.delayMs) await new Promise(r => setTimeout(r, this.delayMs));
        } finally {
            this.active--;
        }
        if (this.failWith) throw this.failWith;
        return {
            buffer: encodeWavPcm16(new Float32Array(240), 24000),
            contentType: 'audio/wav',
            extension: 'wav',
            durationMs: 10,
        };
    }

    validateVoice(voice: string) {
        if (voice !== 'af_heart') throw new Error(`Unsupported voice ${voice}`);
    }
}

export const initialData: InitialData = {
    defaultLanguage: LanguageCode.en,
    defaultZone: 'Europe',
    taxRates: [{ name: 'Standard Tax', percentage: 0 }],
    shippingMethods: [{ name: 'Free', price: 0 }],
    paymentMethods: [{ name: 'Test authorize', handler: { code: authorizeThenSettleHandler.code, arguments: [] } }],
    countries: [{ name: 'United Kingdom', code: 'GB', zone: 'Europe' }],
    collections: [],
};

export interface SseEvent {
    id?: string;
    event?: string;
    data: string;
}

/**
 * Opens an SSE stream with `fetch` (like the browser client does) and collects events until
 * `stop` returns true or the timeout passes.
 */
export async function readSse(
    fetchFn: (url: string, init: RequestInit) => Promise<Response>,
    url: string,
    opts: { stop?: (events: SseEvent[]) => boolean; timeoutMs?: number; onOpen?: () => Promise<void> } = {},
): Promise<{ status: number; events: SseEvent[] }> {
    const controller = new AbortController();
    const res = await fetchFn(url, { signal: controller.signal });
    const events: SseEvent[] = [];
    if (res.status !== 200 || !res.body) {
        controller.abort();
        return { status: res.status, events };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 3000);
    let opened = false;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let index: number;
            while ((index = buffer.indexOf('\n\n')) >= 0) {
                const block = buffer.slice(0, index);
                buffer = buffer.slice(index + 2);
                const event: SseEvent = { data: '' };
                for (const line of block.split('\n')) {
                    if (line.startsWith('id: ')) event.id = line.slice(4);
                    else if (line.startsWith('event: ')) event.event = line.slice(7);
                    else if (line.startsWith('data: ')) event.data += line.slice(6);
                }
                if (event.event) events.push(event);
            }
            if (!opened) {
                opened = true;
                await opts.onOpen?.();
            }
            if (opts.stop?.(events)) break;
        }
    } catch (e) {
        if ((e as Error).name !== 'AbortError') throw e;
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
    return { status: 200, events };
}
