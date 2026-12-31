-- AI 회사마다 글쓴이가 마지막으로 고른 답을 한 줄만 남겨요 (ADR-0251 3·6절, #8177).
SET LOCAL lock_timeout = '2s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'momo_consent_definer') THEN
    CREATE ROLE momo_consent_definer NOLOGIN;
  END IF;
  ALTER ROLE momo_consent_definer NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
END $$;

-- 설치마다 꼭 한 줄이에요. 빈 시각과 읽지 못한 줄을 구분해요.
CREATE TABLE public.ai_consent_installation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  started_at timestamptz
);
INSERT INTO public.ai_consent_installation DEFAULT VALUES;

CREATE TABLE public.ai_consent (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  member_id uuid NOT NULL,
  recipient_key text NOT NULL CHECK (length(recipient_key) BETWEEN 1 AND 323 AND recipient_key <> 'local'),
  allowed boolean NOT NULL,
  notice_version integer NOT NULL CHECK (notice_version > 0),
  locale text NOT NULL CHECK (length(locale) BETWEEN 1 AND 35),
  surface text NOT NULL CHECK (surface IN ('join','inbox','composer','settings')),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, member_id, recipient_key),
  FOREIGN KEY (workspace_id, member_id)
    REFERENCES public.workspace_membership(workspace_id, member_id) ON DELETE CASCADE
);

ALTER TABLE public.ai_consent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_consent FORCE ROW LEVEL SECURITY;
-- 공간 값이 비면 다른 표를 읽기 전에 끝내요. 부른 역할의 권한만 써요.
CREATE FUNCTION public.ai_consent_active() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ws uuid := NULLIF(current_setting('app.workspace_id', true), '')::uuid;
  me uuid := NULLIF(current_setting('app.requester_member_id', true), '')::uuid;
BEGIN
  IF ws IS NULL OR me IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT FROM public.workspace_membership w JOIN public.member m
                   ON m.workspace_id = w.workspace_id AND m.id = w.member_id
                  WHERE w.workspace_id = ws AND w.member_id = me
                    AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL);
END $$;

-- 앱 역할을 표보다 나중에 만들 수도 있어요. 새 줄과 바꾼 줄에도 같은 조건을 써요.
CREATE POLICY ai_consent_mine ON public.ai_consent USING (
  workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
  AND current_user = 'momo_app'
  AND member_id = NULLIF(current_setting('app.requester_member_id', true), '')::uuid
  AND public.ai_consent_active()
);
CREATE POLICY ai_consent_judge ON public.ai_consent FOR SELECT TO momo_consent_definer
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT USAGE, CREATE ON SCHEMA public TO momo_consent_definer;
GRANT SELECT (workspace_id, id, kind, status, deleted_at) ON public.member TO momo_consent_definer;
GRANT SELECT (workspace_id, member_id) ON public.workspace_membership TO momo_consent_definer;

CREATE FUNCTION public.ai_consent_allows(uuid, uuid, text, integer) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN $1 = NULLIF(current_setting('app.workspace_id', true), '')::uuid THEN EXISTS (
    SELECT FROM public.ai_consent c JOIN public.member m
      ON m.workspace_id = c.workspace_id AND m.id = c.member_id
     WHERE c.workspace_id = $1 AND c.member_id = $2 AND c.recipient_key = $3
       AND c.notice_version = $4 AND c.allowed
       AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL
  ) ELSE false END
$$;

-- 받는 곳과 고지 판을 같은 순서로 받아요. 찬반은 읽지 않고 모두 답한 사람만 세요.
CREATE FUNCTION public.ai_consent_answered(uuid, text[], integer[]) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*) FROM public.workspace_membership w JOIN public.member m
    ON m.workspace_id = w.workspace_id AND m.id = w.member_id
   WHERE w.workspace_id = $1 AND $1 = NULLIF(current_setting('app.workspace_id', true), '')::uuid
     AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL
     AND cardinality($2) > 0
     AND NOT EXISTS (
       SELECT FROM unnest($2, $3) AS target(k, v)
        WHERE NOT EXISTS (
          SELECT FROM public.ai_consent c
           WHERE c.workspace_id = w.workspace_id AND c.member_id = w.member_id
             AND c.recipient_key = target.k AND c.notice_version = target.v))
$$;

