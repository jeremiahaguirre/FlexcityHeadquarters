-- Union Hub: physically separate schema with a separate DB role.
--
-- What this guarantees:
--   * The runtime API role (flexcity_app) has NO privileges on this schema. A bug,
--     a mis-scoped query, or an HR/Supervisor account cannot read it through the API,
--     because the connection the API uses is refused by Postgres itself.
--   * Message bodies are additionally encrypted with a per-union-local key that the
--     employer tenant's KMS key does not wrap (see services/union/unionHub.ts).
--
-- What it does NOT guarantee (say this to customers plainly):
--   * It is not legal privilege. Records may still be compellable by a tribunal or court.
--   * Database superusers / the vendor's on-call engineers can access storage. Mitigated by
--     the per-local encryption key and audited break-glass access, not eliminated.

CREATE SCHEMA IF NOT EXISTS union_hub;
REVOKE ALL ON SCHEMA union_hub FROM PUBLIC;
REVOKE ALL ON SCHEMA union_hub FROM flexcity_app;
GRANT USAGE ON SCHEMA union_hub TO flexcity_union;

CREATE TABLE IF NOT EXISTS union_hub.local (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,          -- employer tenant this local bargains with
  name        text NOT NULL,          -- e.g. "CUPE Local 338"
  kek_id      text NOT NULL,          -- KMS key owned by / dedicated to the local
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS union_hub.member_access (
  local_id    uuid NOT NULL REFERENCES union_hub.local(id),
  user_id     uuid NOT NULL,          -- public."User".id (no FK across the wall, by design)
  is_steward  boolean NOT NULL DEFAULT false,
  PRIMARY KEY (local_id, user_id)
);

-- A member who comes to manage staff in the employer's app is suspended (the owner's decision on
-- SEC-23): no hub access until a steward reinstates them, which they can only do once the person no
-- longer manages staff. Set by the triggers below when the role changes, and by the hub service on
-- each request (services/union/unionHub.ts) for anyone it finds managing staff.
ALTER TABLE union_hub.member_access ADD COLUMN IF NOT EXISTS suspended_at timestamptz;
ALTER TABLE union_hub.member_access ADD COLUMN IF NOT EXISTS suspended_reason text;

