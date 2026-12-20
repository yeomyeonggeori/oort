-- =============================================================================
-- 203_group_dm.sql — #6454 (그1) / ADR-0221 D1~D5 · D8 · D11 · D14
--
-- 그룹 DM 만들기 본체와 DB 불변식을 세운다.
--   1) channel.client_request_id · channel.request_fingerprint (nullable) +
--      형식/짝 CHECK + workspace_id를 포함한 부분 유일 인덱스 (D2)
--   2) dm_is_group(public.channel) — SECURITY INVOKER (D1, 활성 2명 방에서 기억 제외 판정과 일치)
--   3) dm_active_member_count(uuid, uuid) — SECURITY INVOKER, 단일 인원 계산 (D4)
--   4) guard_dm_member_cap() + membership_dm_member_cap_trg — BEFORE INSERT OR UPDATE
--      (channel_seq FOR UPDATE 먼저 잠그고 10명 상한 강제, D4)
--   5) 정확히 둘인지(count = 2)로 1:1을 가리던 기존 비기억 함수 정렬:
--      - hosted_connection_channel_ids_before_dm_admission (091/156)
--      - dm_agent_message_visible · dm_agent_can_speak (156)
--      (팀 기억 함수는 #6364/#6397의 199·201·202를 그대로 보존하고 덮지 않는다.)
--   6) 기존 10명 초과 DM 수 · 배포 시 숨겨지는 빈 그룹 DM 수 진단 NOTICE (소급 변경 없음, 기대값 0, D4·D8)
--
-- 새 테넌트 표 · 새 ENUM 값 · RLS 정책 변경 없음. schema_v0.sql과 기존 migration 무접촉.
-- =============================================================================

-- ---- 1) channel: 그룹 DM 요청 id · 지문(nullable) + 부분 유일 인덱스 (D2) ----
ALTER TABLE public.channel
  ADD COLUMN client_request_id text,
  ADD COLUMN request_fingerprint text;

ALTER TABLE public.channel
  ADD CONSTRAINT channel_client_request_id_format_ck
    CHECK (
      client_request_id IS NULL
      OR (
        pg_catalog.char_length(client_request_id) BETWEEN 1 AND 128
        AND client_request_id ~ '^[A-Za-z0-9_-]+$'
      )
    ),
  ADD CONSTRAINT channel_client_request_pair_ck
    CHECK ((client_request_id IS NULL) = (request_fingerprint IS NULL));

COMMENT ON COLUMN public.channel.client_request_id IS
  'ADR-0221 D2 (#6454): caller-supplied retry key (1-128 chars [A-Za-z0-9_-]) for group DM creation. NULL for public/private/1:1 channels.';
COMMENT ON COLUMN public.channel.request_fingerprint IS
  'ADR-0221 D2 (#6454): SHA-256 hex digest of sorted recipient ids + D3-normalized name, paired with client_request_id to reject divergent replays with 409.';

CREATE UNIQUE INDEX channel_group_dm_client_req_uniq
  ON public.channel (workspace_id, created_by, client_request_id)
  WHERE kind = 'dm'::public.channel_kind
    AND created_by IS NOT NULL
    AND client_request_id IS NOT NULL;

-- ---- 2) dm_is_group(public.channel) — SECURITY INVOKER (D1) ------------------
-- 그룹 DM은 kind='dm'이면서 dm_key가 group:/admitted:로 시작하거나,
-- 누적 membership이 3명 이상(활성 3명 이상과 3명에서 2명으로 줄어든 미접두사 방 포함)인 방이다.
-- 활성 멤버가 2명인 방에서는 팀 기억 제외 판정(199·201)과 같은 방을 같게 본다.
CREATE OR REPLACE FUNCTION public.dm_is_group(p_channel public.channel)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT p_channel.kind = 'dm'::public.channel_kind
     AND (
       p_channel.dm_key LIKE 'group:%'
       OR p_channel.dm_key LIKE 'admitted:%'
       OR (
         SELECT pg_catalog.count(*)
           FROM public.membership x
          WHERE x.workspace_id = p_channel.workspace_id
            AND x.channel_id = p_channel.id
       ) >= 3
     )
