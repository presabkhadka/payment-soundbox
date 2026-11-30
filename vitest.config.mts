import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: ['src/**/*.spec.ts', 'e2e/**/*.e2e-spec.ts'],
        testTimeout: 60_000,
        hookTimeout: 120_000,
        fileParallelism: false,
    },
    // SWC is needed for the decorator metadata that Vendure and NestJS rely on.
    plugins: [swc.vite({ jsc: { transform: { useDefineForClassFields: false } } })],
});
