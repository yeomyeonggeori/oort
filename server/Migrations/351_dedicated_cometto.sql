-- #8097 · ADR-0249 D1, §7 · ADR-0198 증보 5. No backfill or rewrite of existing tables.
-- Existing tables need only the short FK and CREATE TRIGGER locks. Bound each wait.
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.cometto_operation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  operation_version bigint NOT NULL DEFAULT 1 CHECK (operation_version > 0)
);
INSERT INTO public.cometto_operation DEFAULT VALUES;
COMMENT ON TABLE public.cometto_operation IS
  'ADR-0219 D2/D11: installation switch and epoch only. No tenant data or history.';

CREATE TABLE public.dedicated_cometto (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  member_id uuid NOT NULL,
  role_key text NOT NULL CHECK (role_key COLLATE "C" ~ '^[a-z][a-z0-9_-]{0,47}$'),
  introduction text NOT NULL CHECK (char_length(introduction) BETWEEN 1 AND 160
    AND btrim(introduction) <> '' AND introduction !~ '[[:cntrl:]]'),
  background_color text NOT NULL CHECK (background_color COLLATE "C" ~ '^#[0-9A-Fa-f]{6}$'),
  role_version bigint NOT NULL DEFAULT 1 CHECK (role_version > 0),
  registered_by_member_id uuid NOT NULL,
  request_id uuid NOT NULL,
  content_hash bytea NOT NULL CHECK (octet_length(content_hash) = 32),
  retired_at timestamptz,
  PRIMARY KEY (workspace_id, member_id),
  UNIQUE (workspace_id, registered_by_member_id, request_id),
  FOREIGN KEY (workspace_id, member_id) REFERENCES public.member(workspace_id, id),
  FOREIGN KEY (workspace_id, member_id) REFERENCES public.agent(workspace_id, member_id),
  FOREIGN KEY (workspace_id, registered_by_member_id) REFERENCES public.member(workspace_id, id)
);
COMMENT ON TABLE public.dedicated_cometto IS
  'ADR-0219 D2/D11: tenant identity metadata. Apply person visibility on projection. No channel history or message copies.';
ALTER TABLE public.dedicated_cometto ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dedicated_cometto FORCE ROW LEVEL SECURITY;
CREATE POLICY ws_isolation ON public.dedicated_cometto
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'momo_cometto_definer') THEN
    CREATE ROLE momo_cometto_definer NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'momo_cometto_worker') THEN
    CREATE ROLE momo_cometto_worker NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

CREATE SCHEMA momo_cometto_private;
REVOKE ALL ON SCHEMA momo_cometto_private FROM PUBLIC;

-- Row locking requires UPDATE on at least one column. No function writes the switch.
CREATE FUNCTION momo_cometto_private.operation()
RETURNS TABLE(enabled boolean, operation_version bigint)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.enabled, o.operation_version FROM public.cometto_operation o WHERE singleton FOR SHARE
$$;

-- Only the requested, current role can take a shared lock. No profile or roster projection.
CREATE FUNCTION momo_cometto_private.lock_role(p_workspace uuid, p_member uuid, p_version bigint)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.dedicated_cometto
     WHERE workspace_id = p_workspace AND member_id = p_member
       AND role_version = p_version AND retired_at IS NULL FOR SHARE
  )
$$;

-- An invoker trigger sees the role executing the INSERT, including inside register().
-- A caller-set session variable cannot confer registration authority. A pending agent
-- without an owner may still be confirmed as team, and deleting a co-manager can
-- still SET NULL. Only the dedicated_cometto row confers dedicated status.
CREATE FUNCTION momo_cometto_private.registration_only()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user <> 'momo_cometto_definer' THEN
    IF TG_TABLE_NAME = 'dedicated_cometto' THEN
      RAISE EXCEPTION 'dedicated registration required' USING ERRCODE = '23514';
    ELSIF NEW.classification = 'team' AND NEW.owner_human_id IS NULL AND NEW.co_managing_owner_id IS NULL
       AND (TG_OP = 'INSERT' OR OLD.owner_human_id IS NOT NULL) THEN
      RAISE EXCEPTION 'ownerless team registration required' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER cometto_registration_only BEFORE INSERT OR UPDATE OF classification, owner_human_id, co_managing_owner_id
  ON public.agent FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.registration_only();
