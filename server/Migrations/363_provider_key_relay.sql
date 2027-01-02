-- 팀 AI 키 여럿을 한 목록으로 이어 써요 (#8099, ADR-0135 증보 2027-01-02 KR).
-- 키 · 봉투 · 주소 · 회사가 쓴 글은 담지 않아요. 키 번호(provider_link.credential_id 또는 provider_link_chain.id)가
-- 바뀌면 옛 줄은 아무 키에도 걸리지 않아요. 옛 키의 늦은 실패가 새 키를 막지 못하게 하려는 것이에요.
-- 되돌릴 때: OORT_KEY_RELAY_ENABLED를 빼면 아무도 읽지 않아요. 표와 칸은 그대로 둬요.
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.provider_key_state (
  key_id            uuid PRIMARY KEY,
  sort_order        integer CHECK (sort_order >= 0),
  -- 첫 자리(provider_link)의 키예요. 차례 함수의 주인은 provider_link의 키 번호를 읽을 수 없어 이 칸으로 찾아요.
  is_head           boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'unknown'
                    CHECK (status IN ('ok', 'rejected', 'no_credit', 'unknown')),
  reason            text CHECK (reason ~ '^[a-z_]{1,32}$'),
  since_at          timestamptz,
  retry_at          timestamptz,
  models            text[] NOT NULL DEFAULT '{}' CHECK (cardinality(models) <= 500),
  models_partial    boolean NOT NULL DEFAULT true,
  models_read_at    timestamptz,
  models_claimed_at timestamptz,
  CONSTRAINT provider_key_state_retry_ck
    CHECK ((retry_at IS NOT NULL) = (status IN ('rejected', 'no_credit')))
);

CREATE UNIQUE INDEX provider_key_state_head_uk ON public.provider_key_state (is_head) WHERE is_head;

-- 회사마다 모델 이름을 처음 본 때예요. baseline은 그 키에서 처음 읽은 목록에 이미 있던 이름이라 새것이 아니에요.
CREATE TABLE public.provider_model_seen (
  company       text NOT NULL CHECK (length(company) BETWEEN 1 AND 300),
  model_id      text NOT NULL CHECK (model_id ~ '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,63}$'),
  baseline      boolean NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company, model_id)
);

-- provider_link(039)와 같은 설치 표예요. 공간이 없고, 운영자의 거래와 워커만 닿아요.
ALTER TABLE public.provider_key_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_key_state FORCE ROW LEVEL SECURITY;
ALTER TABLE public.provider_model_seen ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_model_seen FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_key_state_operator ON public.provider_key_state
  USING (current_setting('app.provider_link_admin', true) = 'on')
  WITH CHECK (current_setting('app.provider_link_admin', true) = 'on');
CREATE POLICY provider_model_seen_operator ON public.provider_model_seen
  USING (current_setting('app.provider_link_admin', true) = 'on')
  WITH CHECK (current_setting('app.provider_link_admin', true) = 'on');
CREATE POLICY provider_key_state_order ON public.provider_key_state FOR SELECT TO momo_vault_ref_definer
  USING (true);

CREATE POLICY provider_model_seen_names ON public.provider_model_seen FOR SELECT TO momo_vault_ref_definer
  USING (true);

-- 「고른 모델로만 답하기」
ALTER TABLE public.agent ADD COLUMN model_only boolean NOT NULL DEFAULT false;

-- 받는 회사를 말하는 곳이 쓰는 차례예요. 주소의 출처와 차례만 돌려주고, 활성 멤버의 요청 안에서만 답해요.
GRANT CREATE ON SCHEMA momo_vault_private TO momo_vault_ref_definer;
GRANT USAGE ON SCHEMA momo_vault_private TO momo_vault_ref_definer;
GRANT SELECT (key_id, sort_order, is_head, models, models_partial, models_read_at)
  ON public.provider_key_state TO momo_vault_ref_definer;
