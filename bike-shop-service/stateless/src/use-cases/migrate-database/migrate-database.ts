import { migrate } from '@aws/aurora-dsql-drizzle';
import { type BikeShopDb, createDsqlDb } from '@db';
import { logger } from '@shared';
import { sql } from 'drizzle-orm';

// the role our functions connect as. it owns nothing and can only read and write the
// three tables, so a mistake in application code can't change the schema
export const appRoleName = 'orders_app';

export interface MigrateDatabaseOptions {
  // the folder the committed drizzle migrations are bundled into
  migrationsFolder: string;
  // the iam roles of the functions which connect as the database role below
  appIamRoleArns: string[];
}

/**
 * What `orders_app` is allowed to do, table by table.
 *
 * `orders` and `order_items` gained UPDATE when the update endpoint arrived. The two audit
 * tables need INSERT, because a trigger function runs with the privileges of the user whose
 * statement fired it, not the privileges of whoever created the trigger: without it, every
 * order insert fails on the audit write. SELECT is for the history endpoint.
 *
 * Which means `orders_app` can, in principle, write an audit row by hand. A
 * `SECURITY DEFINER` trigger function owned by `admin` would close that off and let us drop
 * the INSERT grant, but the Aurora DSQL docs only mention `SECURITY DEFINER` in passing, so
 * that is a change to make once it is confirmed rather than one to assume.
 */
const appTablePrivileges = {
  orders: ['SELECT', 'INSERT', 'UPDATE'],
  order_items: ['SELECT', 'INSERT', 'UPDATE'],
  outbox: ['SELECT', 'INSERT'],
  orders_audit: ['SELECT', 'INSERT'],
  order_items_audit: ['SELECT', 'INSERT'],
} as const;

const appTables = Object.keys(
  appTablePrivileges,
) as (keyof typeof appTablePrivileges)[];

/**
 * Brings the database up to date, as `admin`.
 *
 * It runs at deploy time, from a custom resource, and does three things:
 *
 * 1. creates the `orders_app` database role and maps it to the create order function's
 *    iam role, so that function can connect with dsql:DbConnect and nothing more.
 * 2. applies the committed migrations with the aws adapter's migrate(), which sends one
 *    ddl statement per transaction (aurora dsql allows only one) and records each one,
 *    so a run which dies partway resumes where it left off.
 * 3. grants `orders_app` the least it needs on each table (see appTablePrivileges). it
 *    can't drop them, and it can't read anything else.
 *
 * It also wakes the cluster: an idle cluster has to be connected to before a cdc stream
 * can be created, so the stream depends on this resource.
 */
export async function migrateDatabaseUseCase({
  migrationsFolder,
  appIamRoleArns,
}: MigrateDatabaseOptions): Promise<{ appliedStatements: number }> {
  const db = createDsqlDb('admin');

  try {
    await createAppRole(db, appIamRoleArns);

    const result = await migrate(db, { migrationsFolder });

    if (!result.success) {
      const {
        migrationName,
        statementIndex,
        message,
        sql: statement,
      } = result.error;
      throw new Error(
        `migration ${migrationName} failed at statement ${statementIndex}: ${message}` +
          (statement ? `\n${statement}` : ''),
      );
    }

    logger.info('migrations applied', {
      appliedStatements: result.appliedStatements,
      completedMigrations: result.completedMigrations,
    });

    await grantAppRole(db);

    return { appliedStatements: result.appliedStatements };
  } catch (error) {
    // drizzle wraps a failed query in an error which names the sql but not the reason,
    // and cloudformation only ever shows us that top line. the database's own message is
    // on the cause, so we fold the chain into the message the custom resource reports
    throw new Error(describeError(error), { cause: error });
  } finally {
    // the function is about to be frozen or torn down, so we close the pool rather than
    // leave the connection open for the hour aurora dsql would hold it
    await db.$client.end();
  }
}

/**
 * Creates the database role and maps it to the function's iam role. Both statements are
 * safe to re-run, which matters because a custom resource runs on every deploy.
 */
async function createAppRole(
  db: BikeShopDb,
  appIamRoleArns: string[],
): Promise<void> {
  const existing = await db.execute(
    sql`SELECT 1 FROM pg_roles WHERE rolname = ${appRoleName}`,
  );

  if (existing.rows.length === 0) {
    // aurora dsql has no CREATE ROLE IF NOT EXISTS
    await db.execute(
      sql`CREATE ROLE ${sql.identifier(appRoleName)} WITH LOGIN`,
    );
    logger.info('database role created', { role: appRoleName });
  }

  // maps the database role to each function's iam role, which is what lets them
  // authenticate with a token instead of a password. the arn can't be a bind parameter
  for (const appIamRoleArn of appIamRoleArns) {
    await db.execute(
      sql.raw(
        `AWS IAM GRANT ${appRoleName} TO '${assertIamRoleArn(appIamRoleArn)}'`,
      ),
    );
  }

  logger.info('database role mapped to iam roles', {
    role: appRoleName,
    iamRoles: appIamRoleArns.length,
  });
}

/**
 * Grants the application role the least it needs, table by table. No delete anywhere, and
 * nothing at all on the drizzle migration tracking schema.
 *
 * There is no `GRANT USAGE ON SCHEMA public` here. `public` is a system schema in aurora
 * dsql and privilege changes on it are rejected with FeatureNotSupported, even as admin.
 * Every role already holds USAGE on it through the built-in PUBLIC grant, so the schema
 * grant was never needed: table privileges are what gates the role. We assert the
 * inherited USAGE below rather than assume it.
 */
async function grantAppRole(db: BikeShopDb): Promise<void> {
  for (const [table, privileges] of Object.entries(appTablePrivileges)) {
    await db.execute(
      sql`GRANT ${sql.raw(privileges.join(', '))} ON ${sql.identifier(
        table,
      )} TO ${sql.identifier(appRoleName)}`,
    );
  }

  const usage = await db.execute(
    sql`SELECT has_schema_privilege(${appRoleName}, 'public', 'USAGE') AS has_usage`,
  );

  if (usage.rows[0]?.has_usage !== true) {
    throw new Error(
      `${appRoleName} has no USAGE on schema public, so it cannot reach the tables it ` +
        `was just granted. Aurora DSQL does not allow granting it directly: the role ` +
        `is expected to inherit USAGE from PUBLIC.`,
    );
  }

  logger.info('privileges granted', { role: appRoleName, tables: appTables });
}

/**
 * Flattens an error and its causes into one line. A postgres error also carries a code
 * and a detail, which say far more than the message alone, so we keep those too.
 */
export function describeError(error: unknown): string {
  const parts: string[] = [];

  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    if (!(current instanceof Error)) {
      parts.push(String(current));
      break;
    }

    const { code, detail, hint } = current as Error & {
      code?: string;
      detail?: string;
      hint?: string;
    };

    parts.push(
      [
        code ? `[${code}]` : undefined,
        current.message,
        detail ? `detail: ${detail}` : undefined,
        hint ? `hint: ${hint}` : undefined,
      ]
        .filter(Boolean)
        .join(' '),
    );

    current = current.cause;
  }

  return parts.join(' <- ');
}

// the arn goes into a sql string, so we only ever accept something which is an iam role arn
export function assertIamRoleArn(arn: string): string {
  if (!/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/.test(arn)) {
    throw new Error(`not an iam role arn: ${arn}`);
  }
  return arn;
}
