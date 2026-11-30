import { DEFAULT_GUEST_NAME, DEFAULT_TEMPLATE, DEFAULT_VOICE } from './constants';
import { currencyFractionDigits, validateTemplate } from './formatting/announcement-formatter';
import { KokoroTtsStrategy } from './tts/kokoro-tts-strategy';
import { PaymentAnnouncerOptions, ResolvedPaymentAnnouncerOptions } from './types';

/** Applies defaults and fails fast, with a clear message, on invalid configuration. */
export function resolveOptions(options: PaymentAnnouncerOptions = {}): ResolvedPaymentAnnouncerOptions {
    const resolved: ResolvedPaymentAnnouncerOptions = {
        enabled: options.enabled ?? true,
        ttsStrategy: options.ttsStrategy ?? new KokoroTtsStrategy(),
        voice: options.voice ?? DEFAULT_VOICE,
        speed: options.speed ?? 1,
        announcementTemplate: options.announcementTemplate ?? DEFAULT_TEMPLATE,
        allowGuestOrders: options.allowGuestOrders ?? false,
        speakCustomerName: options.speakCustomerName ?? true,
        guestName: options.guestName ?? DEFAULT_GUEST_NAME,
        currencyWords: options.currencyWords ?? {},
        maxTextLength: options.maxTextLength ?? 180,
        audioRetentionSeconds: options.audioRetentionSeconds ?? 120,
        maxConcurrentSynthesis: options.maxConcurrentSynthesis ?? 1,
        prewarmAudio: options.prewarmAudio ?? true,
        pollIntervalMs: options.pollIntervalMs ?? 3000,
    };
    const fail = (message: string): never => {
        throw new Error(`PaymentAnnouncerPlugin: ${message}`);
    };
    try {
        validateTemplate(resolved.announcementTemplate);
    } catch (e) {
        fail((e as Error).message);
    }
    const intInRange = (name: keyof ResolvedPaymentAnnouncerOptions, min: number, max: number) => {
        const value = resolved[name] as number;
        if (!Number.isInteger(value) || value < min || value > max) {
            fail(`${name} must be an integer between ${min} and ${max} (got ${String(value)})`);
        }
    };
    intInRange('maxTextLength', 10, 500);
    intInRange('audioRetentionSeconds', 10, 3600);
    intInRange('maxConcurrentSynthesis', 1, 8);
    intInRange('pollIntervalMs', 250, 60_000);
    if (!(resolved.speed >= 0.5 && resolved.speed <= 2)) fail('speed must be between 0.5 and 2');
    if (!resolved.guestName.trim()) fail('guestName must not be empty');
    for (const [code, words] of Object.entries(resolved.currencyWords)) {
        try {
            currencyFractionDigits(code);
        } catch {
            fail(`currencyWords has unknown currency "${code}"`);
        }
        if (!Array.isArray(words?.major) || words.major.length !== 2) {
            fail(`currencyWords.${code}.major must be [singular, plural]`);
        }
    }
    try {
        resolved.ttsStrategy.validateVoice?.(resolved.voice);
    } catch (e) {
        fail((e as Error).message);
    }
    return resolved;
}