GRANT SELECT (model_id) ON public.provider_model_seen TO momo_vault_ref_definer;
GRANT SELECT (workspace_id) ON public.workspace_provider_link TO momo_vault_ref_definer;
CREATE FUNCTION momo_vault_private.provider_key_order()
RETURNS TABLE (slot integer, origin text, sort_order integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.slot, o.origin, s.sort_order
    FROM momo_vault_private.ai_consent_origins() o
    LEFT JOIN public.provider_link_chain c ON c.position = o.slot AND c.enabled
    LEFT JOIN public.provider_key_state s ON CASE WHEN o.slot = 0 THEN s.is_head ELSE s.key_id = c.id END
   WHERE o.origin IS NOT NULL
$$;
ALTER FUNCTION momo_vault_private.provider_key_order() OWNER TO momo_vault_ref_definer;

-- 공간이 모델을 좁히지 않았을 때 에이전트가 고를 수 있는 이름이에요(KR10). listed는 지금 쓰는 키의 온전한 목록에 있는 이름이고,
-- 나머지는 전에 본 이름이에요. 이미 고른 모델이 목록에서 사라져도 그대로 두려고 함께 돌려줘요. 어느 키의 것인지는 말하지 않아요.
-- 워커는 금고 스키마에 닿지 않아서 여기에 둬요.
GRANT CREATE ON SCHEMA public TO momo_vault_ref_definer;
CREATE FUNCTION public.team_key_models()
RETURNS TABLE (model text, listed boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT name, bool_or(live)
    FROM (
      SELECT unnest(s.models), true
        FROM public.provider_key_state s
       WHERE s.models_read_at IS NOT NULL AND NOT s.models_partial
         AND (s.is_head OR EXISTS (SELECT FROM public.provider_link_chain c WHERE c.id = s.key_id AND c.enabled))
      UNION ALL
      SELECT model_id, false FROM public.provider_model_seen
    ) AS names(name, live)
   -- 제 팀 키를 둔 공간은 설치의 키로 답하지 않아요. 행 보안이 이 공간의 줄만 보여 줘요.
   WHERE NOT EXISTS (SELECT FROM public.workspace_provider_link w
                      WHERE w.workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
   GROUP BY name ORDER BY name
$$;
ALTER FUNCTION public.team_key_models() OWNER TO momo_vault_ref_definer;
REVOKE CREATE ON SCHEMA public FROM momo_vault_ref_definer;
REVOKE CREATE ON SCHEMA momo_vault_private FROM momo_vault_ref_definer;

-- BEGIN provider-key-state-lockdown (#8099, ADR-0135 증보 2027-01-02 KR). Identical in 363_provider_key_relay.sql,
-- bootstrap_roles.sql and bootstrap_runtime_roles.sql; a test compares the text between the markers.
-- 키의 차례 · 상태 · 모델 이름만 있어요. 앱 서버와 워커만 쓰고, 함수의 주인은 차례와 모델 이름만 읽어요.
DO $$
DECLARE
  t text;
  r text;
  p text;
  may boolean;
BEGIN
  IF to_regclass('public.provider_key_state') IS NULL OR to_regclass('public.provider_model_seen') IS NULL THEN
    RETURN;
  END IF;
  FOREACH t IN ARRAY ARRAY['provider_key_state', 'provider_model_seen'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin', 'momo_helper_read',
       'momo_memory', 'momo_key_ledger_worker', 'momo_workspace_key_worker', 'mem_definer') LOOP
      may := r IN ('momo_app', 'momo_worker');
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      IF may THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I', t, r);
      END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p)
           IS DISTINCT FROM (may AND p IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) THEN
          RAISE EXCEPTION 'unexpected % on % for %', p, t, r;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'momo_vault_ref_definer') THEN
    REVOKE ALL ON TABLE public.provider_key_state, public.provider_model_seen FROM momo_vault_ref_definer;
    GRANT SELECT (key_id, sort_order, is_head, models, models_partial, models_read_at)
      ON public.provider_key_state TO momo_vault_ref_definer;
    GRANT SELECT (model_id) ON public.provider_model_seen TO momo_vault_ref_definer;
    -- 공간이 제 팀 키를 두었는지만 봐요.
    GRANT SELECT (workspace_id) ON public.workspace_provider_link TO momo_vault_ref_definer;
    -- 차례 함수는 같은 스키마의 주소 함수를 불러요.
    GRANT USAGE ON SCHEMA momo_vault_private TO momo_vault_ref_definer;
  END IF;
  IF to_regprocedure('momo_vault_private.provider_key_order()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION momo_vault_private.provider_key_order() FROM PUBLIC;
    FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname, 'momo_') OR rolname = 'mem_definer' LOOP
      CONTINUE WHEN r = 'momo_vault_ref_definer';
      EXECUTE format('REVOKE ALL ON FUNCTION momo_vault_private.provider_key_order() FROM %I', r);
      IF r = 'momo_app' THEN
        GRANT EXECUTE ON FUNCTION momo_vault_private.provider_key_order() TO momo_app;
      END IF;
      IF has_function_privilege(r, 'momo_vault_private.provider_key_order()', 'EXECUTE')
         IS DISTINCT FROM (r = 'momo_app') THEN
        RAISE EXCEPTION 'unexpected EXECUTE on provider_key_order() for %', r;
      END IF;
    END LOOP;
  END IF;
  IF to_regprocedure('public.team_key_models()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.team_key_models() FROM PUBLIC;
    FOR r IN SELECT rolname FROM pg_roles WHERE starts_with(rolname, 'momo_') OR rolname = 'mem_definer' LOOP
      CONTINUE WHEN r = 'momo_vault_ref_definer';
      may := r IN ('momo_app', 'momo_worker');
      EXECUTE format('REVOKE ALL ON FUNCTION public.team_key_models() FROM %I', r);
      IF may THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.team_key_models() TO %I', r);
      END IF;
      IF has_function_privilege(r, 'public.team_key_models()', 'EXECUTE') IS DISTINCT FROM may THEN
        RAISE EXCEPTION 'unexpected EXECUTE on team_key_models() for %', r;
      END IF;
    END LOOP;
  END IF;
END $$;
-- END provider-key-state-lockdown
