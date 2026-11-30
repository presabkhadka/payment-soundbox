export const PAYMENT_ANNOUNCER_PLUGIN_OPTIONS = Symbol('PAYMENT_ANNOUNCER_PLUGIN_OPTIONS');
export const loggerCtx = 'PaymentAnnouncerPlugin';

/** REST route prefix for the stream, audio and ack endpoints. */
export const ROUTE_PREFIX = 'payment-announcer';

export const DEFAULT_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
export const DEFAULT_VOICE = 'af_heart';
export const DEFAULT_TEMPLATE = '{{customerName}} paid {{amountInWords}}.';
export const DEFAULT_GUEST_NAME = 'A customer';

/** The only placeholders a template may use. */
export const TEMPLATE_TOKENS = ['customerName', 'amountInWords', 'orderCode'] as const;