CREATE TRIGGER a_cometto_registration_only BEFORE INSERT ON public.dedicated_cometto
  FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.registration_only();

-- Both directions lock workspace first. Never lock a dedicated row from the settings
-- trigger. The same-value UPDATE also invalidates a stale REPEATABLE READ snapshot.
-- The function-local setting is restored on return, including for cross-tenant pollers.
CREATE FUNCTION momo_cometto_private.exclude_default()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
SET app.workspace_id = '' AS $$
DECLARE
  ws uuid;
  candidate text;
  default_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'workspace' THEN
    ws := NEW.id;
    PERFORM set_config('app.workspace_id', ws::text, true);
    PERFORM FROM public.workspace WHERE id = ws FOR NO KEY UPDATE;
    candidate := NEW.settings ->> 'team_ai_agent_member_id';
  ELSE
    ws := NEW.workspace_id;
    PERFORM set_config('app.workspace_id', ws::text, true);
    UPDATE public.workspace SET settings = settings WHERE id = ws
      RETURNING settings ->> 'team_ai_agent_member_id' INTO STRICT candidate;
  END IF;
  -- Uuid::parse_str also accepts the urn form, and the memory functions trim the value before
  -- comparing. Malformed legacy settings name nobody.
  candidate := regexp_replace(btrim(candidate, E' \t\r\n'), '^urn:uuid:', '', 'i');
  IF pg_input_is_valid(candidate, 'uuid') THEN
    default_id := candidate::uuid;
    IF TG_TABLE_NAME = 'workspace' THEN
      IF EXISTS (SELECT FROM public.dedicated_cometto WHERE workspace_id = ws AND member_id = default_id) THEN
        RAISE EXCEPTION 'default and dedicated overlap' USING ERRCODE = '23514';
      END IF;
    ELSIF default_id = NEW.member_id THEN
      RAISE EXCEPTION 'default and dedicated overlap' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cometto_exclude_default BEFORE UPDATE OF settings ON public.workspace
  FOR EACH ROW WHEN (OLD.settings->'team_ai_agent_member_id' IS DISTINCT FROM NEW.settings->'team_ai_agent_member_id')
  EXECUTE FUNCTION momo_cometto_private.exclude_default();
CREATE TRIGGER cometto_exclude_default BEFORE INSERT ON public.dedicated_cometto
  FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.exclude_default();

CREATE FUNCTION momo_cometto_private.keep_identity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
SET app.workspace_id = '' AS $$
DECLARE
  target uuid;
BEGIN
  IF TG_TABLE_NAME = 'dedicated_cometto' THEN
    IF OLD.retired_at IS NOT NULL OR NEW.role_version < OLD.role_version
       OR (NEW.role_version = OLD.role_version AND
           (NEW.role_key, NEW.introduction, NEW.background_color) IS DISTINCT FROM
           (OLD.role_key, OLD.introduction, OLD.background_color)) THEN
      RAISE EXCEPTION 'retired or stale dedicated role' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM set_config('app.workspace_id', OLD.workspace_id::text, true);
  IF TG_TABLE_NAME = 'member' THEN
    target := OLD.id;
  ELSE
    target := OLD.member_id;
  END IF;
  IF EXISTS (SELECT FROM public.dedicated_cometto WHERE workspace_id = OLD.workspace_id AND member_id = target) THEN
    IF TG_TABLE_NAME = 'member' THEN
      IF NEW.kind <> 'agent' THEN
        RAISE EXCEPTION 'dedicated member must remain an agent' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.classification IS DISTINCT FROM 'team' OR NEW.classification_status <> 'classified'
        OR NEW.registered_by_member_id IS DISTINCT FROM OLD.registered_by_member_id
        OR NEW.classification_source IS DISTINCT FROM OLD.classification_source
        OR NEW.owner_human_id IS NOT NULL OR NEW.co_managing_owner_id IS NOT NULL
        OR NEW.connector_owner_human_id IS NOT NULL OR NEW.personal_external_owner_id IS NOT NULL
        OR NEW.personal_agent OR NEW.uses_owner_key OR NEW.invocation_scope <> 'workspace'
        OR NEW.subscription_harness IS NOT NULL OR NEW.subscription_device_id IS NOT NULL
        OR NEW.subscription_retired_at IS NOT NULL OR NEW.model_source <> 'instance_default'
        OR NEW.model <> OLD.model OR NEW.base_url <> OLD.base_url OR NEW.config <> OLD.config THEN
      RAISE EXCEPTION 'dedicated agent identity is fixed' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cometto_identity BEFORE UPDATE ON public.dedicated_cometto
  FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.keep_identity();
