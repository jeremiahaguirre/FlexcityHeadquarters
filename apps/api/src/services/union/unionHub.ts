/**
 * Union Hub service. Talks to Postgres ONLY through the `flexcity_union` role
 * (UNION_DATABASE_URL), which is the only role granted the union_hub schema.
 * The main API's role (flexcity_app) cannot read these tables at all — a bug or
 * a supervisor account in the main app cannot reach them.
 *
 * Message bodies are sealed with the LOCAL's KEK, not the employer tenant's.
 *
 * Not a guarantee of legal privilege; see db/union_hub.sql.
 */
import pg from 'pg';
import { HttpError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { type KeyProvider, open, seal } from '../crypto/envelope.js';
import { SUPERVISORY } from '../people/customRoles.js';

export class UnionHub {
  constructor(
    private readonly pool: pg.Pool,
    private readonly keys: KeyProvider,
  ) {}

  static fromUrl(url: string, keys: KeyProvider): UnionHub {
    return new UnionHub(new pg.Pool({ connectionString: url, max: 5 }), keys);
  }

  /** Locals this person belongs to, within their own organization. */
  async listLocals(tenantId: string, userId: string) {
    const r = await this.pool.query<{ id: string; name: string; is_steward: boolean }>(
      `SELECT l.id, l.name, m.is_steward FROM union_hub.member_access m JOIN union_hub.local l ON l.id = m.local_id
        WHERE m.user_id = $1 AND l.tenant_id = $2 AND m.suspended_at IS NULL ORDER BY l.name`,
      [userId, tenantId],
    );
    return r.rows.map((x) => ({ id: x.id, name: x.name, isSteward: x.is_steward }));
  }

  async listThreads(tenantId: string, localId: string, userId: string) {
    return this.withLocal(localId, userId, async function listThreads(c) {
      const r = await c.query(
        `SELECT t.id, t.title, t.created_at, count(m.id)::int AS messages, max(m.created_at) AS last_message_at
           FROM union_hub.thread t LEFT JOIN union_hub.message m ON m.thread_id = t.id
          WHERE t.local_id = $1 GROUP BY t.id ORDER BY coalesce(max(m.created_at), t.created_at) DESC`,
        [localId],
      );
      return r.rows.map((x) => ({ id: x.id, title: x.title, createdAt: x.created_at, messages: x.messages, lastMessageAt: x.last_message_at }));
    }, tenantId);
  }

  async createThread(tenantId: string, localId: string, userId: string, title: string, body: string): Promise<string> {
    const id = await this.withLocal(localId, userId, async function createThread(c) {
      const r = await c.query<{ id: string }>('INSERT INTO union_hub.thread (local_id, title, created_by) VALUES ($1, $2, $3) RETURNING id', [localId, title, userId]);
      return r.rows[0]!.id;
    }, tenantId);
    await this.postMessage(localId, userId, id, body, tenantId);
    return id;
  }

  /**
   * Stewards add members of their own organization, among the staff HR marked as union members:
   * that flag is what gives a person the Union menu (routes/staff.ts), so an unmarked person
   * added here would have access but no way in. Making a current member a steward needs no flag.
   */
  async addMember(tenantId: string, localId: string, stewardId: string, userId: string, isSteward: boolean) {
    return this.withLocal(localId, stewardId, async function addMember(c) {
      await stewardsTakeTurns(c, localId);
      const me = await c.query('SELECT is_steward FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, stewardId]);
      if (!me.rows[0]?.is_steward) throw forbidden('Only stewards can add members.');
      const person = await c.query<{ union_member: boolean }>('SELECT union_member FROM union_hub.staff_directory WHERE id = $1', [userId]);
      if (person.rowCount === 0) throw forbidden('That person is not on this organization’s staff.');
      // The flag is checked for someone new to the local; a current member can still be made a steward.
      const already = await c.query('SELECT 1 FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, userId]);
      if (!already.rowCount && !person.rows[0]!.union_member) throw conflict('NOT_UNION_MEMBER', 'HR hasn’t marked this person as a union member on their staff record.');
      if (!already.rowCount && (await managesStaff(c, userId))) throw conflict('MANAGES_STAFF', 'This person manages staff in the employer’s app, so they can’t join the local.');
      if (!isSteward) await keepAStewardWithout(c, localId, userId);
      await c.query(
        `INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, $3)
         ON CONFLICT (local_id, user_id) DO UPDATE SET is_steward = EXCLUDED.is_steward`,
        [localId, userId, isSteward],
      );
    }, tenantId);
  }

  /**
   * Stewards remove a member: someone added by mistake, who left the bargaining unit, or who now
   * manages staff (SEC-23). Their access ends at once. The local always keeps one steward, so it
   * never needs the operator to get back in.
   */
  async removeMember(tenantId: string, localId: string, stewardId: string, userId: string) {
    return this.withLocal(localId, stewardId, async function removeMember(c) {
      await stewardsTakeTurns(c, localId);
      const me = await c.query('SELECT is_steward FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, stewardId]);
      if (!me.rows[0]?.is_steward) throw forbidden('Only stewards can remove members.');
      await keepAStewardWithout(c, localId, userId);
      const gone = await c.query('DELETE FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, userId]);
      if (!gone.rowCount) throw notFound('Member');
      // The removal is logged against the person removed, as well as the steward's own action.
      await c.query('INSERT INTO union_hub.access_log (local_id, user_id, action) VALUES ($1, $2, $3)', [localId, userId, 'removedFromLocal']);
    }, tenantId);
  }

  /**
   * A steward lifts a suspension (SEC-23), only once the person no longer manages staff in the
   * employer's app. Logged against the person.
   */
  async reinstate(tenantId: string, localId: string, stewardId: string, userId: string) {
    return this.withLocal(localId, stewardId, async function reinstate(c) {
      await stewardsTakeTurns(c, localId);
      const me = await c.query('SELECT is_steward FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, stewardId]);
      if (!me.rows[0]?.is_steward) throw forbidden('Only stewards can reinstate members.');
      const them = await c.query<{ suspended_at: Date | null }>('SELECT suspended_at FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, userId]);
      if (!them.rowCount) throw notFound('Member');
      if (!them.rows[0]!.suspended_at) throw conflict('NOT_SUSPENDED', 'This member isn’t suspended.');
      if (await managesStaff(c, userId)) throw conflict('STILL_MANAGES_STAFF', 'This person still manages staff in the employer’s app.');
      await c.query('UPDATE union_hub.member_access SET suspended_at = NULL, suspended_reason = NULL WHERE local_id = $1 AND user_id = $2', [localId, userId]);
      await c.query('INSERT INTO union_hub.access_log (local_id, user_id, action) VALUES ($1, $2, $3)', [localId, userId, 'reinstated']);
    }, tenantId);
  }

  /** Stewards pick people to add from their organization's staff HR marked as union members, plus everyone already in the local. */
  async directory(tenantId: string, localId: string, stewardId: string) {
    return this.withLocal(localId, stewardId, async function directory(c) {
      const me = await c.query('SELECT is_steward FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [localId, stewardId]);
      if (!me.rows[0]?.is_steward) throw forbidden('Only stewards can see the staff directory.');
      const r = await c.query<{ id: string; first_name: string; last_name: string; member: boolean; is_steward: boolean | null; manages: boolean; department_manager: boolean; custom_permissions: string[]; override_permissions: string[]; suspended: boolean }>(
        `SELECT d.id, d.first_name, d.last_name, m.user_id IS NOT NULL AS member, m.is_steward, d.manages, d.department_manager, d.custom_permissions, d.override_permissions,
                m.suspended_at IS NOT NULL AS suspended
           FROM union_hub.staff_directory d LEFT JOIN union_hub.member_access m ON m.user_id = d.id AND m.local_id = $1
          WHERE d.union_member OR m.user_id IS NOT NULL
          ORDER BY d.last_name, d.first_name`,
        [localId],
      );
      // `managesStaff`: the person manages staff in the employer's app (an HR, supervisor or head
      // lifeguard role, a department, or a custom role or Dev console role setting that acts on other
      // people), so stewards can see who to remove (SEC-23, the owner's decision).
      const actsOnOthers = (ps: string[]) => ps.some((p) => SUPERVISORY.has(p as never));
      const manages = (x: (typeof r.rows)[number]) => x.manages || x.department_manager || actsOnOthers(x.custom_permissions) || actsOnOthers(x.override_permissions);
      return r.rows.map((x) => ({ id: x.id, name: `${x.first_name} ${x.last_name}`, member: x.member, isSteward: !!x.is_steward, managesStaff: manages(x), suspended: x.suspended }));
    }, tenantId);
  }

  private async withLocal<T>(
    localId: string,
    userId: string,
    fn: (c: pg.PoolClient, local: { tenant_id: string; kek_id: string }) => Promise<T>,
    callerTenantId?: string,
  ): Promise<T> {
    const c = await this.pool.connect();
    let committed = false;
    try {
      await c.query('BEGIN');
      const local = await c.query<{ tenant_id: string; kek_id: string }>('SELECT tenant_id, kek_id FROM union_hub.local WHERE id = $1', [localId]);
      const row = local.rows[0];
      if (!row) throw forbidden('Unknown union local');
      // A local belongs to one employer tenant; never serve it to another organization's users.
      if (callerTenantId && row.tenant_id !== callerTenantId) throw forbidden('Unknown union local');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [row.tenant_id]);
      // A member who is no longer on the organization's staff (ended or anonymized) is refused (SEC-23).
      const member = await c.query<{ suspended: boolean; manages: boolean }>(
        `SELECT m.suspended_at IS NOT NULL AS suspended, union_hub.manages_staff(m.user_id) AS manages
           FROM union_hub.member_access m JOIN union_hub.staff_directory d ON d.id = m.user_id WHERE m.local_id = $1 AND m.user_id = $2`,
        [localId, userId],
      );
      if (member.rowCount === 0) throw forbidden('Not a member of this local');
      // Someone who manages staff in the employer's app has no access (SEC-23). Found here, not at
      // the role change (an existing holder, a role from before the rule): suspended now, and the
      // suspension is kept although the request is refused.
      if (member.rows[0]!.suspended) throw suspended();
      if (member.rows[0]!.manages) {
        await c.query(`UPDATE union_hub.member_access SET suspended_at = now(), suspended_reason = 'manages_staff' WHERE local_id = $1 AND user_id = $2 AND suspended_at IS NULL`, [localId, userId]);
        await c.query('INSERT INTO union_hub.access_log (local_id, user_id, action) VALUES ($1, $2, $3)', [localId, userId, 'suspendedManagesStaff']);
        await c.query('COMMIT');
        committed = true;
        throw suspended();
      }
      const result = await fn(c, row);
      await c.query('INSERT INTO union_hub.access_log (local_id, user_id, action) VALUES ($1, $2, $3)', [localId, userId, fn.name || 'access']);
      await c.query('COMMIT');
      return result;
    } catch (e) {
      if (!committed) await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }

  async postMessage(localId: string, userId: string, threadId: string, body: string, tenantId?: string): Promise<string> {
    const keys = this.keys;
    return this.withLocal(localId, userId, async function postMessage(c, local) {
      const t = await c.query('SELECT 1 FROM union_hub.thread WHERE id = $1 AND local_id = $2', [threadId, localId]);
      if (t.rowCount === 0) throw forbidden('Unknown thread');
      const id = crypto.randomUUID();
      const s = await seal(keys, local.kek_id, body, `union:${localId}:${id}`);
      await c.query(
        `INSERT INTO union_hub.message (id, local_id, thread_id, author_user_id, ciphertext, iv, auth_tag, wrapped_data_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, localId, threadId, userId, s.ciphertext, s.iv, s.authTag, s.wrappedDataKey],
      );
      return id;
    }, tenantId);
  }

  async readThread(localId: string, userId: string, threadId: string, tenantId?: string) {
    const keys = this.keys;
    return this.withLocal(localId, userId, async function readThread(c, local) {
      const rows = await c.query<{
        id: string;
        author_user_id: string;
        author_name: string | null;
        created_at: Date;
        ciphertext: Buffer;
        iv: Buffer;
        auth_tag: Buffer;
        wrapped_data_key: Buffer;
      }>(
        `SELECT m.*, d.first_name || ' ' || d.last_name AS author_name
           FROM union_hub.message m LEFT JOIN union_hub.staff_directory d ON d.id = m.author_user_id
          WHERE m.local_id = $1 AND m.thread_id = $2 ORDER BY m.created_at`,
        [localId, threadId],
      );
      return Promise.all(
        rows.rows.map(async (r) => ({
          id: r.id,
          authorUserId: r.author_user_id,
          authorName: r.author_name,
          createdAt: r.created_at,
          body: await open(
            keys,
            { ciphertext: r.ciphertext, iv: r.iv, authTag: r.auth_tag, wrappedDataKey: r.wrapped_data_key, kekId: local.kek_id },
            `union:${localId}:${r.id}`,
          ),
        })),
      );
    }, tenantId);
  }

  /** Official seniority roster (view-only for stewards, per the CBA). */
  async seniorityRoster(localId: string, userId: string, tenantId?: string) {
    return this.withLocal(localId, userId, async function seniorityRoster(c) {
      const r = await c.query(
        `SELECT id, first_name, last_name, employment_status, seniority_date, seniority_hours
           FROM union_hub.staff_directory WHERE union_member
          ORDER BY seniority_date NULLS LAST, seniority_hours DESC`,
      );
      return r.rows;
    }, tenantId);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

const suspended = () => new HttpError(403, 'UNION_SUSPENDED', 'Your Union hub access is suspended while you manage staff in the employer’s app.');

/** The same test as the stewards' "manages staff" flag, and the role-change triggers (db/union_hub.sql). */
async function managesStaff(c: pg.PoolClient, userId: string): Promise<boolean> {
  const r = await c.query<{ manages: boolean }>('SELECT union_hub.manages_staff($1) AS manages', [userId]);
  return !!r.rows[0]?.manages;
}

/**
 * Changes to a local's members take turns: one lock per local, taken before anything is read. So the
 * caller's own steward status is read after any change that was waiting ahead of it (a steward just
 * removed can't then remove someone), and two stewards removing each other get a 403 or 409, not a
 * deadlock.
 */
async function stewardsTakeTurns(c: pg.PoolClient, localId: string) {
  await c.query('SELECT 1 FROM pg_advisory_xact_lock(hashtext($1))', [`union-stewards:${localId}`]);
}

/**
 * Refuses a change that would leave the local with no working steward other than `userId`: one still
 * on the staff, not suspended and not managing staff, since withLocal refuses anyone else. A suspended
 * steward can't act, so they don't count (review of #170).
 */
async function keepAStewardWithout(c: pg.PoolClient, localId: string, userId: string) {
  const others = await c.query(
    `SELECT 1 FROM union_hub.member_access m JOIN union_hub.staff_directory d ON d.id = m.user_id
      WHERE m.local_id = $1 AND m.is_steward AND m.user_id <> $2 AND m.suspended_at IS NULL AND NOT union_hub.manages_staff(m.user_id)
      FOR UPDATE OF m`,
    [localId, userId],
  );
  if (!others.rowCount) throw conflict('LAST_STEWARD', 'The local needs at least one other steward first.');
}
