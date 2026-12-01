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
import pg from 'pg';

const [cmd, ...args] = process.argv.slice(2);
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
try {
  if (cmd === 'create-local') {
    const [subdomain, name, kekId] = args;
    if (!subdomain || !name || !kekId) throw new Error('usage: create-local <subdomain> "<name>" <kms-key-id>');
    const t = await c.query('SELECT id FROM "Tenant" WHERE subdomain = $1', [subdomain]);
    if (!t.rowCount) throw new Error(`No organization with subdomain ${subdomain}`);
    const r = await c.query('INSERT INTO union_hub.local (tenant_id, name, kek_id) VALUES ($1, $2, $3) RETURNING id', [t.rows[0].id, name, kekId]);
    console.log(`Created local ${name}: ${r.rows[0].id}`);
  } else if (cmd === 'add-steward') {
    const [localId, email] = args;
    const l = await c.query('SELECT tenant_id FROM union_hub.local WHERE id = $1', [localId]);
    if (!l.rowCount) throw new Error('Unknown local');
    const u = await c.query('SELECT id FROM "User" WHERE "tenantId" = $1 AND email = $2', [l.rows[0].tenant_id, String(email).toLowerCase()]);
    if (!u.rowCount) throw new Error('No staff member with that email in this organization');
    const manages = (await c.query('SELECT union_hub.manages_staff_any($1) AS m', [u.rows[0].id])).rows[0].m;
    if (manages) throw new Error(`${email} manages staff in the employer's app, so they can't be a steward`);
    const before = await c.query('SELECT suspended_at FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, u.rows[0].id]);
    await c.query(
      'INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, true) ON CONFLICT (local_id, user_id) DO UPDATE SET is_steward = true, suspended_at = NULL, suspended_reason = NULL',
      [localId, u.rows[0].id],
    );
    if (before.rows[0]?.suspended_at) await c.query("INSERT INTO union_hub.access_log (local_id, user_id, action) VALUES ($1, $2, 'reinstatedByOperator')", [localId, u.rows[0].id]);
    console.log(`${email} is now a steward of ${localId}`);
  } else if (cmd === 'reinstate') {
    const [localId, email] = args;
    const l = await c.query('SELECT tenant_id FROM union_hub.local WHERE id = $1', [localId]);
    if (!l.rowCount) throw new Error('Unknown local');
    const u = await c.query('SELECT id FROM "User" WHERE "tenantId" = $1 AND email = $2', [l.rows[0].tenant_id, String(email).toLowerCase()]);
    if (!u.rowCount) throw new Error('No staff member with that email in this organization');
    if ((await c.query('SELECT union_hub.manages_staff_any($1) AS m', [u.rows[0].id])).rows[0].m) throw new Error(`${email} still manages staff in the employer's app`);
    const r = await c.query('UPDATE union_hub.member_access SET suspended_at = NULL, suspended_reason = NULL WHERE local_id = $1 AND user_id = $2 AND suspended_at IS NOT NULL', [localId, u.rows[0].id]);
    if (!r.rowCount) throw new Error(`${email} isn't a suspended member of ${localId}`);
    await c.query("INSERT INTO union_hub.access_log (local_id, user_id, action) VALUES ($1, $2, 'reinstatedByOperator')", [localId, u.rows[0].id]);
    console.log(`${email} is reinstated in ${localId}`);
  } else if (cmd === 'remove-member') {
    // For when no steward can (the last steward left): stewards remove members in the app.
    const [localId, email] = args;
    const l = await c.query('SELECT tenant_id FROM union_hub.local WHERE id = $1', [localId]);
    if (!l.rowCount) throw new Error('Unknown local');
    const u = await c.query('SELECT id FROM "User" WHERE "tenantId" = $1 AND email = $2', [l.rows[0].tenant_id, String(email).toLowerCase()]);
    if (!u.rowCount) throw new Error('No staff member with that email in this organization');
    const r = await c.query('DELETE FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, u.rows[0].id]);
    if (!r.rowCount) throw new Error(`${email} is not a member of ${localId}`);
    await c.query("INSERT INTO union_hub.access_log (local_id, user_id, action) VALUES ($1, $2, 'removedByOperator')", [localId, u.rows[0].id]);
    console.log(`${email} is no longer a member of ${localId}`);
  } else {
    throw new Error('commands: create-local, add-steward, remove-member, reinstate');
  }
} finally {
  await c.end();
}
