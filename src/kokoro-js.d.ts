// kokoro-js publishes its typings only via package.json "exports", which `moduleResolution: node`
// cannot see. KokoroTtsStrategy casts the module to its own interface (verified against 1.2.1).
declare module 'kokoro-js';