CREATE TRIGGER cometto_identity BEFORE UPDATE OF kind ON public.member
  FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.keep_identity();
CREATE TRIGGER cometto_identity BEFORE UPDATE OF classification, classification_status, classification_source,
  registered_by_member_id, owner_human_id, co_managing_owner_id, connector_owner_human_id, personal_external_owner_id,
  personal_agent, uses_owner_key, invocation_scope, subscription_harness, subscription_device_id,
  subscription_retired_at, model_source, model, base_url, config ON public.agent
  FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.keep_identity();

-- Check the member is already visible too. An FK alone could wait for a not-yet-visible
-- registration after this check, or accept a single-column reference in the wrong tenant.
CREATE FUNCTION momo_cometto_private.no_external()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
SET app.workspace_id = '' AS $$
DECLARE
  targets uuid[];
  target uuid;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'token' THEN targets := ARRAY[NEW.actor_member_id, NEW.subject_member_id];
    WHEN 'credential_claim' THEN targets := ARRAY[NEW.member_id];
    WHEN 'personal_provider_link' THEN targets := ARRAY[NEW.owner_member_id];
    WHEN 'webhook_installation' THEN
      targets := ARRAY[NEW.author_member_id, NEW.assigned_agent_id, NEW.execution_site_confirmed_agent_id,
                       NEW.assignee_member_id, NEW.pending_assignee_member_id];
    ELSE targets := ARRAY[NEW.agent_member_id];
  END CASE;
  PERFORM set_config('app.workspace_id', NEW.workspace_id::text, true);
  FOREACH target IN ARRAY targets LOOP
    CONTINUE WHEN target IS NULL;
    IF NOT EXISTS (SELECT FROM public.member WHERE workspace_id = NEW.workspace_id AND id = target) THEN
      RAISE EXCEPTION 'member unavailable in workspace' USING ERRCODE = '23503';
    END IF;
    IF EXISTS (SELECT FROM public.dedicated_cometto WHERE workspace_id = NEW.workspace_id AND member_id = target) THEN
      RAISE EXCEPTION 'ineligible external agent' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

-- Agent Port subscriptions, invites and inbox rows reference the hosted connection by
-- composite FK. OAuth requests and bearer/claim rows also have independent member keys.
CREATE TRIGGER cometto_external BEFORE INSERT OR UPDATE OF workspace_id, actor_member_id, subject_member_id
  ON public.token FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.no_external();
CREATE TRIGGER cometto_external BEFORE INSERT OR UPDATE OF workspace_id, member_id
  ON public.credential_claim FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.no_external();
CREATE TRIGGER cometto_external BEFORE INSERT OR UPDATE OF workspace_id, owner_member_id
  ON public.personal_provider_link FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.no_external();
CREATE TRIGGER cometto_external BEFORE INSERT OR UPDATE OF workspace_id, author_member_id, assigned_agent_id,
  execution_site_confirmed_agent_id, assignee_member_id, pending_assignee_member_id
  ON public.webhook_installation FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.no_external();
DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'hosted_agent_connection', 'hosted_oauth_authorization_request', 'agent_card_registration',
    'agent_upload_token', 'hosted_channel_call_policy', 'hosted_seat_request', 'hosted_teammate_forward',
    'agent_provider_pin', 'agent_subscription_fee', 'team_subscription_turn', 'signal_state',
    'shared_runner_profile', 'agent_teammate_call', 'agent_ownership_transition'
  ] LOOP
    EXECUTE format('CREATE TRIGGER a_cometto_external BEFORE INSERT OR UPDATE OF workspace_id, agent_member_id
      ON public.%I FOR EACH ROW EXECUTE FUNCTION momo_cometto_private.no_external()', relation);
  END LOOP;
END $$;
CREATE TRIGGER cometto_external BEFORE INSERT OR UPDATE OF workspace_id, agent_member_id, connection_id
  ON public.dm_agent_admission FOR EACH ROW WHEN (NEW.connection_id IS NOT NULL)
  EXECUTE FUNCTION momo_cometto_private.no_external();

-- The server supplies a fresh member id, the reviewed request digest (including seats),
-- and the operation version it checked. No channel, project, card or API in this migration.
CREATE FUNCTION momo_cometto_private.register(
  p_workspace uuid, p_member uuid, p_request uuid, p_hash bytea, p_operation_version bigint,
  p_display_name text, p_handle text, p_instructions text,
  p_role_key text, p_introduction text, p_color text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor uuid := NULLIF(current_setting('app.requester_member_id', true), '')::uuid;
  previous uuid;
  previous_hash bytea;
BEGIN
  IF p_workspace IS NULL OR p_workspace IS DISTINCT FROM NULLIF(current_setting('app.workspace_id', true), '')::uuid
     OR actor IS NULL OR NULLIF(current_setting('app.agent_member_id', true), '') IS NOT NULL
     OR NOT EXISTS (SELECT FROM momo_cometto_private.operation() WHERE enabled AND operation_version = p_operation_version) THEN
    RAISE EXCEPTION 'registration unavailable' USING ERRCODE = '42501';
  END IF;
  -- Same keys as lock_membership_mutation (adds a roster seat) and lock_aliases_in_tx.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_workspace::text, 128));
  PERFORM FROM public.workspace WHERE id = p_workspace AND deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT FROM public.member m JOIN public.workspace_membership wm
      ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id
    WHERE m.workspace_id = p_workspace AND m.id = actor AND m.kind = 'human'
      AND m.status = 'active' AND m.deleted_at IS NULL AND wm.role IN ('owner','admin')
  ) THEN
    RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('team-ai-alias:' || p_workspace::text, 0));
  SELECT member_id, content_hash INTO previous, previous_hash FROM public.dedicated_cometto
    WHERE workspace_id = p_workspace AND registered_by_member_id = actor AND request_id = p_request;
  IF FOUND THEN
    IF previous_hash IS DISTINCT FROM p_hash THEN
      RAISE EXCEPTION 'registration request changed' USING ERRCODE = '23505';
    END IF;
    RETURN previous;
  END IF;
  -- Never take an alias from the default member via member_handle_alias_release.
  IF p_handle IS NULL OR btrim(p_handle) = '' OR btrim(p_display_name) = ''
     OR EXISTS (SELECT FROM public.member_handle_alias WHERE workspace_id = p_workspace AND alias_norm = lower(p_handle))
     OR EXISTS (SELECT FROM public.member WHERE workspace_id = p_workspace AND deleted_at IS NULL
                AND (lower(handle) = lower(p_handle) OR lower(display_name) = lower(p_display_name))) THEN
    RAISE EXCEPTION 'dedicated name unavailable' USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.member (workspace_id, id, kind, status, display_name, handle)
    VALUES (p_workspace, p_member, 'agent', 'active', p_display_name, p_handle);
  INSERT INTO public.agent (workspace_id, member_id, model, base_url, model_source, classification,
                            classification_status, classification_source, registered_by_member_id, classified_at)
    VALUES (p_workspace, p_member, 'team-ai-default', 'https://team-ai.invalid/v1', 'instance_default',
            'team', 'classified', 'team_registration', actor, now());
  INSERT INTO public.workspace_membership (workspace_id, member_id, role) VALUES (p_workspace, p_member, 'member');
  INSERT INTO public.agent_profile (workspace_id, agent_member_id, instructions, updated_by)
    VALUES (p_workspace, p_member, p_instructions, actor);
  INSERT INTO public.team_agent_lifecycle (workspace_id, agent_member_id, state, updated_by)
    VALUES (p_workspace, p_member, 'active', actor);
  INSERT INTO public.dedicated_cometto (workspace_id, member_id, role_key, introduction, background_color,
                                        registered_by_member_id, request_id, content_hash)
    VALUES (p_workspace, p_member, p_role_key, p_introduction, p_color, actor, p_request, p_hash);
  RETURN p_member;
