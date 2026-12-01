/**
 * Idempotent hosted (Neon) DDL that build-time migrate.mjs may have skipped
 * when DATABASE_URL was only a Worker *runtime* secret, not a build secret.
 *
 * Also ensures default users `admin` / `tienda` exist (insert if missing;
 * reactivate + restore default password if inactive). Never overwrites the
 * password of an already-active user (admin Cuenta / intentional changes).
 *
 * Mirrors migrations/002_supplier_fiscal_fields.sql (+ 003 role if missing).
 * Safe to call on every request; runs once per isolate.
 */
import bcrypt from "bcryptjs";
import {
  getDatabaseUrl,
  isCloudflareWorkerRuntime,
  isPostgres,
} from "./dialect";

export type DefaultUserEnsureStatus =
  | "created"
  | "reactivated"
  | "exists"
  | "skipped";

export type EnsureHostedSchemaResult = {
  supplierFiscal: boolean;
  userRole: boolean;
  defaultUsers: {
    admin: DefaultUserEnsureStatus;
    tienda: DefaultUserEnsureStatus;
  };
};

let ensurePromise: Promise<EnsureHostedSchemaResult> | null = null;

const ENSURE_STATEMENTS = [
  // 002 — supplier fiscal
  "ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS tax_id TEXT",
  "ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS legal_name TEXT",
  "ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS fiscal_address TEXT",
  "ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS country TEXT DEFAULT 'España'",
  // 003 — user role (+ backfill: DEFAULT 'staff' alone would hide Administración)
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'staff'",
  "UPDATE users SET role = 'admin' WHERE username = 'admin' AND (role IS NULL OR role <> 'admin')",
  // Track so build migrate stays aligned
  `CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`,
  `INSERT INTO schema_migrations (name) VALUES ('002_supplier_fiscal_fields.sql')
    ON CONFLICT DO NOTHING`,
  `INSERT INTO schema_migrations (name) VALUES ('003_user_role.sql')
    ON CONFLICT DO NOTHING`,
] as const;

type PgPool = {
  query: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
  end: () => Promise<void>;
};

async function ensureDefaultUser(
  pool: PgPool,
  u: {
    username: "admin" | "tienda";
    displayName: string;
    password: string;
    role: "admin" | "staff";
  },
): Promise<DefaultUserEnsureStatus> {
  const existing = await pool.query(
    "select id, is_active from users where username = $1",
    [u.username],
  );

  if (existing.rows.length === 0) {
    const passwordHash = await bcrypt.hash(u.password, 10);
    await pool.query(
      `insert into users (username, display_name, password_hash, role, is_active)
       values ($1, $2, $3, $4, true)`,
      [u.username, u.displayName, passwordHash, u.role],
    );
    return "created";
  }

  const row = existing.rows[0];
  const active = row.is_active === true || row.is_active === "t";

  if (!active) {
    // Inactive canonical account: restore login with the hosted default
    // (or BABYALESTOCK_*_PASSWORD if set on the Worker). Does not touch
    // other custom staff usernames.
    const passwordHash = await bcrypt.hash(u.password, 10);
    await pool.query(
      `update users
         set is_active = true,
             password_hash = $2,
             role = $3,
             display_name = case
               when display_name is null or btrim(display_name) = '' then $4
               else display_name
             end
       where username = $1`,
      [u.username, passwordHash, u.role, u.displayName],
    );
    return "reactivated";
  }

  // Active user: never overwrite password. Keep role coherent for admin.
  if (u.username === "admin") {
    await pool.query(
      `update users set role = 'admin'
       where username = 'admin' and (role is null or role <> 'admin')`,
    );
  } else {
    await pool.query(
      `update users set role = $2
       where username = $1 and (role is null or role = '')`,
      [u.username, u.role],
    );
  }
  return "exists";
}

async function ensureDefaultUsers(pool: PgPool): Promise<{
  admin: DefaultUserEnsureStatus;
  tienda: DefaultUserEnsureStatus;
}> {
  const adminPassword =
    process.env.BABYALESTOCK_ADMIN_PASSWORD?.trim() || "admin123";
  const shopPassword =
    process.env.BABYALESTOCK_SHOP_PASSWORD?.trim() || "tienda123";

  const admin = await ensureDefaultUser(pool, {
    username: "admin",
    displayName: "Administración",
    password: adminPassword,
    role: "admin",
  });
  const tienda = await ensureDefaultUser(pool, {
    username: "tienda",
    displayName: "Personal de tienda",
    password: shopPassword,
    role: "staff",
  });
  return { admin, tienda };
}

async function runEnsure(): Promise<EnsureHostedSchemaResult> {
  if (!isPostgres()) {
    return {
      supplierFiscal: false,
      userRole: false,
      defaultUsers: { admin: "skipped", tienda: "skipped" },
    };
  }

  const connectionString = getDatabaseUrl();
  if (!connectionString) {
    // Workers without URL: nothing we can do here (health already reports).
    if (isCloudflareWorkerRuntime()) {
      throw new Error(
        "Falta DATABASE_URL (Neon) para aplicar columnas fiscales de proveedores.",
      );
    }
    return {
      supplierFiscal: false,
      userRole: false,
      defaultUsers: { admin: "skipped", tienda: "skipped" },
    };
  }

  // DDL + seed: HTTP fetch is fine here (no interactive transactions).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Pool, neonConfig } =
    require("@neondatabase/serverless") as typeof import("@neondatabase/serverless");
  if (typeof WebSocket !== "undefined") {
    neonConfig.webSocketConstructor = WebSocket;
  }
  neonConfig.poolQueryViaFetch = true;

  const pool = new Pool({ connectionString, maxUses: 1 }) as unknown as PgPool;
  try {
    for (const statement of ENSURE_STATEMENTS) {
      await pool.query(statement);
    }
    const defaultUsers = await ensureDefaultUsers(pool);
    return { supplierFiscal: true, userRole: true, defaultUsers };
  } finally {
    await pool.end().catch(() => {});
  }
}

/** Await before any query that needs supplier fiscal columns or user.role. */
export function ensureHostedSchema(): Promise<EnsureHostedSchemaResult> {
  if (!isPostgres()) {
    return Promise.resolve({
      supplierFiscal: false,
      userRole: false,
      defaultUsers: { admin: "skipped", tienda: "skipped" },
    });
  }
  if (!ensurePromise) {
    ensurePromise = runEnsure().catch((err) => {
      // Allow retry on next request if Neon was briefly unreachable.
      ensurePromise = null;
      throw err;
    });
  }
  return ensurePromise;
}
