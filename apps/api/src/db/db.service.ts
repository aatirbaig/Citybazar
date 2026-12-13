import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { APP_CONFIG, AppConfig } from '../config';

export type Db = PoolClient;
const RETRYABLE = new Set(['40001', '40P01']); // serialization failure, deadlock

@Injectable()
export class DbService implements OnModuleDestroy {
  readonly pool: Pool;
  constructor(@Inject(APP_CONFIG) cfg: AppConfig) {
    this.pool = new Pool({ connectionString: cfg.databaseUrl, max: 20 });
  }

  /**
   * Runs fn in a transaction scoped to one tenant. app.org_id drives row-level
   * security, so a query can never read or write another organisation's rows.
   */
  async tx<T>(orgId: string | null, fn: (db: Db) => Promise<T>, attempts = 3): Promise<T> {
    for (let i = 1; ; i++) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.org_id', $1, true)", [orgId ?? '']);
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (i < attempts && RETRYABLE.has((e as { code?: string }).code ?? '')) continue;
        throw e;
      } finally {
        client.release();
      }
    }
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}
