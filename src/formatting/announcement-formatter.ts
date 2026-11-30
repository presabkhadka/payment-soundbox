import { DEFAULT_GUEST_NAME, TEMPLATE_TOKENS } from '../constants';
import { CurrencyWords } from '../types';

/** Thrown for input that will never format, so callers can skip instead of retrying. */
export class AnnouncementFormatError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AnnouncementFormatError';
    }
}

type TemplateToken = (typeof TEMPLATE_TOKENS)[number];
const TOKEN_PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;
const MAX_NAME_LENGTH = 40;
const KNOWN_CURRENCIES = new Set<string>(
    (Intl as unknown as { supportedValuesOf(key: 'currency'): string[] }).supportedValuesOf('currency'),
);

/**
 * Spoken unit names for common currencies. Anything not listed falls back to `Intl` currency names
 * ("125 Swiss francs"). Hosts can add or override entries with the `currencyWords` option.
 */
export const DEFAULT_CURRENCY_WORDS: Record<string, CurrencyWords> = {
    USD: { major: ['dollar', 'dollars'], minor: ['cent', 'cents'] },
    CAD: { major: ['Canadian dollar', 'Canadian dollars'], minor: ['cent', 'cents'] },
    AUD: { major: ['Australian dollar', 'Australian dollars'], minor: ['cent', 'cents'] },
    NZD: { major: ['New Zealand dollar', 'New Zealand dollars'], minor: ['cent', 'cents'] },
    EUR: { major: ['euro', 'euros'], minor: ['cent', 'cents'] },
    GBP: { major: ['pound', 'pounds'], minor: ['penny', 'pence'] },
    INR: { major: ['rupee', 'rupees'], minor: ['paisa', 'paise'] },
    NPR: { major: ['rupee', 'rupees'], minor: ['paisa', 'paisa'] },
    JPY: { major: ['yen', 'yen'] },
    KRW: { major: ['won', 'won'] },
    CHF: { major: ['Swiss franc', 'Swiss francs'], minor: ['centime', 'centimes'] },
};

/**
 * Builds the name to speak. Returns `undefined` when there is nothing safe to say, so the caller can
 * use the guest fallback. Only letters, marks, spaces, apostrophes, dots and hyphens survive, which
 * keeps customer-entered text from turning into an arbitrary announcement.
 */