CREATE TABLE IF NOT EXISTS union_hub.thread (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  local_id    uuid NOT NULL REFERENCES union_hub.local(id),
  title       text NOT NULL,
  created_by  uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS union_hub.message (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  local_id         uuid NOT NULL REFERENCES union_hub.local(id),
  thread_id        uuid NOT NULL,
  author_user_id   uuid NOT NULL,
  ciphertext       bytea NOT NULL,
  iv               bytea NOT NULL,
  auth_tag         bytea NOT NULL,
  wrapped_data_key bytea NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS message_thread_idx ON union_hub.message (local_id, thread_id, created_at);

CREATE TABLE IF NOT EXISTS union_hub.document (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  local_id     uuid NOT NULL REFERENCES union_hub.local(id),
  title        text NOT NULL,
  kind         text NOT NULL,          -- 'CBA', 'LOU', 'BULLETIN'
  storage_key  text NOT NULL,          -- object key in the union-only S3 bucket
  uploaded_by  uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS union_hub.access_log (
  id         bigserial PRIMARY KEY,
  local_id   uuid NOT NULL,
  user_id    uuid NOT NULL,
  action     text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA union_hub TO flexcity_union;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA union_hub TO flexcity_union;
GRANT UPDATE ON union_hub.member_access TO flexcity_union;
-- Stewards remove members (SEC-23). The log and the messages stay append-only.
GRANT DELETE ON union_hub.member_access TO flexcity_union;

-- The union role needs to resolve who is who, and read the seniority roster and
-- published schedules (view-only, per the CBA). Nothing else in public.
CREATE OR REPLACE VIEW union_hub.staff_directory AS
  SELECT u.id, u."tenantId" AS tenant_id, u."firstName" AS first_name, u."lastName" AS last_name,
         u."unionMember" AS union_member, u."seniorityDate" AS seniority_date,
         u."seniorityHours" AS seniority_hours, u."employmentStatus" AS employment_status,
         -- Who manages staff in the employer's app, shown to stewards (SEC-23, the owner's decision): the
         -- HR, supervisor and head lifeguard roles, managing a department, and the permissions of their
         -- custom roles and the ones the city's Dev console settings add to their roles (unionHub.ts
         -- decides which of those act on other people, from the app's own list).
         u.roles && ARRAY['HR_ADMIN', 'AQUATIC_SUPERVISOR', 'HEAD_LIFEGUARD']::"AccessRole"[] AS manages,
         EXISTS (SELECT 1 FROM public."DepartmentManager" dm WHERE dm."userId" = u.id) AS department_manager,
         ARRAY(SELECT DISTINCT p FROM public."UserCustomRole" ucr JOIN public."CustomRole" cr ON cr.id = ucr."customRoleId",
                 unnest(cr.permissions) AS p WHERE ucr."userId" = u.id) AS custom_permissions,
         ARRAY(SELECT DISTINCT g FROM public."Tenant" t, unnest(u.roles) AS r,
                 jsonb_array_elements_text(CASE WHEN jsonb_typeof(t."roleOverrides" -> r::text -> 'grant') = 'array'
                                                THEN t."roleOverrides" -> r::text -> 'grant' ELSE '[]'::jsonb END) AS g
                 WHERE t.id = u."tenantId") AS override_permissions
  FROM public."User" u
  WHERE u.status <> 'TERMINATED' AND u."anonymizedAt" IS NULL
    AND u."tenantId" = nullif(current_setting('app.tenant_id', true), '')::uuid;

CREATE OR REPLACE VIEW union_hub.published_schedule AS
  SELECT s.id, s."tenantId" AS tenant_id, s."facilityId" AS facility_id, s."positionId" AS position_id,
         s."userId" AS user_id, s."startsAt" AS starts_at, s."endsAt" AS ends_at
  FROM public."Shift" s
  WHERE s.status = 'PUBLISHED'
    AND s."tenantId" = nullif(current_setting('app.tenant_id', true), '')::uuid;

-- Views run with the owner's rights (which bypass RLS), hence the explicit tenant filter above;
-- the union service sets app.tenant_id from the local's tenant before querying.
--, so flexcity_union reads them without any grant on public.
GRANT SELECT ON union_hub.staff_directory, union_hub.published_schedule TO flexcity_union;

-- ---------------------------------------------------------------------------------------------
-- Suspension at the moment someone comes to manage staff (SEC-23). The employer's app never
-- reaches this schema: these triggers run on its tables as the owner (SECURITY DEFINER), so a role,
-- department-manager, custom-role or Dev console role-setting change suspends the person's
-- membership in the same transaction, without giving the app's role any right here.
--
-- The permissions that act on other people: the app's own SUPERVISORY list
-- (services/people/customRoles.ts); test/unit/unionSupervisory.test.ts keeps the two the same.
CREATE OR REPLACE FUNCTION union_hub.supervisory_permissions() RETURNS text[]
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS
$$ SELECT ARRAY[
    'accommodation.manage',
    'accounting.manage',
    'announcements.post',
    'audit.read',
    'benefits.manage',
    'bidding.manage',
    'billing.manage',
    'care.manage',
    'certs.verify',
    'compliance.report',
    'coverage.manage',
    'discipline.read',
    'discipline.write',
    'documents.manage',
    'expenses.approve',
    'fleet.manage',
    'grievances.manage',
    'incidents.read',
    'injury.manage',
    'jobs.manage',
    'leave.manage',
    'lonework.monitor',
    'onboarding.configure',
    'onboarding.hr',
    'onboarding.lead',
    'overtime.manage',
    'payroll.approve',
    'payroll.export',
    'performance.manage',
    'policies.manage',
    'positions.manage',
    'reliability.read',
    'reliability.write',
    'roles.manage',
    'schedule.assist',
    'schedule.templates',
    'schedule.write',
    'shiftboard.approve',
    'shiftboard.assign_emergency',
    'tenant.configure',
    'timeclock.review',
    'timeoff.approve',
    'training.manage',
    'users.privacy',
    'users.read',
    'users.scheduling',
    'users.write',
    'winter.callout',
    'winter.manage',
    'winter.records'
  ]::text[] $$;

-- The permissions a city's Dev console settings add to a person's roles (Tenant.roleOverrides:
-- { ROLE: { grant: [...] } }, services/platform/roleOverrides.ts), for manages_staff_any below.
-- Internal, never granted (the stewards' view repeats it inline). Only grants count: a role that
-- manages staff by itself (HR, supervisor, head lifeguard) still does with permissions taken away.
CREATE OR REPLACE FUNCTION union_hub.override_grants(p_user uuid) RETURNS text[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ SELECT ARRAY(SELECT DISTINCT g
     FROM public."User" u JOIN public."Tenant" t ON t.id = u."tenantId", unnest(u.roles) AS r,
          jsonb_array_elements_text(CASE WHEN jsonb_typeof(t."roleOverrides" -> r::text -> 'grant') = 'array'
                                         THEN t."roleOverrides" -> r::text -> 'grant' ELSE '[]'::jsonb END) AS g
    WHERE u.id = p_user) $$;
REVOKE ALL ON FUNCTION union_hub.override_grants(uuid) FROM PUBLIC;

-- Whether someone manages staff, in any organization: for the triggers and the operator script only.
CREATE OR REPLACE FUNCTION union_hub.manages_staff_any(p_user uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ SELECT EXISTS (
     SELECT 1 FROM public."User" u
      WHERE u.id = p_user
        AND (u.roles && ARRAY['HR_ADMIN', 'AQUATIC_SUPERVISOR', 'HEAD_LIFEGUARD']::"AccessRole"[]
             OR union_hub.override_grants(u.id) && union_hub.supervisory_permissions()
             OR EXISTS (SELECT 1 FROM public."DepartmentManager" dm WHERE dm."userId" = u.id)
             OR EXISTS (SELECT 1 FROM public."UserCustomRole" ucr JOIN public."CustomRole" cr ON cr.id = ucr."customRoleId"
                         WHERE ucr."userId" = u.id AND cr.permissions && union_hub.supervisory_permissions()))) $$;
REVOKE ALL ON FUNCTION union_hub.manages_staff_any(uuid) FROM PUBLIC;

-- The same, for the hub service on each request (unionHub.ts): only for someone in the organization
-- whose local it is serving (app.tenant_id), like staff_directory, so the hub role can't ask about
-- anyone in another organization.
CREATE OR REPLACE FUNCTION union_hub.manages_staff(p_user uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ SELECT union_hub.manages_staff_any(p_user) AND EXISTS (
     SELECT 1 FROM public."User" u WHERE u.id = p_user AND u."tenantId" = nullif(current_setting('app.tenant_id', true), '')::uuid) $$;
REVOKE ALL ON FUNCTION union_hub.manages_staff(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION union_hub.manages_staff(uuid) TO flexcity_union;

CREATE OR REPLACE FUNCTION union_hub.suspend_managers(p_users uuid[]) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ WITH s AS (
     UPDATE union_hub.member_access m SET suspended_at = now(), suspended_reason = 'manages_staff'
      WHERE m.user_id = ANY (p_users) AND m.suspended_at IS NULL AND union_hub.manages_staff_any(m.user_id)
      RETURNING m.local_id, m.user_id)
   INSERT INTO union_hub.access_log (local_id, user_id, action) SELECT local_id, user_id, 'suspendedManagesStaff' FROM s $$;
REVOKE ALL ON FUNCTION union_hub.suspend_managers(uuid[]) FROM PUBLIC;

CREATE OR REPLACE FUNCTION union_hub.on_staff_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ BEGIN
  IF TG_TABLE_NAME = 'User' THEN
    PERFORM union_hub.suspend_managers(ARRAY[NEW.id]);
  ELSIF TG_TABLE_NAME = 'Tenant' THEN
    -- A Dev console change to what a role may do: everyone in the organization who is in a local.
    PERFORM union_hub.suspend_managers(ARRAY(SELECT m.user_id FROM union_hub.member_access m
      JOIN public."User" u ON u.id = m.user_id WHERE u."tenantId" = NEW.id));
  ELSIF TG_TABLE_NAME = 'CustomRole' THEN
    PERFORM union_hub.suspend_managers(ARRAY(SELECT ucr."userId" FROM public."UserCustomRole" ucr WHERE ucr."customRoleId" = NEW.id));
  ELSE
    PERFORM union_hub.suspend_managers(ARRAY[NEW."userId"]);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION union_hub.on_staff_change() FROM PUBLIC;

DROP TRIGGER IF EXISTS union_hub_suspend ON public."User";
CREATE TRIGGER union_hub_suspend AFTER UPDATE OF roles ON public."User"
  FOR EACH ROW WHEN (OLD.roles IS DISTINCT FROM NEW.roles) EXECUTE FUNCTION union_hub.on_staff_change();
DROP TRIGGER IF EXISTS union_hub_suspend ON public."DepartmentManager";
CREATE TRIGGER union_hub_suspend AFTER INSERT ON public."DepartmentManager"
  FOR EACH ROW EXECUTE FUNCTION union_hub.on_staff_change();
DROP TRIGGER IF EXISTS union_hub_suspend ON public."UserCustomRole";
CREATE TRIGGER union_hub_suspend AFTER INSERT ON public."UserCustomRole"
  FOR EACH ROW EXECUTE FUNCTION union_hub.on_staff_change();
DROP TRIGGER IF EXISTS union_hub_suspend ON public."Tenant";
CREATE TRIGGER union_hub_suspend AFTER UPDATE OF "roleOverrides" ON public."Tenant"
  FOR EACH ROW WHEN (OLD."roleOverrides" IS DISTINCT FROM NEW."roleOverrides") EXECUTE FUNCTION union_hub.on_staff_change();
DROP TRIGGER IF EXISTS union_hub_suspend ON public."CustomRole";
CREATE TRIGGER union_hub_suspend AFTER UPDATE OF permissions ON public."CustomRole"
  FOR EACH ROW WHEN (OLD.permissions IS DISTINCT FROM NEW.permissions) EXECUTE FUNCTION union_hub.on_staff_change();
