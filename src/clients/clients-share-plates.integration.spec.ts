import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';

/**
 * Corre las migraciones reales de clientes contra una base PostgreSQL local y
 * aislada. Se saltea sin `CLIENTS_SHARE_DATABASE_URL`, como las demás
 * integraciones (la suite del CI mockea Prisma).
 *
 *   createdb -h 127.0.0.1 -p 54322 -U postgres parkit_clients_share_test
 *   CLIENTS_SHARE_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/parkit_clients_share_test \
 *     bun test src/clients/clients-share-plates.integration.spec.ts
 */
const databaseUrl = process.env.CLIENTS_SHARE_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    url.pathname !== '/parkit_clients_share_test'
  )
    throw new Error(
      'Use only an isolated local parkit_clients_share_test database',
    );
}

const HUSBAND = '20427205208';
const WIFE = '27123456780';

describe.skipIf(!databaseUrl)(
  'clientes que comparten patente (PostgreSQL)',
  () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const tenant = '10000000-0000-4000-8000-000000000001';

    /** Emite una factura con CUIT para un ingreso de `plate`. */
    async function invoice(plate: string, cuit: string, name: string) {
      const entryId = crypto.randomUUID();
      const invoiceId = crypto.randomUUID();
      await pool.query(
        'INSERT INTO entries(id, tenant_id, plate) VALUES ($1, $2, $3)',
        [entryId, tenant, plate],
      );
      await pool.query(
        `INSERT INTO invoices(id, tenant_id, entry_id, status, receptor_doc_tipo, receptor_doc_nro, receptor_nombre)
       VALUES ($1, $2, $3, 'pending', 80, $4, $5)`,
        [invoiceId, tenant, entryId, cuit, name],
      );
      await pool.query(
        `UPDATE invoices SET status = 'issued', issued_at = now() WHERE id = $1`,
        [invoiceId],
      );
    }

    async function links(plate: string) {
      const { rows } = await pool.query<{
        cuit: string;
        client_deleted: boolean;
        last_invoiced_at: Date | null;
      }>(
        `SELECT c.cuit, c.deleted_at IS NOT NULL AS client_deleted, l.last_invoiced_at
       FROM client_plates l JOIN clients c ON c.id = l.client_id
       WHERE l.tenant_id = $1 AND l.plate = $2 AND l.deleted_at IS NULL
       ORDER BY c.cuit`,
        [tenant, plate],
      );
      return rows;
    }

    async function client(cuit: string) {
      const { rows } = await pool.query<{
        version: number;
        sync_seq: number;
        deleted_at: Date | null;
      }>('SELECT version, sync_seq, deleted_at FROM clients WHERE cuit = $1', [
        cuit,
      ]);
      return rows[0];
    }

    beforeAll(async () => {
      await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      END $$;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT NULL::uuid';
      CREATE TABLE tenants(id uuid PRIMARY KEY);
      CREATE TABLE user_memberships(user_id uuid, tenant_id uuid, role text);
      CREATE TABLE entries(id uuid PRIMARY KEY, tenant_id uuid, plate text);
      CREATE TABLE invoices(id uuid PRIMARY KEY, tenant_id uuid, entry_id uuid,
        status text, receptor_doc_tipo int, receptor_doc_nro text,
        receptor_nombre text, issued_at timestamptz, updated_at timestamptz DEFAULT now());
      CREATE FUNCTION public.lpr_ignored_plates_can_access(target uuid, manage boolean) RETURNS boolean
        LANGUAGE sql STABLE AS 'SELECT true';
    `);
      await pool.query('INSERT INTO tenants VALUES ($1)', [tenant]);
      await pool.query(
        readFileSync(
          'supabase/migrations/20261008130000_clients_by_plate.sql',
          'utf8',
        ),
      );
      // Historia con el trigger viejo: el marido ya facturó la patente.
      await invoice('AB-123-CD', HUSBAND, 'Juan Pérez');
      await pool.query(
        readFileSync(
          'supabase/migrations/20261217120000_clients_share_plates.sql',
          'utf8',
        ),
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it('el backfill guarda la última factura de la patente', async () => {
      const [husband] = await links('AB123CD');
      expect(husband.cuit).toBe(HUSBAND);
      expect(husband.last_invoiced_at).not.toBeNull();
    });

    it('facturar al otro CUIT lo agrega a la patente sin sacársela ni borrar al primero', async () => {
      await invoice('AB123CD', WIFE, 'Ana Gómez');
      const rows = await links('AB123CD');
      expect(rows.map((row) => row.cuit)).toEqual([HUSBAND, WIFE]);
      expect(rows.every((row) => !row.client_deleted)).toBe(true);
      expect((await client(HUSBAND)).deleted_at).toBeNull();
      const [husband, wife] = rows;
      expect(wife.last_invoiced_at!.getTime()).toBeGreaterThan(
        husband.last_invoiced_at!.getTime(),
      );
    });

    it('volver a facturar actualiza la fecha sin subir la versión del cliente', async () => {
      const before = await client(HUSBAND);
      await invoice('AB123CD', HUSBAND, 'Juan Pérez');
      const after = await client(HUSBAND);
      expect(after.version).toBe(before.version);
      expect(after.sync_seq).toBeGreaterThan(before.sync_seq);
      const rows = await links('AB123CD');
      expect(rows).toHaveLength(2);
      const [husband, wife] = rows;
      expect(husband.last_invoiced_at!.getTime()).toBeGreaterThan(
        wife.last_invoiced_at!.getTime(),
      );
    });

    it('no permite el mismo cliente dos veces en la misma patente', async () => {
      const { rows } = await pool.query<{ id: string }>(
        'SELECT id FROM clients WHERE cuit = $1',
        [WIFE],
      );
      let failure: unknown = null;
      try {
        await pool.query(
          'INSERT INTO client_plates(tenant_id, client_id, plate) VALUES ($1, $2, $3)',
          [tenant, rows[0].id, 'AB123CD'],
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ code: '23505' });
    });
  },
);
