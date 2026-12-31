-- #8091 ADR-0250 D1, D4, D9–11. Only the owner's live inventory and stop receipts.
-- The host identity index scans work_host once. The four new relations start empty.
ALTER TABLE project ADD COLUMN personal_owner_id uuid,
  ADD CONSTRAINT project_personal_creator CHECK (personal_owner_id = created_by_member_id),
  ADD FOREIGN KEY (workspace_id, personal_owner_id) REFERENCES member (workspace_id, id);

-- Personal at creation only. A team project can already have seats, channels and work.
CREATE FUNCTION project_personal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'project' THEN
    IF OLD.personal_owner_id IS DISTINCT FROM NEW.personal_owner_id THEN
      RAISE EXCEPTION 'project ownership is fixed' USING ERRCODE='23514';
    END IF;
  ELSE
    SELECT personal_owner_id INTO owner_id FROM project
      WHERE workspace_id=NEW.workspace_id AND id=NEW.project_id;
    IF owner_id IS NOT NULL THEN
      IF TG_TABLE_NAME = 'project_channel' THEN
        RAISE EXCEPTION 'personal project has no channels' USING ERRCODE='23514';
      ELSIF NEW.member_id <> owner_id THEN
        RAISE EXCEPTION 'personal project has one member' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER personal_owner_fixed BEFORE UPDATE OF personal_owner_id ON project
  FOR EACH ROW EXECUTE FUNCTION project_personal_guard();
CREATE TRIGGER personal_member BEFORE INSERT OR UPDATE ON project_member
  FOR EACH ROW EXECUTE FUNCTION project_personal_guard();
CREATE TRIGGER personal_channel BEFORE INSERT OR UPDATE ON project_channel
  FOR EACH ROW EXECUTE FUNCTION project_personal_guard();

CREATE TABLE project_group (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  member_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT uuidv7(),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80 AND name !~ '[[:cntrl:]]'),
  collapsed boolean NOT NULL DEFAULT false,
  position integer NOT NULL CHECK (position >= 0),
  -- Only request identifiers. Retrying an old edit must not undo a newer edit.
  request_ids uuid[] NOT NULL CHECK (cardinality(request_ids) BETWEEN 1 AND 4096),
  PRIMARY KEY (workspace_id, member_id, id),
  FOREIGN KEY (workspace_id, member_id) REFERENCES member(workspace_id, id)
);
CREATE TABLE project_group_entry (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  member_id uuid NOT NULL,
  project_id uuid NOT NULL,
  group_id uuid, -- NULL removes the project from the group without granting DELETE.
  position integer NOT NULL CHECK (position >= 0),
  PRIMARY KEY (workspace_id, member_id, project_id),
  FOREIGN KEY (workspace_id, member_id, group_id) REFERENCES project_group(workspace_id, member_id, id),
  FOREIGN KEY (workspace_id, project_id, member_id) REFERENCES project_member(workspace_id, project_id, member_id)
);

ALTER TABLE work_host ADD CONSTRAINT work_host_ws_owner_uk UNIQUE (workspace_id, id, owner_member_id);
CREATE TABLE project_pane (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  project_id uuid,
  owner_id uuid NOT NULL,
  host_id uuid NOT NULL,
  generation uuid NOT NULL,
  tool text NOT NULL CHECK (tool IN ('claude_code','codex','shell')),
  label text,
  host_alias text,
  state text NOT NULL DEFAULT 'running' CHECK (state IN ('running','stopping','ended','withdrawn')),
  activity text CHECK (activity IN ('working','needs_input','done','failed')),
  -- The pending broadcast can be replaced until its one-second window closes.
  activity_outbox_id bigint,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  withdrawn_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, id, generation, owner_id),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES member(workspace_id, id),
  FOREIGN KEY (workspace_id, project_id, owner_id) REFERENCES project_member(workspace_id, project_id, member_id),
  FOREIGN KEY (workspace_id, host_id, owner_id) REFERENCES work_host(workspace_id, id, owner_member_id),
  CHECK ((state = 'withdrawn') = (withdrawn_at IS NOT NULL)),
  CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
  CHECK (CASE WHEN ended_at IS NULL AND withdrawn_at IS NULL THEN
           label IS NOT NULL AND char_length(btrim(label)) BETWEEN 1 AND 80 AND label !~ '[[:cntrl:]]'
           AND host_alias IS NOT NULL AND char_length(btrim(host_alias)) BETWEEN 1 AND 40
           AND host_alias !~ '[[:cntrl:]]'
         ELSE label IS NULL AND host_alias IS NULL AND activity IS NULL AND activity_outbox_id IS NULL END)
);
CREATE INDEX project_pane_owner_live ON project_pane(workspace_id,owner_id,started_at DESC,id)
  WHERE ended_at IS NULL AND withdrawn_at IS NULL;