$$;

COMMENT ON FUNCTION public.dm_is_group(public.channel) IS
  'ADR-0221 D1: true iff a channel is a group DM (kind=dm and group:/admitted: dm_key prefix or >=3 cumulative memberships; agrees with team-memory exclusion on channels with 2 active members). SECURITY INVOKER with explicit workspace_id.';

-- ---- 3) dm_active_member_count(uuid, uuid) — 단일 활성 인원 계산 (D4) --------
-- VOLATILE so BEFORE ROW triggers in multi-row INSERTs always take a fresh
-- command-counter snapshot and observe earlier rows inserted by the same statement.
CREATE OR REPLACE FUNCTION public.dm_active_member_count(
  p_workspace_id uuid,
  p_channel_id uuid
)
RETURNS bigint
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT pg_catalog.count(*)::bigint
    FROM public.membership m
   WHERE m.workspace_id = p_workspace_id
     AND m.channel_id = p_channel_id
     AND m.left_at IS NULL
$$;

COMMENT ON FUNCTION public.dm_active_member_count(uuid, uuid) IS
  'ADR-0221 D4 (#6454): single definition of active DM seat count (membership.left_at IS NULL, humans + agents, including suspended seats). SECURITY INVOKER, VOLATILE for intra-statement visibility.';

-- ---- 4) 10명 상한 BEFORE ROW 트리거 (D4) -------------------------------------
CREATE OR REPLACE FUNCTION public.guard_dm_member_cap()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.left_at IS NOT NULL THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.left_at IS NOT NULL THEN
      RETURN NEW;
    END IF;
    IF OLD.left_at IS NULL
       AND OLD.channel_id = NEW.channel_id
       AND OLD.workspace_id = NEW.workspace_id THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.channel c
     WHERE c.workspace_id = NEW.workspace_id
       AND c.id = NEW.channel_id
       AND c.kind = 'dm'::public.channel_kind
  ) THEN
    RETURN NEW;
  END IF;

  -- Lock channel_seq first when visible (same order as send / admission / leave:
  -- channel_seq -> membership). When a single-statement CTE creates the channel
  -- and its memberships together, channel_seq may not be visible yet; continue
  -- without locking so intra-statement rows are still counted one by one.
  PERFORM 1
     FROM public.channel_seq cs
    WHERE cs.workspace_id = NEW.workspace_id
      AND cs.channel_id = NEW.channel_id
      FOR UPDATE;

  -- An UPSERT targeting an already-active seat does not increase the active count
  -- (a plain duplicate INSERT still fails membership_uniq immediately afterwards).
  IF TG_OP = 'INSERT' AND EXISTS (
    SELECT 1
      FROM public.membership m
     WHERE m.workspace_id = NEW.workspace_id
       AND m.channel_id = NEW.channel_id
       AND m.member_id = NEW.member_id
       AND m.left_at IS NULL
  ) THEN
    RETURN NEW;
  END IF;

  IF public.dm_active_member_count(NEW.workspace_id, NEW.channel_id) >= 10 THEN
    RAISE EXCEPTION 'dm active member limit exceeded (max 10)'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;

COMMENT ON FUNCTION public.guard_dm_member_cap() IS
  'ADR-0221 D4 (#6454): BEFORE INSERT OR UPDATE ON membership — locks channel_seq FOR UPDATE when visible and enforces max 10 active participants on kind=dm channels. SECURITY INVOKER.';

CREATE TRIGGER membership_dm_member_cap_trg
  BEFORE INSERT OR UPDATE ON public.membership
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_dm_member_cap();

