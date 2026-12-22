// Platform-operator tool: create a union local and its first steward.
// The employer's admins cannot do this through the app, by design.
//
//   node --env-file=.env scripts/union-admin.mjs create-local <subdomain> "<Local name>" <kms-key-id>
//   node --env-file=.env scripts/union-admin.mjs add-steward <local-id> <staff email>
//   node --env-file=.env scripts/union-admin.mjs remove-member <local-id> <staff email>
//   node --env-file=.env scripts/union-admin.mjs reinstate <local-id> <staff email>
//
// add-steward and reinstate lift a suspension (someone who came to manage staff, SEC-23) only once
// the person no longer manages staff, and log it: the way back in when no working steward is left.
//
// Each command is one transaction: the change and its log row are saved together, or neither is.
import pg from 'pg';

const [cmd, ...args] = process.argv.slice(2);
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });

/** The local's organization. */
async function tenantOf(localId) {
  const l = await c.query('SELECT tenant_id FROM union_hub.local WHERE id = $1', [localId]);
  if (!l.rowCount) throw new Error('Unknown local');
  return l.rows[0].tenant_id;
}

/** The staff member a search by email found. */
function found(u) {
  if (!u.rowCount) throw new Error('No staff member with that email in this organization');
  return u.rows[0].id;
}

/** The staff member with this email in that organization. */
const staffIn = async (tenantId, email) => found(await c.query('SELECT id FROM "User" WHERE "tenantId" = $1 AND email = $2', [tenantId, String(email).toLowerCase()]));

/**
 * The same, with what decides whether they manage staff locked until the end: the organization's role
 * settings, their own row (a role, department or custom role being given takes it too), and the custom
 * roles they hold, whose permissions may be changing. A change to any of it being saved right now is
 * waited for, and one that comes after sees (and suspends) what this command did. The order (the
 * organization, the person, the roles) is the one the app's own changes take them in, and the roles are
 * shared, so giving them to other people, as a staff import does, neither waits for this nor holds it up.
 */
async function lockedStaffIn(localId, email) {
  const tenantId = await tenantOf(localId);
  await c.query('SELECT 1 FROM "Tenant" WHERE id = $1 FOR SHARE', [tenantId]);
  const id = found(await c.query('SELECT id FROM "User" WHERE "tenantId" = $1 AND email = $2 FOR UPDATE', [tenantId, String(email).toLowerCase()]));
  await c.query('SELECT 1 FROM "CustomRole" WHERE id IN (SELECT "customRoleId" FROM "UserCustomRole" WHERE "userId" = $1) ORDER BY id FOR SHARE', [id]);
  return id;
}
const log = (localId, userId, action) => c.query('INSERT INTO union_hub.access_log (local_id, user_id, action) VALUES ($1, $2, $3)', [localId, userId, action]);

/** Runs one command and returns what to tell the operator once it is saved. */
async function run() {
  if (cmd === 'create-local') {
    const [subdomain, name, kekId] = args;
    if (!subdomain || !name || !kekId) throw new Error('usage: create-local <subdomain> "<name>" <kms-key-id>');
    const t = await c.query('SELECT id FROM "Tenant" WHERE subdomain = $1', [subdomain]);
    if (!t.rowCount) throw new Error(`No organization with subdomain ${subdomain}`);
    const r = await c.query('INSERT INTO union_hub.local (tenant_id, name, kek_id) VALUES ($1, $2, $3) RETURNING id', [t.rows[0].id, name, kekId]);
    return `Created local ${name}: ${r.rows[0].id}`;
  }
  const [localId, email] = args;
  if (cmd === 'add-steward') {
    const id = await lockedStaffIn(localId, email);
    const before = await c.query('SELECT suspended_at FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2 FOR UPDATE', [localId, id]);
    // "Doesn't manage staff" is part of the write itself, not a check before it.
    const r = await c.query(
      `INSERT INTO union_hub.member_access (local_id, user_id, is_steward) SELECT $1, $2, true WHERE NOT union_hub.manages_staff_any($2)
       ON CONFLICT (local_id, user_id) DO UPDATE SET is_steward = true, suspended_at = NULL, suspended_reason = NULL`,
      [localId, id],
    );
    if (!r.rowCount) throw new Error(`${email} manages staff in the employer's app, so they can't be a steward`);
    if (before.rows[0]?.suspended_at) await log(localId, id, 'reinstatedByOperator');
    return `${email} is now a steward of ${localId}`;
  }
  if (cmd === 'reinstate') {
    const id = await lockedStaffIn(localId, email);
    const r = await c.query(
      `UPDATE union_hub.member_access SET suspended_at = NULL, suspended_reason = NULL
        WHERE local_id = $1 AND user_id = $2 AND suspended_at IS NOT NULL AND NOT union_hub.manages_staff_any(user_id)`,
      [localId, id],
    );
    if (!r.rowCount) {
      const held = await c.query('SELECT 1 FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2 AND suspended_at IS NOT NULL', [localId, id]);
      throw new Error(held.rowCount ? `${email} still manages staff in the employer's app` : `${email} isn't a suspended member of ${localId}`);
    }
    await log(localId, id, 'reinstatedByOperator');
    return `${email} is reinstated in ${localId}`;
  }
  if (cmd === 'remove-member') {
    // For when no steward can (the last steward left): stewards remove members in the app. Whether they
    // manage staff doesn't matter here, so nothing of the employer's is locked.
    const id = await staffIn(await tenantOf(localId), email);
    const r = await c.query('DELETE FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, id]);
    if (!r.rowCount) throw new Error(`${email} is not a member of ${localId}`);
    await log(localId, id, 'removedByOperator');
    return `${email} is no longer a member of ${localId}`;
  }
  throw new Error('commands: create-local, add-steward, remove-member, reinstate');
}

await c.connect();
try {
  await c.query('BEGIN');
  const done = await run();
  await c.query('COMMIT');
  console.log(done);
} finally {
  // An error above leaves the transaction open: closing the connection undoes it.
  await c.end();
}
