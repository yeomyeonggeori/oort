-- =============================================================================
-- 201_mem_group_dm_read_exclusion.sql — #6397 (#6364 후속) / ADR-0221 D1 · ADR-0196 증보 불변식 2
--
-- migration 199(#6364)와 같은 원천·근거 채널 판정으로, 그룹 출신 DM(`dm_key LIKE 'group:%'`,
-- `dm_key LIKE 'admitted:%'`, 또는 누적 membership != 2)과 사람끼리 DM의 기억 행을
-- 답이 아닌 모든 읽기 길(기억 화면 · 검색 · 요약 · 근거 · 이벤트 · 제안 목록/거절 ·
-- 영수증 · 커서 · 주제 정책 · 임베딩 백필)에서도 가린다.
--
-- 기존 함수 6개만 CREATE OR REPLACE 하고 기존 RLS 정책 7개만 교체하므로
-- 소유자(mem_definer) · EXECUTE 권한(147_mem_api_execute_lockdown) · DEFINER_ALLOW_LIST(80개)가
-- 그대로 유지된다. schema_v0.sql과 기존 마이그레이션 파일은 고치지 않는다.
-- =============================================================================

-- 1. 요약 읽기 도우미 (100_mem_digest.sql 교체: mem_digest_sel 정책이 호출)
CREATE OR REPLACE FUNCTION mem_digest_evidence_ok(p_digest_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT public.mem_can_read_channel(d.channel_id)
       AND d.source_count > 0
       AND (SELECT pg_catalog.count(*) FROM public.mem_evidence ev
             WHERE ev.digest_id = d.id AND ev.workspace_id = d.workspace_id) >= d.source_count
       AND NOT EXISTS (
         SELECT 1 FROM public.mem_evidence ev
          WHERE ev.digest_id = d.id AND ev.workspace_id = d.workspace_id
            AND NOT (
              public.mem_can_read_channel(ev.channel_id)
              AND EXISTS (
                SELECT 1 FROM public.message m
                 WHERE m.id = ev.message_id
                   AND m.channel_id = ev.channel_id
                   AND m.workspace_id = ev.workspace_id
                   AND m.deleted_at IS NULL
                   AND m.state <> 'deleted'
                   AND (m.edited_at IS NULL OR m.edited_at <= ev.created_at)
              )
            )
       )
       AND EXISTS (
         SELECT 1 FROM public.channel sc
          WHERE sc.id = d.channel_id AND sc.workspace_id = d.workspace_id
            AND (sc.kind <> 'dm'
                 OR (sc.dm_key NOT LIKE 'group:%'
                     AND sc.dm_key NOT LIKE 'admitted:%'
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                           WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                             AND mm.kind = 'agent') = 1
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                             AND mm.kind = 'human') = 1))
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.mem_evidence ev
           JOIN public.channel ec ON ec.id = ev.channel_id AND ec.workspace_id = ev.workspace_id
          WHERE ev.digest_id = d.id AND ev.workspace_id = d.workspace_id
            AND ec.kind = 'dm'
            AND NOT (ec.dm_key NOT LIKE 'group:%'
                     AND ec.dm_key NOT LIKE 'admitted:%'
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                           WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id) = 2
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                             AND mm.kind = 'agent') = 1
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                             AND mm.kind = 'human') = 1)
       )
      FROM public.mem_digest d
     WHERE d.id = p_digest_id
       AND d.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
  ), false)
$$;