-- ---- 5) 기존 count=2 1:1 판정 정렬 (ADR-0221 두 명 가정 표) ------------------
-- 5a. hosted 1:1 분기 (091_hosted_dm_approval.sql -> 156에서 이름 변경)
--     줄어든 그룹 DM(사람 1 + 호스티드 에이전트 1)은 1:1이 아니므로 제외한다.
--     동의된 연결은 156의 hosted_connection_channel_ids 둘째 UNION 분기(dm_agent_admission)가 맡는다.
CREATE OR REPLACE FUNCTION public.hosted_connection_channel_ids_before_dm_admission(
  p_workspace_id uuid,
  p_connection_id uuid
)
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(pg_catalog.array_agg(DISTINCT covered.channel_id), '{}'::uuid[])
    FROM (
      SELECT unnest(hc.approved_channel_ids) AS channel_id
        FROM public.hosted_agent_connection hc
       WHERE hc.workspace_id = p_workspace_id AND hc.id = p_connection_id
      UNION
      SELECT c.id
        FROM public.hosted_agent_connection hc
        JOIN public.agent a
          ON a.workspace_id = hc.workspace_id AND a.member_id = hc.agent_member_id
        JOIN public.member o
          ON o.workspace_id = hc.workspace_id AND o.id = a.owner_human_id
         AND o.kind = 'human' AND o.status = 'active' AND o.deleted_at IS NULL
        JOIN public.membership am
          ON am.workspace_id = hc.workspace_id AND am.member_id = hc.agent_member_id
         AND am.left_at IS NULL
        JOIN public.channel c
          ON c.workspace_id = hc.workspace_id AND c.id = am.channel_id
         AND c.kind = 'dm' AND c.archived_at IS NULL
        JOIN public.membership pm
          ON pm.workspace_id = hc.workspace_id AND pm.channel_id = c.id
         AND pm.member_id <> hc.agent_member_id AND pm.left_at IS NULL
        JOIN public.member p
          ON p.workspace_id = hc.workspace_id AND p.id = pm.member_id
         AND p.kind = 'human' AND p.status = 'active' AND p.deleted_at IS NULL
       WHERE hc.workspace_id = p_workspace_id AND hc.id = p_connection_id
         AND hc.confirmed_by = a.owner_human_id
         AND NOT public.dm_is_group(c)
         AND (SELECT pg_catalog.count(*) FROM public.membership x
               WHERE x.workspace_id = hc.workspace_id AND x.channel_id = c.id
                 AND x.left_at IS NULL) = 2
         AND (
               pm.member_id = a.owner_human_id
            OR (a.invocation_scope <> 'owner_only'
                AND c.id = ANY(hc.approved_dm_channel_ids))
         )
    ) covered
$$;