CREATE FUNCTION project_pane_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.workspace_id,OLD.id,OLD.project_id,OLD.owner_id,OLD.host_id,OLD.generation,OLD.tool,OLD.started_at)
     IS DISTINCT FROM
     (NEW.workspace_id,NEW.id,NEW.project_id,NEW.owner_id,NEW.host_id,NEW.generation,NEW.tool,NEW.started_at)
     OR OLD.ended_at IS NOT NULL OR OLD.withdrawn_at IS NOT NULL THEN
    RAISE EXCEPTION 'pane identity and closed runs are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fixed_pane BEFORE UPDATE ON project_pane
  FOR EACH ROW EXECUTE FUNCTION project_pane_fixed();

CREATE TABLE pane_stop (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  pane_id uuid NOT NULL,
  generation uuid NOT NULL,
  owner_id uuid NOT NULL,
  nonce uuid NOT NULL,
  client_request_id uuid NOT NULL,
  -- Another tap during the same stop must not start a second stop on retry.
  other_request_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(other_request_ids) <= 64),
  signature jsonb,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  outcome text CHECK (outcome IN ('ended','running','expired','withdrawn')),
  PRIMARY KEY (workspace_id, nonce),
  UNIQUE (workspace_id, owner_id, client_request_id),
  FOREIGN KEY (workspace_id, pane_id, generation, owner_id)
    REFERENCES project_pane(workspace_id, id, generation, owner_id),
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '30 seconds')
);
CREATE UNIQUE INDEX pane_stop_in_flight ON pane_stop(workspace_id,pane_id) WHERE outcome IS NULL;

-- Do not bring an old run (or an undelivered command) back on rejoining.
-- Withdrawal is not a claim that the process exited.
CREATE FUNCTION withdraw_project_panes() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE who uuid; project_key uuid; host_key uuid;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'project_member' THEN who := OLD.member_id; project_key := OLD.project_id;
    WHEN 'member' THEN who := OLD.id;
    WHEN 'work_host' THEN who := OLD.owner_member_id; host_key := OLD.id;
    ELSE who := OLD.member_id;
  END CASE;
  WITH withdrawn AS (
    UPDATE project_pane SET state='withdrawn',withdrawn_at=clock_timestamp(),version=version+1,
      label=NULL,host_alias=NULL,activity=NULL,activity_outbox_id=NULL
    WHERE workspace_id=OLD.workspace_id AND owner_id=who AND withdrawn_at IS NULL AND ended_at IS NULL
      AND (project_key IS NULL OR project_id=project_key) AND (host_key IS NULL OR host_id=host_key)
    RETURNING workspace_id,id
  )
  UPDATE pane_stop s SET outcome='withdrawn' FROM withdrawn w
    WHERE s.workspace_id=w.workspace_id AND s.pane_id=w.id AND s.outcome IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER withdraw_on_project_leave AFTER UPDATE OF left_at ON project_member
  FOR EACH ROW WHEN (NEW.left_at IS NOT NULL) EXECUTE FUNCTION withdraw_project_panes();
CREATE TRIGGER withdraw_on_guest AFTER UPDATE OF role ON workspace_membership
  FOR EACH ROW WHEN (NEW.role = 'guest') EXECUTE FUNCTION withdraw_project_panes();
CREATE TRIGGER withdraw_on_leave AFTER DELETE ON workspace_membership
  FOR EACH ROW EXECUTE FUNCTION withdraw_project_panes();
CREATE TRIGGER withdraw_on_suspend AFTER UPDATE OF status,deleted_at ON member
  FOR EACH ROW WHEN (NEW.status <> 'active' OR NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION withdraw_project_panes();
CREATE TRIGGER withdraw_on_revoke AFTER UPDATE OF revoked_at ON work_host
  FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL AND NEW.scope = 'member') EXECUTE FUNCTION withdraw_project_panes();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_group','project_group_entry','project_pane','pane_stop'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format($f$CREATE POLICY ws_isolation ON %I
      USING (workspace_id = current_setting('app.workspace_id', true)::uuid)
      WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid)$f$,t);
  END LOOP;
END $$;

-- BEGIN project-pane-lockdown (#8091, ADR-0250 D10). Only the API may use these tables.
DO $$
DECLARE
  t text;
  r text;
  p text;
  allowed text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['pane_stop', 'project_group', 'project_group_entry', 'project_pane'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY[
      'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
      'momo_memory', 'momo_cometto_worker', 'momo_key_ledger_worker', 'momo_workspace_key_worker'
    ] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      allowed := CASE
        WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
        ELSE ARRAY[]::text[]
      END;
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF cardinality(allowed) > 0 THEN
        EXECUTE format('GRANT %s ON TABLE public.%I TO %I', array_to_string(allowed, ', '), t, r);
      END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) IS DISTINCT FROM (p = ANY (allowed)) THEN
          RAISE EXCEPTION 'role % must % % on %',
            r, CASE WHEN p = ANY (allowed) THEN 'hold' ELSE 'not hold' END, p, t;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
-- END project-pane-lockdown
