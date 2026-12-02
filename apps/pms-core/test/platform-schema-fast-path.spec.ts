import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { PLATFORM_D1_MIGRATION_HEAD } from '@hospai/do-runtime';
import { ensurePlatformSchema, resetPlatformSchemaGate } from '../src/registry.js';

function countingDb(real: D1Database): { db: D1Database; counts: { prepare: number; batch: number } } {
  const counts = { prepare: 0, batch: 0 };
  const db = {
    prepare(sql: string) {
      counts.prepare += 1;
      return real.prepare(sql);
    },
    batch(stmts: D1PreparedStatement[]) {
      counts.batch += 1;
      return real.batch(stmts);
    },
  } as unknown as D1Database;
  return { db, counts };
}

async function createMigrationsTable(): Promise<void> {
  await env.PLATFORM_DB.prepare(
    'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)',
  ).run();
}

async function tableNames(): Promise<string[]> {
  const { results } = await env.PLATFORM_DB.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table'`,
  ).all<{ name: string }>();
  return (results ?? []).map((r) => r.name);
}

describe('ensurePlatformSchema fast path (scaling audit P0)', () => {
  afterEach(async () => {
    await env.PLATFORM_DB.prepare('DROP TABLE IF EXISTS d1_migrations').run();
    resetPlatformSchemaGate();
  });

  it('runs exactly one statement when the head migration is recorded', async () => {
    await createMigrationsTable();
    await env.PLATFORM_DB.prepare('INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)')
      .bind(PLATFORM_D1_MIGRATION_HEAD, '2026-01-01 00:00:00')
      .run();
    resetPlatformSchemaGate();
    const { db, counts } = countingDb(env.PLATFORM_DB);
    await ensurePlatformSchema(db);
    expect(counts.prepare).toBe(1);
    expect(counts.batch).toBe(0);
  });

  it('runs the full routine when the head row is missing', async () => {
    await createMigrationsTable();
    await env.PLATFORM_DB.prepare('INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)')
      .bind('0001_tenant_registry.sql', '2026-01-01 00:00:00')
      .run();
    resetPlatformSchemaGate();
    const { db, counts } = countingDb(env.PLATFORM_DB);
    await ensurePlatformSchema(db);
    expect(counts.prepare).toBeGreaterThan(100);
    const names = await tableNames();
    expect(names).toContain('org');
    expect(names).toContain('property');
  });

  it('runs the full routine when d1_migrations does not exist', async () => {
    resetPlatformSchemaGate();
    const { db, counts } = countingDb(env.PLATFORM_DB);
    await ensurePlatformSchema(db);
    expect(counts.prepare).toBeGreaterThan(100);
    const names = await tableNames();
    expect(names).toContain('org');
    expect(names).toContain('property');
  });
});