-- 5b. DM 에이전트 글 보임 (156_dm_agent_admission.sql)
--     dm_agent_admission 행이 없는 1:1 예외는 dm_is_group이 거짓일 때만 통과한다.
CREATE OR REPLACE FUNCTION public.dm_agent_message_visible(
  p_ws uuid,
  p_channel uuid,
  p_agent uuid,
  p_message uuid,
  p_created timestamptz,
  p_seq bigint
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
    SELECT NOT EXISTS (
        SELECT 1 FROM public.channel c
         WHERE c.workspace_id = p_ws AND c.id = p_channel AND c.kind = 'dm'
    )
    OR (
        EXISTS (
            SELECT 1 FROM public.membership ms
              JOIN public.member m ON m.id = ms.member_id AND m.workspace_id = ms.workspace_id
             WHERE ms.workspace_id = p_ws AND ms.channel_id = p_channel AND ms.member_id = p_agent
               AND ms.left_at IS NULL AND m.status = 'active' AND m.deleted_at IS NULL
        )
        AND (
            EXISTS (
                SELECT 1 FROM public.dm_agent_admission d
                 WHERE d.workspace_id = p_ws AND d.channel_id = p_channel AND d.agent_member_id = p_agent
                   AND d.admitted_at IS NOT NULL AND d.revoked_at IS NULL
                   AND ((p_created >= d.admitted_at AND p_seq > d.admitted_after_seq) OR p_message = d.trigger_message_id)
            )
            OR (
                NOT EXISTS (
                    SELECT 1 FROM public.dm_agent_admission d
                     WHERE d.workspace_id = p_ws AND d.channel_id = p_channel AND d.agent_member_id = p_agent
                )
                AND NOT EXISTS (
                    SELECT 1 FROM public.channel c
                     WHERE c.workspace_id = p_ws AND c.id = p_channel AND public.dm_is_group(c)
                )
                AND (
                    SELECT pg_catalog.count(*) FROM public.membership ms
                     WHERE ms.workspace_id = p_ws AND ms.channel_id = p_channel AND ms.left_at IS NULL
                ) = 2
            )
        )
    )
$$;

-- 5c. DM 에이전트 쓰기 가드 (156_dm_agent_admission.sql)
--     admitted: 뿐 아니라 group:을 포함한 모든 그룹 DM에서 미착석 에이전트의 쓰기를 막는다.
CREATE OR REPLACE FUNCTION public.dm_agent_can_speak(
  p_ws uuid,
  p_channel uuid,
  p_agent uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.channel c
         WHERE c.id = p_channel AND c.workspace_id = p_ws AND c.kind = 'dm'
           AND (
             public.dm_is_group(c)
             OR EXISTS (
               SELECT 1 FROM public.dm_agent_admission d
                WHERE d.workspace_id = p_ws
                  AND d.channel_id = p_channel
                  AND d.agent_member_id = p_agent
             )
           )
    ) AND EXISTS (
        SELECT 1 FROM public.member
         WHERE id = p_agent AND workspace_id = p_ws AND kind = 'agent'
    ) THEN
        PERFORM pg_advisory_xact_lock_shared(hashtextextended(
            'dm-agent:' || p_ws::text || ':' || p_channel::text || ':' || p_agent::text, 0));
        PERFORM 1 FROM public.membership ms
          JOIN public.member m ON m.id = ms.member_id AND m.workspace_id = ms.workspace_id
         WHERE ms.workspace_id = p_ws AND ms.channel_id = p_channel
           AND ms.member_id = p_agent AND ms.left_at IS NULL
           AND m.status = 'active' AND m.deleted_at IS NULL;
        RETURN FOUND;
    END IF;
    RETURN true;
END
$$;

-- ---- 6) 기존 10명 초과 DM 수 · 배포 시 숨겨지는 빈 그룹 DM 수 진단 (소급 변경 없음, D4·D8)
DO $$
DECLARE
  v_prior_rls             text := pg_catalog.current_setting('row_security');
  v_over_cap              bigint;
  v_empty_hidden_group_dm bigint;
BEGIN
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_over_cap
    FROM (
      SELECT c.id
        FROM public.channel c
        JOIN public.membership m
          ON m.workspace_id = c.workspace_id
         AND m.channel_id = c.id
         AND m.left_at IS NULL
       WHERE c.kind = 'dm'::public.channel_kind
       GROUP BY c.id
      HAVING pg_catalog.count(*) > 10
    ) over_cap;
  SELECT pg_catalog.count(*) INTO v_empty_hidden_group_dm
    FROM public.channel c
    LEFT JOIN public.channel_seq cs
      ON cs.workspace_id = c.workspace_id
     AND cs.channel_id = c.id
   WHERE c.kind = 'dm'::public.channel_kind
     AND public.dm_is_group(c)
     AND COALESCE(cs.last_readable_seq, 0) = 0;
  PERFORM pg_catalog.set_config('row_security', v_prior_rls, true);
  RAISE NOTICE 'group_dm migration: existing dm channels with >10 active members = %', v_over_cap;
  RAISE NOTICE 'group_dm migration: existing empty group dm channels hidden on deploy (last_readable_seq = 0) = %', v_empty_hidden_group_dm;
END
$$;
