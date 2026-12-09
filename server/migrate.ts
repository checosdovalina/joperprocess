import { pool } from "./db";
import { log } from "./vite";

const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: "001_add_timezone_to_tenants",
    sql: `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS timezone text DEFAULT 'America/Mexico_City'`,
  },
  {
    id: "002_add_microsip_cxc_database",
    sql: `ALTER TABLE microsip_configs ADD COLUMN IF NOT EXISTS cxc_database text`,
  },
  {
    id: "002b_add_microsip_inherited_from_tenant",
    sql: `ALTER TABLE microsip_configs ADD COLUMN IF NOT EXISTS inherited_from_tenant_id varchar`,
  },
  {
    id: "003b_add_locale_to_tenants",
    sql: `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS locale text DEFAULT 'es'`,
  },
  {
    id: "004_add_shipping_approval_token",
    sql: `ALTER TABLE quotations ADD COLUMN IF NOT EXISTS shipping_approval_token text UNIQUE`,
  },
  {
    id: "005_add_order_release_fields",
    sql: `
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS release_status text NOT NULL DEFAULT 'pending';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS release_notes text;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS released_by_id varchar;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS released_at timestamptz;
    `,
  },
  {
    id: "003_create_account_statement_schedules",
    sql: `CREATE TABLE IF NOT EXISTS account_statement_schedules (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      tenant_id text NOT NULL REFERENCES tenants(id),
      enabled boolean NOT NULL DEFAULT false,
      schedule_days integer[] NOT NULL DEFAULT '{1,15}',
      send_hour integer NOT NULL DEFAULT 9,
      only_overdue boolean NOT NULL DEFAULT false,
      last_run_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
  },
  {
    id: "006_create_system_logs",
    sql: `
      CREATE TABLE IF NOT EXISTS system_logs (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id varchar NOT NULL REFERENCES tenants(id),
        category text NOT NULL,
        level text NOT NULL DEFAULT 'info',
        action text,
        message text NOT NULL,
        details jsonb,
        created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_system_logs_tenant_created ON system_logs (tenant_id, created_at DESC);
    `,
  },
  {
    id: "007_create_documents",
    sql: `
      CREATE TABLE IF NOT EXISTS documents (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id varchar NOT NULL REFERENCES tenants(id),
        title text NOT NULL,
        description text,
        type text NOT NULL DEFAULT 'operativo',
        category text,
        product_id varchar REFERENCES products(id),
        file_url text NOT NULL,
        file_name text NOT NULL,
        file_size integer,
        uploaded_by varchar REFERENCES users(id),
        created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_documents_tenant ON documents (tenant_id);
    `,
  },
  {
    id: "008_add_scheduled_visit_reminders",
    sql: `
      ALTER TABLE scheduled_visits ADD COLUMN IF NOT EXISTS reminder_minutes integer NOT NULL DEFAULT 0;
      ALTER TABLE scheduled_visits ADD COLUMN IF NOT EXISTS reminder_sent_at timestamptz;
      CREATE INDEX IF NOT EXISTS scheduled_visits_reminder_idx
        ON scheduled_visits (status, reminder_minutes, reminder_sent_at, scheduled_date);
    `,
  },
  {
    id: "009_add_user_email_notification_preference",
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS receive_email_notifications boolean NOT NULL DEFAULT true`,
  },
  {
    id: "010_add_visit_seller_and_statement_recipients",
    sql: `
      ALTER TABLE scheduled_visits ADD COLUMN IF NOT EXISTS sales_person_id varchar REFERENCES users(id);
      UPDATE scheduled_visits SET sales_person_id = user_id WHERE sales_person_id IS NULL;
      CREATE INDEX IF NOT EXISTS scheduled_visits_sales_person_date_idx
        ON scheduled_visits (sales_person_id, scheduled_date);
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS statement_emails text[] NOT NULL DEFAULT ARRAY[]::text[];
    `,
  },
  {
    id: "011_add_checkin_seller",
    sql: `
      ALTER TABLE checkins ADD COLUMN IF NOT EXISTS sales_person_id varchar REFERENCES users(id);
      UPDATE checkins SET sales_person_id = user_id WHERE sales_person_id IS NULL;
      CREATE INDEX IF NOT EXISTS checkins_sales_person_date_idx ON checkins (sales_person_id, checkin_at);
    `,
  },
  {
    id: "012_add_statement_recipient_configured_flag",
    sql: `ALTER TABLE customers ADD COLUMN IF NOT EXISTS statement_emails_configured boolean NOT NULL DEFAULT false`,
  },
  {
    id: "013_add_customer_prospect_flag",
    sql: `ALTER TABLE customers ADD COLUMN IF NOT EXISTS is_prospect boolean NOT NULL DEFAULT false`,
  },
  {
    id: "014_add_checkin_prospect_snapshot",
    sql: `ALTER TABLE checkins ADD COLUMN IF NOT EXISTS was_prospect boolean NOT NULL DEFAULT false`,
  },
  {
    id: "015_add_checkin_location_metadata",
    sql: `
      ALTER TABLE checkins ADD COLUMN IF NOT EXISTS location_accuracy_meters numeric(10,2);
      ALTER TABLE checkins ADD COLUMN IF NOT EXISTS location_captured_at timestamp;
      UPDATE checkins
      SET location_captured_at = checkin_at
      WHERE latitude IS NOT NULL
        AND longitude IS NOT NULL
        AND location_captured_at IS NULL;
    `,
  },
  {
    id: "016_add_checkin_follow_up_history",
    sql: `
      ALTER TABLE checkins ADD COLUMN IF NOT EXISTS follow_up_status text NOT NULL DEFAULT 'open';
      ALTER TABLE checkins ADD COLUMN IF NOT EXISTS follow_up_outcome text;
      ALTER TABLE checkins ADD COLUMN IF NOT EXISTS follow_up_closed_at timestamp;
      ALTER TABLE checkins ADD COLUMN IF NOT EXISTS follow_up_closed_by_id varchar REFERENCES users(id);
      ALTER TABLE checkins ADD COLUMN IF NOT EXISTS follow_up_reason text;
      UPDATE checkins
        SET follow_up_status = 'closed'
        WHERE checkout_at IS NOT NULL AND follow_up_status = 'open';

      CREATE TABLE IF NOT EXISTS checkin_updates (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id varchar NOT NULL REFERENCES tenants(id),
        checkin_id varchar NOT NULL REFERENCES checkins(id) ON DELETE CASCADE,
        user_id varchar NOT NULL REFERENCES users(id),
        meeting_type text NOT NULL DEFAULT 'visita',
        agreements text,
        internal_notes text,
        photos text[] NOT NULL DEFAULT ARRAY[]::text[],
        minute_pdf_path text,
        created_at timestamp NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS checkin_updates_checkin_created_idx
        ON checkin_updates (checkin_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS checkin_updates_tenant_created_idx
        ON checkin_updates (tenant_id, created_at DESC);
    `,
  },
  {
    id: "017_add_quotation_bank_details",
    sql: `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS quotation_bank_details jsonb`,
  },
  {
    id: "018_create_claude_mcp_oauth",
    sql: `
      CREATE TABLE IF NOT EXISTS claude_mcp_clients (
        client_id varchar PRIMARY KEY,
        client_info jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS claude_mcp_authorizations (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        client_id varchar NOT NULL REFERENCES claude_mcp_clients(client_id) ON DELETE CASCADE,
        redirect_uri text NOT NULL,
        state text,
        code_challenge text NOT NULL,
        requested_scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
        granted_scopes text[],
        resource_url text NOT NULL,
        tenant_id varchar NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        empresa_id varchar REFERENCES empresas(id) ON DELETE SET NULL,
        user_id varchar REFERENCES users(id) ON DELETE CASCADE,
        authorization_code_hash varchar UNIQUE,
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS claude_mcp_auth_expiry_idx
        ON claude_mcp_authorizations (expires_at);
      CREATE INDEX IF NOT EXISTS claude_mcp_auth_user_idx
        ON claude_mcp_authorizations (user_id, tenant_id);

      CREATE TABLE IF NOT EXISTS claude_mcp_tokens (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        client_id varchar NOT NULL REFERENCES claude_mcp_clients(client_id) ON DELETE CASCADE,
        user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        tenant_id varchar NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        empresa_id varchar REFERENCES empresas(id) ON DELETE SET NULL,
        scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
        resource_url text NOT NULL,
        access_token_hash varchar NOT NULL UNIQUE,
        refresh_token_hash varchar NOT NULL UNIQUE,
        access_expires_at timestamptz NOT NULL,
        refresh_expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS claude_mcp_tokens_user_idx
        ON claude_mcp_tokens (user_id, tenant_id);
      CREATE INDEX IF NOT EXISTS claude_mcp_tokens_expiry_idx
        ON claude_mcp_tokens (refresh_expires_at);
    `,
  },
  {
    id: "019_add_checkin_mcp_request_key",
    sql: `
      ALTER TABLE checkin_updates ADD COLUMN IF NOT EXISTS source_request_id varchar;
      CREATE UNIQUE INDEX IF NOT EXISTS checkin_updates_mcp_request_unique
        ON checkin_updates (tenant_id, user_id, source_request_id)
        WHERE source_request_id IS NOT NULL;
    `,
  },
  {
    id: "020_add_statement_copy_recipients",
    sql: `ALTER TABLE account_statement_schedules ADD COLUMN IF NOT EXISTS copy_user_ids text[]`,
  },  {
    id: "021_add_microsip_seller_zones",
    sql: `
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS microsip_vendedor_id integer;
      CREATE TABLE IF NOT EXISTS microsip_seller_zones (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id varchar NOT NULL REFERENCES tenants(id),
        vendedor_id integer NOT NULL,
        name text NOT NULL,
        user_id varchar REFERENCES users(id) ON DELETE SET NULL,
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS microsip_seller_zones_tenant_vendedor_unique
        ON microsip_seller_zones (tenant_id, vendedor_id);
    `,
  },
  {
    id: "022_add_customer_statement_seller",
    sql: `ALTER TABLE customers ADD COLUMN IF NOT EXISTS statement_seller_user_id varchar REFERENCES users(id) ON DELETE SET NULL`,
  },
  {
    id: "023_create_stale_order_digest_runs",
    sql: `CREATE TABLE IF NOT EXISTS stale_order_digest_runs (
      tenant_id varchar NOT NULL REFERENCES tenants(id),
      run_date text NOT NULL,
      stale_count integer,
      recipient_count integer,
      error text,
      created_at timestamp NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, run_date)
    )`,
  },
];

export async function runMigrations(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS _schema_migrations (
        id text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    for (const migration of MIGRATIONS) {
      const { rows } = await client.query(
        `SELECT id FROM _schema_migrations WHERE id = $1`,
        [migration.id]
      );

      if (rows.length === 0) {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO _schema_migrations (id) VALUES ($1)`,
          [migration.id]
        );
        log(`Migration applied: ${migration.id}`);
      }
    }
  } catch (error) {
    console.error("Migration error:", error);
    throw error;
  } finally {
    client.release();
  }
}