export function formatCustomerName(firstName?: string | null, lastName?: string | null): string | undefined {
    const clean = (value?: string | null) =>
        (value ?? '')
            .normalize('NFC')
            .replace(/[^\p{L}\p{M}\s'.-]/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    const name = [clean(firstName), clean(lastName)].filter(Boolean).join(' ');
    if (!/\p{L}/u.test(name)) {
        return undefined;
    }
    return name.length > MAX_NAME_LENGTH ? name.slice(0, MAX_NAME_LENGTH).trim() : name;
}

/** Number of minor-unit digits ISO 4217 assigns to a currency (2 for USD, 0 for JPY, 3 for KWD). */
export function currencyFractionDigits(currencyCode: string): number {
    // Intl happily formats any 3-letter code; only trust codes the runtime actually knows.
    if (!KNOWN_CURRENCIES.has(currencyCode)) {
        throw new AnnouncementFormatError(`Unsupported currency code "${currencyCode}"`);
    }
    try {
        return new Intl.NumberFormat('en', { style: 'currency', currency: currencyCode }).resolvedOptions()
            .maximumFractionDigits as number;
    } catch {
        throw new AnnouncementFormatError(`Unsupported currency code "${currencyCode}"`);
    }
}

/**
 * Turns an amount in minor units into a phrase a TTS engine reads well:
 * `12500, USD` → `"125 dollars"`, `4990, EUR` → `"49 euros and 90 cents"`, `500, JPY` → `"500 yen"`.
 * Numbers stay as digits; Kokoro's phonemizer reads them naturally.
 */
export function formatAmountInWords(
    amountInMinorUnits: number,
    currencyCode: string,
    extraWords: Record<string, CurrencyWords> = {},
): string {
    if (!Number.isSafeInteger(amountInMinorUnits) || amountInMinorUnits < 0) {
        throw new AnnouncementFormatError(`Invalid amount ${String(amountInMinorUnits)}`);
    }
    const code = (currencyCode ?? '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) {
        throw new AnnouncementFormatError(`Invalid currency code "${currencyCode}"`);
    }
    const digits = currencyFractionDigits(code);
    const factor = 10 ** digits;
    const major = Math.floor(amountInMinorUnits / factor);
    const minor = amountInMinorUnits % factor;
    const words = extraWords[code] ?? DEFAULT_CURRENCY_WORDS[code];
    const plural = (n: number, [one, many]: [string, string]) => `${n} ${n === 1 ? one : many}`;

    if (words) {
        const majorPart = plural(major, words.major);
        if (minor === 0) return majorPart;
        if (words.minor) {
            return major === 0 ? plural(minor, words.minor) : `${majorPart} and ${plural(minor, words.minor)}`;
        }
        // No spoken minor unit: fall through to the Intl phrasing, which keeps the decimals.
    }
    // e.g. "125 Swiss francs", "1.250 Kuwaiti dinars"
    return new Intl.NumberFormat('en', {
        style: 'currency',
        currency: code,
        currencyDisplay: 'name',
        useGrouping: false,
        minimumFractionDigits: minor === 0 ? 0 : digits,
        maximumFractionDigits: digits,
    }).format(amountInMinorUnits / factor);
}

/** Throws if the template uses anything but the documented tokens or is empty. */
export function validateTemplate(template: string): void {
    if (typeof template !== 'string' || !template.trim()) {
        throw new AnnouncementFormatError('announcementTemplate must be a non-empty string');
    }
    const unknown = [...template.matchAll(TOKEN_PATTERN)]
        .map(m => m[1])
        .filter(token => !(TEMPLATE_TOKENS as readonly string[]).includes(token));
    if (unknown.length) {
        throw new AnnouncementFormatError(
            `announcementTemplate has unknown token(s) ${unknown.map(t => `{{${t}}}`).join(', ')}. ` +
                `Allowed: ${TEMPLATE_TOKENS.map(t => `{{${t}}}`).join(', ')}`,
        );
    }
    if (/\{\{|\}\}/.test(template.replace(TOKEN_PATTERN, ''))) {
        throw new AnnouncementFormatError('announcementTemplate has unbalanced {{ }} braces');
    }
}

/** Plain string substitution. Templates are never evaluated as code. */
export function renderTemplate(template: string, values: Record<TemplateToken, string>): string {
    return template
        .replace(TOKEN_PATTERN, (_, token: TemplateToken) => values[token] ?? '')
        .replace(/\s+/g, ' ')
        .trim();
}

export interface AnnouncementTextInput {
    template: string;
    firstName?: string | null;
    lastName?: string | null;
    speakCustomerName: boolean;
    guestName?: string;
    totalWithTax: number;
    currencyCode: string;
    orderCode: string;
    currencyWords?: Record<string, CurrencyWords>;
    maxTextLength: number;
}

export function buildAnnouncementText(input: AnnouncementTextInput): string {
    const guestName = input.guestName?.trim() || DEFAULT_GUEST_NAME;
    const name = input.speakCustomerName ? formatCustomerName(input.firstName, input.lastName) : undefined;
    const text = renderTemplate(input.template, {
        customerName: name ?? guestName,
        amountInWords: formatAmountInWords(input.totalWithTax, input.currencyCode, input.currencyWords),
        orderCode: input.orderCode,
    });
    if (!text) {
        throw new AnnouncementFormatError('Announcement text is empty');
    }
    if (text.length > input.maxTextLength) {
        throw new AnnouncementFormatError(`Announcement text exceeds maxTextLength (${input.maxTextLength})`);
    }
    return text;
}