-- 앱 서버는 시작할 때 한 번 불러요. 여러 대가 함께 떠도 처음 켠 시각은 그대로예요.
CREATE FUNCTION public.ai_consent_start(boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  started timestamptz;
BEGIN
  IF $1 THEN
    UPDATE public.ai_consent_installation SET started_at = clock_timestamp()
     WHERE singleton AND started_at IS NULL;
  END IF;
  SELECT started_at INTO STRICT started FROM public.ai_consent_installation WHERE singleton;
  RETURN started IS NOT NULL;
END $$;

-- 앱과 워커가 같은 거래에서 단계와 적용일을 읽어요. 공간이나 설치를 읽지 못하면 오류예요.
CREATE FUNCTION public.ai_consent_phase(uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  phase text;
BEGIN
  SELECT CASE
           WHEN i.started_at IS NULL THEN 'off'
           WHEN w.ai_consent_mode = 'on' AND w.ai_consent_on_at IS NULL
             AND w.created_at < i.started_at THEN 'off'
           WHEN w.ai_consent_mode = 'asking' AND w.ai_consent_on_at <= statement_timestamp() THEN 'on'
           ELSE w.ai_consent_mode
         END INTO STRICT phase
    FROM public.workspace w CROSS JOIN public.ai_consent_installation i
   WHERE w.id = $1 AND w.id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
     AND w.deleted_at IS NULL AND i.singleton;
  RETURN phase;
END $$;

ALTER FUNCTION public.ai_consent_start(boolean) OWNER TO momo_consent_definer;
ALTER FUNCTION public.ai_consent_phase(uuid) OWNER TO momo_consent_definer;
ALTER FUNCTION public.ai_consent_allows(uuid, uuid, text, integer) OWNER TO momo_consent_definer;
ALTER FUNCTION public.ai_consent_answered(uuid, text[], integer[]) OWNER TO momo_consent_definer;
REVOKE CREATE ON SCHEMA public FROM momo_consent_definer;

-- 공용 키를 읽는 기존 역할로 주소의 출처만 꺼내요. 경로와 열쇠는 돌려주지 않아요.
GRANT CREATE ON SCHEMA momo_vault_private TO momo_vault_ref_definer;
CREATE FUNCTION momo_vault_private.ai_consent_origins()
RETURNS TABLE (slot integer, origin text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT l.pos, CASE WHEN l.address !~ '[[:cntrl:]]' AND strpos(l.address, chr(92)) = 0
                     THEN lower(matched.parts[1] || '://' || matched.parts[2]) END
    FROM (
      -- 옛 키에는 표시용 정보가 없을 수 있어요. 쓸 수 없는 키도 자리는 남겨요.
      SELECT 0, CASE WHEN p.bearer_unsafe IS NOT TRUE THEN p.base_url END
        FROM public.provider_link p WHERE p.id
      UNION ALL
      SELECT c.position, c.base_url FROM public.provider_link_chain c WHERE c.enabled
    ) AS l(pos, address)
    CROSS JOIN LATERAL (
      SELECT regexp_match(btrim(l.address) COLLATE "C",
        '^(https?)://(\[[0-9A-Fa-f:.]+\](?::[0-9]{1,5})?|[a-z0-9._-]+(?::[0-9]{1,5})?)(?:[/?#]|$)', 'i')
    ) AS matched(parts)
   WHERE public.ai_consent_active()
$$;
ALTER FUNCTION momo_vault_private.ai_consent_origins() OWNER TO momo_vault_ref_definer;
REVOKE CREATE ON SCHEMA momo_vault_private FROM momo_vault_ref_definer;

-- BEGIN ai-consent-lockdown (#8177, ADR-0251 3절). 역할을 다시 만들어도 본인과 판정 함수만 읽어요.
DO $$
DECLARE
  boot text := 'public.ai_consent_start(boolean)';
  phase text := 'public.ai_consent_phase(uuid)';
  judge text := 'public.ai_consent_allows(uuid,uuid,text,integer)';
  tally text := 'public.ai_consent_answered(uuid,text[],integer[])';
  origins text := 'momo_vault_private.ai_consent_origins()';
  active_person text := 'public.ai_consent_active()';
  f text;
  r text;
  may boolean;
BEGIN
  IF to_regclass('public.ai_consent') IS NULL THEN
    RETURN;
  END IF;
  REVOKE ALL ON TABLE public.ai_consent, public.ai_consent_installation FROM PUBLIC;
  REVOKE ALL ON TABLE public.ai_consent_installation FROM momo_consent_definer;
  GRANT SELECT, UPDATE (started_at) ON public.ai_consent_installation TO momo_consent_definer;
  REVOKE ALL ON FUNCTION public.ai_consent_active() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION public.ai_consent_active() TO momo_consent_definer;
  REVOKE ALL ON FUNCTION momo_vault_private.ai_consent_origins() FROM PUBLIC;
  FOREACH f IN ARRAY ARRAY[boot, phase, judge, tally] LOOP
    IF NOT EXISTS (SELECT FROM pg_proc p JOIN pg_roles o ON p.proowner = o.oid
                    WHERE p.oid = to_regprocedure(f) AND p.prosecdef AND o.rolname = 'momo_consent_definer'
                      AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)) THEN
      RAISE EXCEPTION '% 함수의 주인과 권한을 확인해 주세요', f;
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
  REVOKE ALL ON TABLE public.ai_consent FROM momo_consent_definer;
  GRANT SELECT (workspace_id, member_id, recipient_key, allowed, notice_version)
    ON public.ai_consent TO momo_consent_definer;
  FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname, 'momo_') OR rolname = 'mem_definer' LOOP
    CONTINUE WHEN r = 'momo_consent_definer';
    IF pg_has_role(r, 'momo_consent_definer', 'MEMBER') THEN
      RAISE EXCEPTION '% 역할은 판정 함수의 주인이 될 수 없어요', r;
    END IF;
    -- 표 권한을 모두 거두면 그 표의 열 권한도 함께 거둬요.
    EXECUTE format('REVOKE ALL ON TABLE public.ai_consent, public.ai_consent_installation FROM %I', r);
    IF has_any_column_privilege(r, 'public.ai_consent_installation', 'SELECT, INSERT, UPDATE, REFERENCES')
       OR has_table_privilege(r, 'public.ai_consent_installation', 'DELETE, TRUNCATE, TRIGGER') THEN
      RAISE EXCEPTION '% 역할은 설치 시각 표를 직접 쓸 수 없어요', r;
    END IF;
    IF r = 'momo_app' THEN
      GRANT SELECT, INSERT, UPDATE (allowed, notice_version, locale, surface, decided_at)
        ON public.ai_consent TO momo_app;
    END IF;
    IF has_table_privilege(r, 'public.ai_consent', 'UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege(r, 'public.ai_consent', 'REFERENCES')
       OR has_column_privilege(r, 'public.ai_consent', 'member_id', 'UPDATE')
       OR has_any_column_privilege(r, 'public.ai_consent', 'SELECT, INSERT, UPDATE') IS DISTINCT FROM (r = 'momo_app') THEN
      RAISE EXCEPTION '% 역할의 허락 표 권한을 확인해 주세요', r;
    END IF;
    FOREACH f IN ARRAY ARRAY[boot, phase, judge, tally, origins, active_person] LOOP
      CONTINUE WHEN f = origins AND r = 'momo_vault_ref_definer';
      may := r = 'momo_app' OR (f = active_person AND r = 'momo_vault_ref_definer')
          OR (f IN (judge, phase) AND r IN ('momo_worker', 'momo_helper_read', 'mem_definer'));
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
      IF may THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', f, r);
      END IF;
      IF has_function_privilege(r, f, 'EXECUTE') IS DISTINCT FROM may THEN
        RAISE EXCEPTION '% 역할의 % 실행 권한을 확인해 주세요', r, f;
      END IF;
    END LOOP;
  END LOOP;
END $$;
-- END ai-consent-lockdown

-- 실제로 켠 뒤에는 되돌리지 않아요. 설치 전 기본값으로만 켜진 공간은 적용일을 정할 수 있어요.
CREATE FUNCTION public.ai_consent_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (OLD.ai_consent_mode <> 'off' AND NEW.ai_consent_mode = 'off')
     OR (OLD.ai_consent_on_at IS NOT NULL
          AND (NEW.ai_consent_on_at IS NULL OR NEW.ai_consent_on_at > OLD.ai_consent_on_at))
     OR (OLD.ai_consent_mode = 'on' AND (
          NEW.created_at IS DISTINCT FROM OLD.created_at
          OR (NEW.ai_consent_mode = 'asking'
              AND (OLD.ai_consent_on_at IS NOT NULL OR public.ai_consent_phase(OLD.id) <> 'off')))) THEN
    RAISE EXCEPTION '허락 적용을 되돌릴 수 없어요' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.ai_consent_guard() FROM PUBLIC;

-- 가장 센 잠금은 끝에만 잡아요. 고정 기본값으로 표를 다시 쓰지 않고 기존 줄 검사는 건너뛰어요.
-- 이미 있는 공간은 off예요. 옛 서버가 이 칸을 비워 두고 만드는 새 공간도 on으로 시작해요.
ALTER TABLE public.workspace
  ADD COLUMN ai_consent_mode text NOT NULL DEFAULT 'off',
  ADD COLUMN ai_consent_on_at timestamptz,
  ADD CONSTRAINT workspace_ai_consent_step CHECK (
    (ai_consent_mode = 'off' AND ai_consent_on_at IS NULL)
    OR (ai_consent_mode = 'asking' AND ai_consent_on_at IS NOT NULL)
    OR ai_consent_mode = 'on'
  ) NOT VALID;
ALTER TABLE public.workspace ALTER COLUMN ai_consent_mode SET DEFAULT 'on';

GRANT SELECT (id, created_at, deleted_at, ai_consent_mode, ai_consent_on_at)
  ON public.workspace TO momo_consent_definer;
CREATE TRIGGER ai_consent_guard BEFORE UPDATE OF ai_consent_mode, ai_consent_on_at, created_at
  ON public.workspace FOR EACH ROW EXECUTE FUNCTION public.ai_consent_guard();