-- 2. 항목 읽기 도우미 (104_mem_item.sql 교체; 기존 사보타주 치환 문자열 보존)
CREATE OR REPLACE FUNCTION mem_item_readable_by(p_item_id uuid, p_viewer uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT NOT i.stale
       AND i.source_count > 0
       -- L-2: 「틀렸다·잊었다」로 내린 항목은 이력 화면에서도 보이지 않는다(edited·merged 등은 이력으로 남는다).
       AND (i.retired_reason IS NULL OR i.retired_reason NOT IN ('forgotten', 'wrong'))
       AND (i.space_kind = 'channel'
            OR (i.space_kind = 'personal' AND i.owner_member_id = p_viewer))
       AND public.mem_member_can_read(i.channel_id, p_viewer)
       AND (SELECT pg_catalog.count(*) FROM public.mem_evidence ev
             WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id) >= i.source_count
       AND NOT EXISTS (
         SELECT 1 FROM public.mem_evidence ev
          WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id
            AND NOT (
              public.mem_member_can_read(ev.channel_id, p_viewer)
              AND EXISTS (
                SELECT 1 FROM public.message m
                 WHERE m.id = ev.message_id
                   AND m.channel_id = ev.channel_id
                   AND m.workspace_id = ev.workspace_id
                   AND m.deleted_at IS NULL
                   AND m.state <> 'deleted'
                   AND (m.edited_at IS NULL OR m.edited_at <= ev.created_at)
              )
            )
       )
       AND EXISTS (
         SELECT 1 FROM public.channel sc
          WHERE sc.id = i.channel_id AND sc.workspace_id = i.workspace_id
            AND (sc.kind <> 'dm'
                 OR (sc.dm_key NOT LIKE 'group:%'
                     AND sc.dm_key NOT LIKE 'admitted:%'
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                           WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                             AND mm.kind = 'agent') = 1
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                             AND mm.kind = 'human') = 1))
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.mem_evidence ev
           JOIN public.channel ec ON ec.id = ev.channel_id AND ec.workspace_id = ev.workspace_id
          WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id
            AND ec.kind = 'dm'
            AND NOT (ec.dm_key NOT LIKE 'group:%'
                     AND ec.dm_key NOT LIKE 'admitted:%'
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                           WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id) = 2
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                             AND mm.kind = 'agent') = 1
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                             AND mm.kind = 'human') = 1)
       )
      FROM public.mem_item i
     WHERE i.id = p_item_id
       AND i.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
  ), false)
$$;

-- 3. 대기 제안 근거 읽기 도우미 (105_mem_proposal.sql 교체; 기존 사보타주 치환 문자열 보존)
CREATE OR REPLACE FUNCTION mem_proposal_evidence_ok(p_proposal_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT pg_catalog.cardinality(p.evidence_message_ids) >= 1
       AND NOT EXISTS (
         SELECT 1 FROM pg_catalog.unnest(p.evidence_message_ids) AS e(mid)
          WHERE NOT EXISTS (
            SELECT 1 FROM public.message m
             WHERE m.id = e.mid
               AND m.channel_id = p.channel_id
               AND m.workspace_id = p.workspace_id
               AND m.deleted_at IS NULL
               AND m.state <> 'deleted'
               AND (m.edited_at IS NULL OR m.edited_at <= p.created_at)))
       AND EXISTS (
         SELECT 1 FROM public.channel sc
          WHERE sc.id = p.channel_id AND sc.workspace_id = p.workspace_id
            AND (sc.kind <> 'dm'
                 OR (sc.dm_key NOT LIKE 'group:%'
                     AND sc.dm_key NOT LIKE 'admitted:%'
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                           WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                             AND mm.kind = 'agent') = 1
                     AND (SELECT pg_catalog.count(*) FROM public.membership x
                            JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                           WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                             AND mm.kind = 'human') = 1))
       )
      FROM public.mem_proposal p
     WHERE p.id = p_proposal_id
       AND p.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
  ), false)
$$;

