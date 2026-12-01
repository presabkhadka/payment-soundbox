import { mkdirSync } from 'fs';
import path from 'path';
import { VendureConfig } from '@vendure/core';
import { PostgresInitializer, registerInitializer, SqljsInitializer } from '@vendure/testing';

/**
 * The e2e suite runs on sql.js by default. `E2E_DB=postgres` runs it against a real Postgres server
 * (a throwaway `e2e_*` database is created and dropped by @vendure/testing). Combine with a `TZ`
 * different from the database's (e.g. `TZ=Asia/Kathmandu` against a UTC server) to catch time-zone bugs
 * that sql.js cannot show.
 */
export function testDbConnectionOptions(): Partial<VendureConfig> {
    if (process.env.E2E_DB === 'postgres') {
        registerInitializer('postgres', new PostgresInitializer());
        return {
            dbConnectionOptions: {
                type: 'postgres',
                host: process.env.E2E_PG_HOST ?? 'localhost',
                port: Number(process.env.E2E_PG_PORT ?? 5432),
                username: process.env.E2E_PG_USER ?? 'postgres',
                password: process.env.E2E_PG_PASSWORD ?? 'postgres',
                logging: false,
            },
        };
    }
    const dataDir = path.join(__dirname, '__data__');
    mkdirSync(dataDir, { recursive: true });
    registerInitializer('sqljs', new SqljsInitializer(dataDir));
    return {};
}
