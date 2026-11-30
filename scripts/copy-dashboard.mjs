// Ships the Dashboard extension as TypeScript source. The consumer's vendureDashboardPlugin finds
// `dashboard: './dashboard/index.tsx'` on the compiled plugin and compiles it with Vite.
//
// The page imports the browser client from `../client`. In dist/ that path holds the CommonJS build,
// so the client's TypeScript source is copied next to the page and the import is rewritten to it.
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist/dashboard');
cpSync(join(root, 'src/dashboard'), out, { recursive: true });
cpSync(join(root, 'src/client'), join(out, 'client'), {
    recursive: true,
    filter: src => !src.endsWith('.spec.ts'),
});
for (const file of readdirSync(out).filter(f => f.endsWith('.tsx'))) {
    const path = join(out, file);
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll("from '../client'", "from './client'"));
}
console.log('Copied dashboard extension (+ client source) to dist/dashboard');