-- 4. 제안 거절 함수 (105_mem_proposal.sql 교체: mem_accept_proposal의 55000 계약과 대칭)
CREATE OR REPLACE FUNCTION mem_reject_proposal(p_proposal_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_viewer uuid := public.mem_proposal_decider(p_proposal_id);
  v_p public.mem_proposal%ROWTYPE;
BEGIN
  SELECT * INTO v_p FROM public.mem_proposal p
   WHERE p.id = p_proposal_id AND p.workspace_id = v_ws FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mem_reject_proposal: not allowed' USING ERRCODE = '42501';
  END IF;
  IF v_p.status <> 'pending' THEN
    RAISE EXCEPTION 'mem_reject_proposal: already decided' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.channel sc
     WHERE sc.id = v_p.channel_id AND sc.workspace_id = v_ws
       AND (sc.kind <> 'dm'
            OR (sc.dm_key NOT LIKE 'group:%'
                AND sc.dm_key NOT LIKE 'admitted:%'
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                      WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                        AND mm.kind = 'agent') = 1
                AND (SELECT pg_catalog.count(*) FROM public.membership x
                       JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                      WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                        AND mm.kind = 'human') = 1))
  ) THEN
    RAISE EXCEPTION 'mem_reject_proposal: memory is not allowed for this channel'
      USING ERRCODE = '55000';
  END IF;
  UPDATE public.mem_proposal
     SET status = 'rejected', body = NULL, subject_key = NULL, evidence_message_ids = '{}',
         decided_by = v_viewer, decided_at = pg_catalog.now()
   WHERE id = p_proposal_id;
  INSERT INTO public.mem_event (workspace_id, target_kind, target_id, action, actor_member_id, detail)
  VALUES (v_ws, 'proposal', p_proposal_id, 'rejected', v_viewer,
          pg_catalog.jsonb_build_object('kind', v_p.kind, 'run_id', v_p.run_id,
                                        'agent_member_id', v_p.agent_member_id));
  RETURN true;
END
$$;

-- 5. 임베딩 백필 대상 읽기 (107_mem_item_embedding.sql 교체: 제외 DM의 기존 항목을 임베딩하지 않음)
CREATE OR REPLACE FUNCTION mem_items_to_embed(p_model text, p_limit integer)
RETURNS TABLE (item_id uuid, body text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 32), 1), 500);
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_items_to_embed: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT i.id, i.body
    FROM public.mem_item i
   WHERE i.workspace_id = v_ws AND i.retired_at IS NULL AND NOT i.stale
     AND NOT EXISTS (SELECT 1 FROM public.mem_item_embedding e
                      WHERE e.item_id = i.id AND e.model = p_model)
     AND EXISTS (
       SELECT 1 FROM public.channel sc
        WHERE sc.id = i.channel_id AND sc.workspace_id = i.workspace_id
          AND (sc.kind <> 'dm'
               OR (sc.dm_key NOT LIKE 'group:%'
                   AND sc.dm_key NOT LIKE 'admitted:%'
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                         WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                           AND mm.kind = 'agent') = 1
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                           AND mm.kind = 'human') = 1))
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.mem_evidence ev
         JOIN public.channel ec ON ec.id = ev.channel_id AND ec.workspace_id = ev.workspace_id
        WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id
          AND ec.kind = 'dm'
          AND NOT (ec.dm_key NOT LIKE 'group:%'
                   AND ec.dm_key NOT LIKE 'admitted:%'
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                         WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id) = 2
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                           AND mm.kind = 'agent') = 1
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                           AND mm.kind = 'human') = 1)
     )
   ORDER BY i.recorded_at DESC, i.id
   LIMIT v_limit;
END
$$;

