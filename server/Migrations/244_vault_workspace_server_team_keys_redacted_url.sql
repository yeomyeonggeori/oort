-- 금고 상태 읽기: 공간 서버 팀 키 함수가 DB 안에서 주소를 가린 꼴로만 내보내요 (#6562).
-- =============================================================================
-- 244_vault_workspace_server_team_keys_redacted_url.sql — #6562 (ADR-0228 D5 · #6517 검수 후속)
--
-- 공간 관리자용 서버 팀 키 참조 읽기 함수 `momo_vault_private.workspace_visible_server_team_keys()`
-- (migration 212)가 `base_url`을 DB 안에서 가린 꼴(`scheme://host[:port][path]`)로만
-- 돌려주도록 강화한다. 사용자 정보(`user:pass@`) · 쿼리(`?k=v`) · 조각(`#frag`)은
-- PostgreSQL 경계를 넘기 전에 잘라내고, 비유효 주소는 fail-closed로 `'invalid url'`을
-- 돌려준다. 반환 열 5개와 타입(응답 모양)은 212와 그대로다.
--
-- 운영 DB 마이그레이션 역할 전제(#6562 Acceptance #5):
--   * 이 파일은 소유자가 `momo_vault_ref_definer`인 기존 함수를 `CREATE OR REPLACE FUNCTION`으로
--     갱신한다. PostgreSQL은 소유자(`momo_vault_ref_definer`)와 기존 ACL을 그대로 보존하지만,
--     비-슈퍼유저 마이그레이션 계정을 쓰는 운영 DB에서는 실행 역할(`current_user`)이
--     `momo_vault_ref_definer`의 멤버(PG 16+에서는 SET 가능 멤버십)여야 한다.
--     반대로 상시 런타임 역할(`momo_app`, `momo_relay`, `momo_worker`, `momo_notifier`,
--     `momo_platform_admin`)은 `momo_vault_ref_definer`의 멤버가 되면 안 된다.
--
-- `schema_v0.sql`과 기존 migration 001..241은 고치지 않는다.
-- =============================================================================

CREATE OR REPLACE FUNCTION momo_vault_private.workspace_visible_server_team_keys()
RETURNS TABLE (
  entry_kind text,
  backup_id uuid,
  hop_position integer,
  base_url text,
  updated_at_ms bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ws uuid := NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_actor uuid := NULLIF(pg_catalog.current_setting('app.requester_member_id', true), '')::uuid;
  v_row record;
  v_trimmed text;
  v_parts text[];
  v_scheme text;
  v_authority text;
  v_path text;
  v_host_port text;
  v_hp text[];
  v_host text;
  v_port text;
  v_port_num integer;
  v_redacted text;
BEGIN
  -- Allow `momo_app` (the NOBYPASSRLS API role) and database superusers (`rolsuper = true`) only.
  -- Why superusers pass (#6562 AC5):
  --   * This guard stops `NOSUPERUSER BYPASSRLS` runtime roles (`momo_relay`, `momo_worker`,
  --     `momo_notifier`, `momo_platform_admin`) from forging `app.workspace_id` /
  --     `app.requester_member_id` GUCs to read the API-only projection outside the API process.
  --   * A database superuser (`rolsuper = true`) already has unrestricted access to every table
  --     and sealed column in PostgreSQL, so denying superusers here adds no security boundary
  --     while obstructing read-only operator diagnostics (`MIGRATE_DATABASE_URL` via `psql`),
  --     migration self-checks, and isolated conformance tests. Even for superusers, the active
  --     human workspace owner/admin membership check below still runs unconditionally.
  IF session_user::text <> 'momo_app'
     AND NOT COALESCE(
       (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user::text),
       false
     ) THEN
    RAISE EXCEPTION 'workspace_visible_server_team_keys: only the API role may read this'
      USING ERRCODE = '42501';
  END IF;
  IF v_ws IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'workspace_visible_server_team_keys: workspace and human requester context required'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.member m
      JOIN public.workspace_membership wm
        ON wm.workspace_id = m.workspace_id
       AND wm.member_id = m.id
     WHERE m.workspace_id = v_ws
       AND m.id = v_actor
       AND m.kind = 'human'::public.member_kind
       AND m.status = 'active'::public.member_status
       AND m.deleted_at IS NULL
       AND wm.role IN ('owner'::public.membership_role, 'admin'::public.membership_role)
  ) THEN
    RAISE EXCEPTION 'workspace_visible_server_team_keys: active human workspace owner or admin required'
      USING ERRCODE = '42501';
  END IF;

  FOR v_row IN
    SELECT sub.entry_kind, sub.backup_id, sub.hop_position, sub.base_url, sub.updated_at_ms
      FROM (
        SELECT 'primary'::text AS entry_kind,
               NULL::uuid AS backup_id,
               0::integer AS hop_position,
               p.base_url,
               pg_catalog.floor(EXTRACT(EPOCH FROM p.updated_at) * 1000)::bigint AS updated_at_ms
          FROM public.provider_link p
         WHERE p.id
        UNION ALL
        SELECT 'backup'::text AS entry_kind,
               c.id AS backup_id,
               c.position AS hop_position,
               c.base_url,
               pg_catalog.floor(EXTRACT(EPOCH FROM c.updated_at) * 1000)::bigint AS updated_at_ms
          FROM public.provider_link_chain c
         WHERE c.enabled
      ) AS sub
     ORDER BY sub.hop_position ASC
  LOOP
    -- Redact `base_url` inside PostgreSQL to `scheme://host[:port][path]` so userinfo,
    -- query strings, and fragments never leave the database (#6562 AC2).
    -- Mirrors `momo_settings::redacted_endpoint_label` fail-closed semantics.
    v_trimmed := pg_catalog.btrim(COALESCE(v_row.base_url, ''));
    IF v_trimmed = '' THEN
      v_redacted := 'not configured';
    ELSIF v_trimmed ~ '[[:cntrl:]]' THEN
      v_redacted := 'invalid url';
    ELSE
      v_parts := pg_catalog.regexp_match(
        v_trimmed,
        '^([A-Za-z0-9+.-]+)://([^/?#]+)([^?#]*)(?:[?#].*)?$'
      );
      IF v_parts IS NULL THEN
        v_redacted := 'invalid url';
      ELSE
        v_scheme := pg_catalog.lower(v_parts[1]);
        v_authority := v_parts[2];
        v_path := COALESCE(v_parts[3], '');
        -- Drop any userinfo up to the last `@` (`rsplit_once('@')` equivalent).
        v_host_port := pg_catalog.regexp_replace(v_authority, '^.*@', '');

        -- Fail closed on any (ASCII or Unicode) whitespace left in the host or path, and on
        -- non-IPv6 content in bracketed hosts / '%' in plain hosts (#6562 review r1).
        IF v_host_port = '' OR pg_catalog.strpos(v_host_port, '@') > 0
           OR (v_host_port || v_path) ~ '[[:space:]\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]' THEN
          v_redacted := 'invalid url';
        ELSE
          IF pg_catalog.left(v_host_port, 1) = '[' THEN
            v_hp := pg_catalog.regexp_match(
              v_host_port,
              '^(\[[0-9A-Fa-f:.]+(?:%[0-9A-Za-z._~-]+)?\])(?::([0-9]+))?$'
            );
          ELSE
            v_hp := pg_catalog.regexp_match(
              v_host_port,
              '^([^:\[\]%]+)(?::([0-9]+))?$'
            );
          END IF;

          IF v_hp IS NULL
             OR (pg_catalog.left(v_host_port, 1) = '[' AND pg_catalog.strpos(v_hp[1], ':') = 0) THEN
            v_redacted := 'invalid url';
          ELSE
            v_host := pg_catalog.lower(v_hp[1]);
            v_port := v_hp[2];
            IF v_port IS NULL THEN
              v_redacted := v_scheme || '://' || v_host || v_path;
            ELSIF pg_catalog.length(v_port) > 5 THEN
              v_redacted := 'invalid url';
            ELSE
              v_port_num := v_port::integer;
              IF v_port_num < 0 OR v_port_num > 65535 THEN
                v_redacted := 'invalid url';
              ELSE
                v_redacted := v_scheme || '://' || v_host || ':' || v_port_num::text || v_path;
              END IF;
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;

    entry_kind := v_row.entry_kind;
    backup_id := v_row.backup_id;
    hop_position := v_row.hop_position;
    base_url := v_redacted;
    updated_at_ms := v_row.updated_at_ms;
    RETURN NEXT;
  END LOOP;
END
$$;

COMMENT ON FUNCTION momo_vault_private.workspace_visible_server_team_keys() IS
  'ADR-0228 D5 (#6517, #6562): workspace owner/admin read-only projection of server-configured team key references (primary + enabled backups only; base_url redacted in DB to scheme://host[:port][path] without userinfo/query/fragment; zero ciphertext/envelope/mode/updated_by columns).';

-- Fail-closed post-replace posture check: owner, SECURITY DEFINER, search_path, and ACL unchanged.
DO $$
DECLARE
  r text;
  f text := 'momo_vault_private.workspace_visible_server_team_keys()';
  sealed text[] := ARRAY['momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin'];
BEGIN
  IF NOT EXISTS (
       SELECT 1
         FROM pg_proc p
         JOIN pg_roles o ON o.oid = p.proowner
        WHERE p.oid = to_regprocedure(f)
          AND p.prosecdef
          AND p.proconfig IS NOT NULL
          AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig)
          AND o.rolname = 'momo_vault_ref_definer'
          AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin)
     ) THEN
    RAISE EXCEPTION '% posture check failed after replace (owner/definer/search_path)', f;
  END IF;

  IF has_function_privilege('public', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not execute %', f;
  END IF;

  FOREACH r IN ARRAY sealed LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF has_function_privilege(r, f, 'EXECUTE') THEN
      RAISE EXCEPTION 'role % must not execute %', r, f;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_app')
     AND NOT has_function_privilege('momo_app', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'momo_app must execute %', f;
  END IF;
END
$$;
