import { TextToSpeechStrategy } from './tts/text-to-speech-strategy';

/** Spoken names for a currency's major and minor units, singular and plural. */
export interface CurrencyWords {
    major: [singular: string, plural: string];
    /** Omit for currencies without a spoken minor unit. */
    minor?: [singular: string, plural: string];
}

export interface PaymentAnnouncerOptions {
    /** Master switch. Default `true`. */
    enabled?: boolean;
    /**
     * Speech engine. Default: {@link KokoroTtsStrategy} with the `q8` Kokoro 82M model on CPU.
     */
    ttsStrategy?: TextToSpeechStrategy;
    /** Kokoro voice id (English voices: `af_*`, `am_*`, `bf_*`, `bm_*`). Default `af_heart`. */
    voice?: string;
    /** Speaking speed, 0.5–2. Default `1`. */
    speed?: number;
    /**
     * Sentence template. Allowed tokens: `{{customerName}}`, `{{amountInWords}}`, `{{orderCode}}`.
     * Default `'{{customerName}} paid {{amountInWords}}.'`
     */
    announcementTemplate?: string;
    /**
     * Announce orders whose customer has no registered user account (guest checkout) or no customer at all.
     * Default `false`.
     */
    allowGuestOrders?: boolean;
    /** When `false`, the customer's name is never spoken; `guestName` is used instead. Default `true`. */
    speakCustomerName?: boolean;
    /** Spoken instead of a name for guests, missing names or when names are hidden. Default `'A customer'`. */
    guestName?: string;
    /** Extra or overriding currency unit words, keyed by ISO code, e.g. `{ NPR: { major: ['rupee', 'rupees'] } }`. */
    currencyWords?: Record<string, CurrencyWords>;
    /** Longest sentence that will be synthesized. Default `180` characters. */
    maxTextLength?: number;
    /**
     * How long, in seconds, an announcement can still be fetched / replayed and how long its audio stays
     * in memory. Default `120`.
     */
    audioRetentionSeconds?: number;
    /** Synthesis jobs run at the same time per process. Default `1`. */
    maxConcurrentSynthesis?: number;
    /** Synthesize the audio as soon as the order is paid, so playback starts immediately. Default `true`. */
    prewarmAudio?: boolean;
    /** How often, in ms, each server process checks the database for new announcements. Default `3000`. */
    pollIntervalMs?: number;
}

export type ResolvedPaymentAnnouncerOptions = Required<PaymentAnnouncerOptions>;

export type AnnouncementStatus = 'PENDING' | 'PUBLISHED' | 'DELIVERED' | 'PLAYED' | 'FAILED';

/** What connected clients receive over the stream. Contains no personal data beyond the spoken sentence. */
export interface PaymentAnnouncementPayload {
    id: string;
    /** The order's id, for linking to it in the Dashboard. */
    orderId: string;
    orderCode: string;
    text: string;
    /** Path of the audio endpoint, relative to the Vendure server root. */
    audioUrl: string;
    contentType: string;
    /** Codes of the payment methods that paid the order, e.g. `['cash']`. */
    paymentMethods: string[];
    createdAt: string;
}

export type AckStage = 'delivered' | 'played';

/** Returned by `GET /payment-announcer/filter-options`. */
export interface FilterOptions {
    channels: Array<{ id: string; code: string; token: string }>;
    paymentMethods: Array<{ code: string; name: string }>;
}