-- 6. 임베딩 백필 통계 (107_mem_item_embedding.sql 교체: mem_items_to_embed와 같은 모수)
CREATE OR REPLACE FUNCTION mem_embedding_stats(p_model text)
RETURNS TABLE (live_items bigint, embedded_items bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
BEGIN
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'mem_embedding_stats: app.workspace_id is not set' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT pg_catalog.count(*),
         pg_catalog.count(*) FILTER (WHERE EXISTS (SELECT 1 FROM public.mem_item_embedding e
                                                    WHERE e.item_id = i.id AND e.model = p_model))
    FROM public.mem_item i
   WHERE i.workspace_id = v_ws AND i.retired_at IS NULL AND NOT i.stale
     AND EXISTS (
       SELECT 1 FROM public.channel sc
        WHERE sc.id = i.channel_id AND sc.workspace_id = i.workspace_id
          AND (sc.kind <> 'dm'
               OR (sc.dm_key NOT LIKE 'group:%'
                   AND sc.dm_key NOT LIKE 'admitted:%'
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                         WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                           AND mm.kind = 'agent') = 1
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                           AND mm.kind = 'human') = 1))
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.mem_evidence ev
         JOIN public.channel ec ON ec.id = ev.channel_id AND ec.workspace_id = ev.workspace_id
        WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id
          AND ec.kind = 'dm'
          AND NOT (ec.dm_key NOT LIKE 'group:%'
                   AND ec.dm_key NOT LIKE 'admitted:%'
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                         WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id) = 2
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                           AND mm.kind = 'agent') = 1
                   AND (SELECT pg_catalog.count(*) FROM public.membership x
                          JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                         WHERE x.channel_id = ec.id AND x.workspace_id = ec.workspace_id
                           AND mm.kind = 'human') = 1)
     );
END
$$;

-- 7. RLS 읽기 정책 7곳 (mem_digest_sel · mem_item_sel은 위 함수가 막으므로 무변경)

-- 7-1. mem_proposal_sel (pending + accepted/rejected 껍데기 모두 차단)
DROP POLICY IF EXISTS mem_proposal_sel ON mem_proposal;
CREATE POLICY mem_proposal_sel ON mem_proposal FOR SELECT
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND mem_can_read_channel(channel_id)
    AND EXISTS (
      SELECT 1 FROM public.channel sc
       WHERE sc.id = mem_proposal.channel_id AND sc.workspace_id = mem_proposal.workspace_id
         AND (sc.kind <> 'dm'
              OR (sc.dm_key NOT LIKE 'group:%'
                  AND sc.dm_key NOT LIKE 'admitted:%'
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'agent') = 1
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'human') = 1))
    )
    AND CASE WHEN current_user = 'mem_definer' THEN false
             ELSE (status <> 'pending' OR (expires_at > now() AND mem_proposal_evidence_ok(id)))
        END
  );

-- 7-2. mem_evidence_sel (요약 근거 + 항목 근거 모두 제외 DM 차단)
DROP POLICY IF EXISTS mem_evidence_sel ON mem_evidence;
CREATE POLICY mem_evidence_sel ON mem_evidence FOR SELECT
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND mem_can_read_channel(channel_id)
    AND EXISTS (
      SELECT 1 FROM public.channel sc
       WHERE sc.id = mem_evidence.channel_id AND sc.workspace_id = mem_evidence.workspace_id
         AND (sc.kind <> 'dm'
              OR (sc.dm_key NOT LIKE 'group:%'
                  AND sc.dm_key NOT LIKE 'admitted:%'
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'agent') = 1
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'human') = 1))
    )
    AND CASE WHEN current_user = 'mem_definer' THEN false
             ELSE (item_id IS NULL OR mem_item_evidence_ok(item_id))
              AND (digest_id IS NULL OR mem_digest_evidence_ok(digest_id))
        END
  );

-- 7-3. mem_event_sel (channel_id IS NOT NULL 분기 + 레거시 item 분기 모두 차단)
DROP POLICY IF EXISTS mem_event_sel ON mem_event;
CREATE POLICY mem_event_sel ON mem_event FOR SELECT
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND CASE
          WHEN current_user = 'mem_definer' THEN false
          WHEN channel_id IS NOT NULL THEN
            mem_can_read_channel(channel_id)
            AND EXISTS (
              SELECT 1 FROM public.channel sc
               WHERE sc.id = mem_event.channel_id AND sc.workspace_id = mem_event.workspace_id
                 AND (sc.kind <> 'dm'
                      OR (sc.dm_key NOT LIKE 'group:%'
                          AND sc.dm_key NOT LIKE 'admitted:%'
                          AND (SELECT pg_catalog.count(*) FROM public.membership x
                                WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                          AND (SELECT pg_catalog.count(*) FROM public.membership x
                                 JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                                WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                                  AND mm.kind = 'agent') = 1
                          AND (SELECT pg_catalog.count(*) FROM public.membership x
                                 JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                                WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                                  AND mm.kind = 'human') = 1))
            )
            AND (owner_member_id IS NULL
                 OR owner_member_id = nullif(current_setting('app.member_id', true), '')::uuid)
          ELSE target_kind = 'item' AND mem_item_evidence_ok(target_id)
        END
  );