END $$;

GRANT CREATE ON SCHEMA momo_cometto_private TO momo_cometto_definer;
ALTER FUNCTION momo_cometto_private.operation() OWNER TO momo_cometto_definer;
ALTER FUNCTION momo_cometto_private.lock_role(uuid,uuid,bigint) OWNER TO momo_cometto_definer;
ALTER FUNCTION momo_cometto_private.register(uuid,uuid,uuid,bytea,bigint,text,text,text,text,text,text) OWNER TO momo_cometto_definer;
ALTER FUNCTION momo_cometto_private.registration_only() OWNER TO momo_cometto_definer;
ALTER FUNCTION momo_cometto_private.exclude_default() OWNER TO momo_cometto_definer;
ALTER FUNCTION momo_cometto_private.keep_identity() OWNER TO momo_cometto_definer;
ALTER FUNCTION momo_cometto_private.no_external() OWNER TO momo_cometto_definer;
REVOKE CREATE ON SCHEMA momo_cometto_private FROM momo_cometto_definer;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA momo_cometto_private FROM PUBLIC;

-- BEGIN dedicated-cometto-lockdown (#8097 · ADR-0249 D1). After every blanket grant.
DO $$
DECLARE
  d constant text := 'momo_cometto_definer';
  w constant text := 'momo_cometto_worker';
  reg constant text := 'momo_cometto_private.register(uuid,uuid,uuid,bytea,bigint,text,text,text,text,text,text)';
  op constant text := 'momo_cometto_private.operation()';
  judge constant text := 'momo_cometto_private.lock_role(uuid,uuid,bigint)';
  functions constant text[] := ARRAY[reg, op, judge, 'momo_cometto_private.registration_only()',
    'momo_cometto_private.exclude_default()', 'momo_cometto_private.keep_identity()', 'momo_cometto_private.no_external()'];
  tables constant text[] := ARRAY['public.dedicated_cometto','public.cometto_operation'];
  editable constant text[] := ARRAY['role_key','introduction','background_color','role_version','retired_at'];
  roles text[];
  r text;
  t text;
  f text;
  p text;
  col text;
  allowed boolean;
  support record;
BEGIN
  IF to_regclass(tables[1]) IS NULL AND to_regclass(tables[2]) IS NULL THEN
    RETURN; -- pre-migrate bootstrap
  END IF;
  IF (SELECT nspowner FROM pg_namespace WHERE nspname = 'momo_cometto_private')
      IS DISTINCT FROM (SELECT relowner FROM pg_class WHERE oid = 'public.workspace'::regclass) THEN
    RAISE EXCEPTION 'unexpected cometto schema owner';
  END IF;
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN (w,d)
        AND NOT (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) <> 2 THEN
    RAISE EXCEPTION 'unsafe cometto roles';
  END IF;
  IF to_regrole('momo_worker') IS NOT NULL THEN
    GRANT momo_cometto_worker TO momo_worker WITH INHERIT FALSE, SET TRUE;
  END IF;
  IF EXISTS (SELECT FROM pg_auth_members m
      WHERE (m.roleid IN (d::regrole,w::regrole) OR m.member IN (d::regrole,w::regrole))
        AND NOT (m.roleid = w::regrole AND m.member = coalesce(to_regrole('momo_worker')::oid,0)
                 AND m.set_option AND NOT m.inherit_option AND NOT m.admin_option))
     OR (to_regrole('momo_worker') IS NOT NULL AND
         (NOT pg_has_role('momo_worker', w, 'SET') OR pg_has_role('momo_worker', w, 'USAGE'))) THEN
    RAISE EXCEPTION 'unexpected cometto membership';
  END IF;

  IF EXISTS (SELECT FROM pg_roles WHERE NOT rolsuper AND rolname NOT IN (w,d,'momo_worker')
               AND (pg_has_role(oid,w,'MEMBER') OR pg_has_role(oid,d,'MEMBER'))) THEN
    RAISE EXCEPTION 'unexpected indirect cometto membership';
  END IF;

  SELECT array_agg(rolname::text) INTO roles FROM pg_roles
    WHERE starts_with(rolname,'momo_') OR rolname = 'mem_definer';
  REVOKE ALL ON SCHEMA momo_cometto_private FROM PUBLIC;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA momo_cometto_private FROM PUBLIC;
  REVOKE ALL ON TABLE public.dedicated_cometto, public.cometto_operation FROM PUBLIC;
  FOREACH r IN ARRAY roles LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA momo_cometto_private FROM %I', r);
    EXECUTE format('REVOKE ALL ON TABLE public.dedicated_cometto, public.cometto_operation FROM %I', r);
    IF r <> d THEN
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA momo_cometto_private FROM %I', r);
    END IF;
  END LOOP;
  GRANT USAGE ON SCHEMA public, momo_cometto_private TO momo_cometto_definer, momo_cometto_worker;
  GRANT SELECT (singleton, enabled, operation_version), UPDATE (operation_version)
    ON public.cometto_operation TO momo_cometto_definer;
  GRANT SELECT (workspace_id, member_id, role_version, registered_by_member_id, request_id, content_hash, retired_at),
        INSERT (workspace_id, member_id, role_key, introduction, background_color, registered_by_member_id, request_id, content_hash),
        UPDATE (role_version) ON public.dedicated_cometto TO momo_cometto_definer;
  GRANT EXECUTE ON FUNCTION momo_cometto_private.operation(), momo_cometto_private.lock_role(uuid,uuid,bigint)
    TO momo_cometto_worker;
  IF to_regrole('momo_app') IS NOT NULL THEN
    GRANT USAGE ON SCHEMA momo_cometto_private TO momo_app;
    GRANT SELECT, INSERT, UPDATE (role_key, introduction, background_color, role_version, retired_at)
      ON public.dedicated_cometto TO momo_app;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s, %s TO momo_app', op, reg);
  END IF;

  -- Registration and the existing invoker triggers need only these columns. The
  -- member insert fires member_handle_alias_release even when no alias matches.
  FOR support IN SELECT * FROM (VALUES
    ('workspace', 'id,settings,deleted_at', NULL, 'settings'),
    ('member', 'workspace_id,id,kind,status,deleted_at,handle,display_name', 'workspace_id,id,kind,status,display_name,handle', NULL),
    ('member_handle_alias', 'workspace_id,alias_norm,member_id', NULL, NULL),
    ('workspace_membership', 'workspace_id,member_id,role', 'workspace_id,member_id,role', NULL),
    ('agent', 'workspace_id,member_id,classification,classification_status',
      'workspace_id,member_id,model,base_url,model_source,classification,classification_status,classification_source,registered_by_member_id,classified_at', NULL),
    ('agent_profile', NULL, 'workspace_id,agent_member_id,instructions,updated_by', NULL),
    ('team_agent_lifecycle', NULL, 'workspace_id,agent_member_id,state,updated_by', NULL)
  ) AS required(rel, reads, writes, edits) LOOP
    t := 'public.' || support.rel;
    EXECUTE format('REVOKE ALL ON TABLE %s FROM momo_cometto_definer', t);
    IF support.rel = 'member_handle_alias' THEN
      GRANT DELETE ON public.member_handle_alias TO momo_cometto_definer;
    END IF;
    FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE'] LOOP
      col := CASE p WHEN 'SELECT' THEN support.reads WHEN 'INSERT' THEN support.writes ELSE support.edits END;
      IF col IS NOT NULL THEN
        EXECUTE format('GRANT %s (%s) ON %s TO momo_cometto_definer',p,col,t);
      END IF;
      IF has_table_privilege(d,t,p) OR EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = t::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(d,t,a.attnum,p) IS DISTINCT FROM coalesce(a.attname = ANY(string_to_array(col,',')),false)
      ) THEN
        RAISE EXCEPTION 'cometto registration privilege drift: % %', t,p;
      END IF;
    END LOOP;
    IF has_table_privilege(d,t,'DELETE') IS DISTINCT FROM (support.rel = 'member_handle_alias')
       OR has_table_privilege(d,t,'TRIGGER,TRUNCATE,MAINTAIN') OR has_any_column_privilege(d,t,'REFERENCES') THEN
      RAISE EXCEPTION 'unexpected cometto registration privilege on %',t;
    END IF;
  END LOOP;

  -- Verify effective rights including inheritance and column-only grants, after all regrants.
  roles := array_append(roles,'public');
  FOREACH t IN ARRAY tables LOOP
    IF (SELECT relowner FROM pg_class WHERE oid = t::regclass)
       IS DISTINCT FROM (SELECT relowner FROM pg_class WHERE oid = 'public.workspace'::regclass) THEN
      RAISE EXCEPTION 'unexpected owner on %', t;
    END IF;
    FOREACH r IN ARRAY roles LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'] LOOP
        allowed := r = 'momo_app' AND t = tables[1] AND p IN ('SELECT','INSERT');
        IF has_table_privilege(r,t,p) IS DISTINCT FROM allowed THEN
          RAISE EXCEPTION 'cometto table privilege drift: % % %', r,t,p;
        END IF;
        CONTINUE WHEN p NOT IN ('SELECT','INSERT','UPDATE','REFERENCES');
        FOR col IN SELECT attname FROM pg_attribute WHERE attrelid = t::regclass AND attnum > 0 AND NOT attisdropped LOOP
          allowed := CASE
            WHEN r = 'momo_app' AND t = tables[1] THEN p IN ('SELECT','INSERT') OR (p = 'UPDATE' AND col = ANY(editable))
            WHEN r = d AND t = tables[2] THEN p = 'SELECT' OR (p = 'UPDATE' AND col = 'operation_version')
            WHEN r = d AND p = 'SELECT' THEN col IN ('workspace_id','member_id','role_version','registered_by_member_id','request_id','content_hash','retired_at')
            WHEN r = d AND p = 'INSERT' THEN col IN ('workspace_id','member_id','role_key','introduction','background_color','registered_by_member_id','request_id','content_hash')
            ELSE r = d AND p = 'UPDATE' AND col = 'role_version' END;
          IF has_column_privilege(r,t,col,p) IS DISTINCT FROM allowed THEN
            RAISE EXCEPTION 'cometto column privilege drift: % %.% %', r,t,col,p;
          END IF;
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;
  FOREACH r IN ARRAY roles LOOP
    IF has_schema_privilege(r, 'momo_cometto_private', 'USAGE') IS DISTINCT FROM (r IN (d,w,'momo_app'))
       OR has_schema_privilege(r, 'momo_cometto_private', 'CREATE') THEN
      RAISE EXCEPTION 'cometto schema privilege drift: %', r;
    END IF;
  END LOOP;
  FOREACH f IN ARRAY functions LOOP
    IF NOT EXISTS (SELECT FROM pg_proc WHERE oid = f::regprocedure AND proowner = d::regrole
        AND prosecdef = (proname <> 'registration_only') AND proconfig[1] = 'search_path=pg_catalog, pg_temp') THEN
      RAISE EXCEPTION 'unsafe cometto function %', f;
    END IF;
    FOREACH r IN ARRAY roles LOOP
      allowed := r = d OR (r = 'momo_app' AND f IN (reg,op)) OR (r = w AND f IN (op,judge));
      IF has_function_privilege(r,f,'EXECUTE') IS DISTINCT FROM allowed THEN
        RAISE EXCEPTION 'cometto execute drift: % %', r,f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END dedicated-cometto-lockdown
