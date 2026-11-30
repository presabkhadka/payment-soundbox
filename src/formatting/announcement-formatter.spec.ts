import { describe, expect, it } from 'vitest';

import {
    AnnouncementFormatError,
    buildAnnouncementText,
    formatAmountInWords,
    formatCustomerName,
    renderTemplate,
    validateTemplate,
} from './announcement-formatter';

describe('formatCustomerName', () => {
    it('joins first and last name', () => {
        expect(formatCustomerName('Alex', 'Morgan')).toBe('Alex Morgan');
    });
    it('handles first or last name only', () => {
        expect(formatCustomerName('Sam', null)).toBe('Sam');
        expect(formatCustomerName(undefined, 'Morgan')).toBe('Morgan');
    });
    it('trims and collapses whitespace', () => {
        expect(formatCustomerName('  Alex  ', '  van   der  Berg ')).toBe('Alex van der Berg');
    });
    it('returns undefined for missing / empty / non-letter names', () => {
        expect(formatCustomerName(null, null)).toBeUndefined();
        expect(formatCustomerName('   ', '')).toBeUndefined();
        expect(formatCustomerName('123', '!!')).toBeUndefined();
    });
    it('keeps accented and non-latin letters, apostrophes and hyphens', () => {
        expect(formatCustomerName('Zoë', "O'Brien-Smith")).toBe("Zoë O'Brien-Smith");
        expect(formatCustomerName('राम', 'शर्मा')).toBe('राम शर्मा');
    });
    it('strips digits, symbols and template-like text so names cannot inject content', () => {
        expect(formatCustomerName('Alex{{orderCode}}', 'Morgan<script>')).toBe('Alex orderCode Morgan script');
        expect(formatCustomerName('call 555-1234', '')).toBe('call -');
    });
    it('caps very long names', () => {
        expect(formatCustomerName('A'.repeat(100), 'B')!.length).toBe(40);
    });
});

describe('formatAmountInWords', () => {
    it('speaks whole USD amounts', () => {
        expect(formatAmountInWords(12500, 'USD')).toBe('125 dollars');
        expect(formatAmountInWords(100, 'USD')).toBe('1 dollar');
    });
    it('includes minor units', () => {
        expect(formatAmountInWords(4990, 'EUR')).toBe('49 euros and 90 cents');
        expect(formatAmountInWords(101, 'USD')).toBe('1 dollar and 1 cent');
        expect(formatAmountInWords(50, 'GBP')).toBe('50 pence');
    });
    it('handles zero-decimal currencies', () => {
        expect(formatAmountInWords(500, 'JPY')).toBe('500 yen');
    });
    it('handles three-decimal currencies via Intl fallback', () => {
        expect(formatAmountInWords(1250, 'KWD')).toBe('1.250 Kuwaiti dinars');
        expect(formatAmountInWords(3000, 'KWD')).toBe('3 Kuwaiti dinars');
    });
    it('falls back to Intl names for unlisted currencies without grouping separators', () => {
        expect(formatAmountInWords(123456700, 'SEK')).toBe('1234567 Swedish kronor');
    });
    it('uses host overrides', () => {
        expect(formatAmountInWords(150000, 'NPR', { NPR: { major: ['Nepali rupee', 'Nepali rupees'] } })).toBe(
            '1500 Nepali rupees',
        );
    });
    it('never treats minor units as major units', () => {
        expect(formatAmountInWords(12500, 'USD')).not.toContain('12500');
    });
    it('rejects invalid input', () => {
        expect(() => formatAmountInWords(-1, 'USD')).toThrow(AnnouncementFormatError);
        expect(() => formatAmountInWords(1.5, 'USD')).toThrow(AnnouncementFormatError);
        expect(() => formatAmountInWords(100, 'XX')).toThrow(AnnouncementFormatError);
        expect(() => formatAmountInWords(100, 'ZZZ')).toThrow(AnnouncementFormatError);
    });
});

describe('templates', () => {
    it('accepts the documented tokens', () => {
        expect(() => validateTemplate('{{customerName}} paid {{amountInWords}} for {{ orderCode }}.')).not.toThrow();
    });
    it('rejects unknown tokens, empty templates and stray braces', () => {
        expect(() => validateTemplate('{{customerEmail}} paid')).toThrow(/customerEmail/);
        expect(() => validateTemplate('  ')).toThrow();
        expect(() => validateTemplate('{{customerName} paid')).toThrow(/braces/);
    });
    it('substitutes values literally', () => {
        expect(
            renderTemplate('{{customerName}} paid {{amountInWords}} ({{orderCode}})', {
                customerName: '${process.exit()}',
                amountInWords: '1 dollar',
                orderCode: 'ABC',
            }),
        ).toBe('${process.exit()} paid 1 dollar (ABC)');
    });
});

describe('buildAnnouncementText', () => {
    const base = {
        template: '{{customerName}} paid {{amountInWords}}.',
        speakCustomerName: true,
        totalWithTax: 12500,
        currencyCode: 'USD',
        orderCode: 'ORD1',
        maxTextLength: 180,
    };
    it('builds the example announcement', () => {
        expect(buildAnnouncementText({ ...base, firstName: 'Alex', lastName: 'Morgan' })).toBe(
            'Alex Morgan paid 125 dollars.',
        );
    });
    it('uses the guest fallback for missing names and in privacy mode', () => {
        expect(buildAnnouncementText({ ...base, totalWithTax: 2000 })).toBe('A customer paid 20 dollars.');
        expect(buildAnnouncementText({ ...base, firstName: 'Alex', speakCustomerName: false, guestName: 'Someone' })).toBe(
            'Someone paid 125 dollars.',
        );
    });
    it('supports the optional order code', () => {
        expect(buildAnnouncementText({ ...base, template: 'Order {{orderCode}} paid {{amountInWords}}.' })).toBe(
            'Order ORD1 paid 125 dollars.',
        );
    });
    it('rejects text longer than maxTextLength', () => {
        expect(() => buildAnnouncementText({ ...base, maxTextLength: 10 })).toThrow(AnnouncementFormatError);
    });
});