-- 7-4. mem_serving_sel (제외 DM의 과거 영수증 가림)
DROP POLICY IF EXISTS mem_serving_sel ON mem_serving;
CREATE POLICY mem_serving_sel ON mem_serving FOR SELECT
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND mem_can_read_channel(channel_id)
    AND EXISTS (
      SELECT 1 FROM public.channel sc
       WHERE sc.id = mem_serving.channel_id AND sc.workspace_id = mem_serving.workspace_id
         AND (sc.kind <> 'dm'
              OR (sc.dm_key NOT LIKE 'group:%'
                  AND sc.dm_key NOT LIKE 'admitted:%'
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'agent') = 1
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'human') = 1))
    )
  );

-- 7-5. mem_cursor_sel (제외 DM의 summarizedThroughSeq 가림)
DROP POLICY IF EXISTS mem_cursor_sel ON mem_cursor;
CREATE POLICY mem_cursor_sel ON mem_cursor FOR SELECT
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND mem_can_read_channel(channel_id)
    AND EXISTS (
      SELECT 1 FROM public.channel sc
       WHERE sc.id = mem_cursor.channel_id AND sc.workspace_id = mem_cursor.workspace_id
         AND (sc.kind <> 'dm'
              OR (sc.dm_key NOT LIKE 'group:%'
                  AND sc.dm_key NOT LIKE 'admitted:%'
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'agent') = 1
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'human') = 1))
    )
  );

-- 7-6. mem_topic_sel (향후 API용 주제 정책 차단)
DROP POLICY IF EXISTS mem_topic_sel ON mem_topic;
CREATE POLICY mem_topic_sel ON mem_topic FOR SELECT
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND mem_can_read_channel(channel_id)
    AND EXISTS (
      SELECT 1 FROM public.channel sc
       WHERE sc.id = mem_topic.channel_id AND sc.workspace_id = mem_topic.workspace_id
         AND (sc.kind <> 'dm'
              OR (sc.dm_key NOT LIKE 'group:%'
                  AND sc.dm_key NOT LIKE 'admitted:%'
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'agent') = 1
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'human') = 1))
    )
    AND (owner_member_id IS NULL
         OR owner_member_id = nullif(current_setting('app.member_id', true), '')::uuid)
  );

-- 7-7. mem_topic_summary_sel (향후 API용 주제 요약 정책 차단)
DROP POLICY IF EXISTS mem_topic_summary_sel ON mem_topic_summary;
CREATE POLICY mem_topic_summary_sel ON mem_topic_summary FOR SELECT
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND mem_can_read_channel(channel_id)
    AND EXISTS (
      SELECT 1 FROM public.channel sc
       WHERE sc.id = mem_topic_summary.channel_id AND sc.workspace_id = mem_topic_summary.workspace_id
         AND (sc.kind <> 'dm'
              OR (sc.dm_key NOT LIKE 'group:%'
                  AND sc.dm_key NOT LIKE 'admitted:%'
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id) = 2
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'agent') = 1
                  AND (SELECT pg_catalog.count(*) FROM public.membership x
                         JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
                        WHERE x.channel_id = sc.id AND x.workspace_id = sc.workspace_id
                          AND mm.kind = 'human') = 1))
    )
    AND CASE WHEN current_user = 'mem_definer' THEN false ELSE mem_topic_summary_ok(topic_id) END
  );
