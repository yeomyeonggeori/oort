-- =============================================================================
-- 202_mem_group_dm_legacy_purge.sql — #6397 / ADR-0221 D1 · ADR-0196 증보 불변식 2
--
-- migration 199 · 201과 같은 원천 채널 판정에 해당하는 제외 대상 DM(그룹 출신 DM · 사람끼리 DM)의
-- 기존 기억 행을 한 트랜잭션에서 자식→부모 순서로 지우고, 지운 개수만 RAISE NOTICE로 남긴다.
-- 개인 1:1(사람+에이전트) DM과 공개·비공개 채널 행, mem_settings · mem_usage · mem_event는 보존한다.
-- 멱등: 다시 실행하면 모든 테이블의 삭제·정리 건수가 0이다. DDL 없음.
-- =============================================================================

DO $$
DECLARE
  v_prior_rls         text := pg_catalog.current_setting('row_security');
  v_can_bypass        boolean;
  v_depth             integer;
  v_n                 bigint;
  v_topic_summaries   bigint := 0;
  v_cons_pairs        bigint := 0;
  v_embeddings        bigint := 0;
  v_proposals         bigint := 0;
  v_evidence          bigint := 0;
  v_items             bigint := 0;
  v_topics            bigint := 0;
  v_digests           bigint := 0;
  v_servings_deleted  bigint := 0;
  v_servings_scrubbed bigint := 0;
  v_cons_states       bigint := 0;
  v_cursors           bigint := 0;
  v_suppress          bigint := 0;
  v_suppress_msg      bigint := 0;
  v_remaining         bigint := 0;
BEGIN
  SELECT (r.rolsuper OR r.rolbypassrls)
    INTO v_can_bypass
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = current_user;

  IF NOT COALESCE(v_can_bypass, false) THEN
    RAISE EXCEPTION
      '202 mem group-dm legacy purge requires a superuser or BYPASSRLS role'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.set_config('row_security', 'off', true);

  -- The work tables are ON COMMIT DROP and dropped again at the end, so no DROP is needed here (one would add "skipping" notices to the counts-only output).

  CREATE TEMP TABLE _tmp_6397_excluded_dm (
    channel_id   uuid NOT NULL,
    workspace_id uuid NOT NULL,
    PRIMARY KEY (channel_id, workspace_id)
  ) ON COMMIT DROP;

  INSERT INTO _tmp_6397_excluded_dm (channel_id, workspace_id)
  SELECT c.id, c.workspace_id
    FROM public.channel c
   WHERE c.kind = 'dm'
     AND NOT (
       c.dm_key NOT LIKE 'group:%'
       AND c.dm_key NOT LIKE 'admitted:%'
       AND (SELECT pg_catalog.count(*) FROM public.membership x
             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id) = 2
       AND (SELECT pg_catalog.count(*) FROM public.membership x
              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
               AND mm.kind = 'agent') = 1
       AND (SELECT pg_catalog.count(*) FROM public.membership x
              JOIN public.member mm ON mm.id = x.member_id AND mm.workspace_id = x.workspace_id
             WHERE x.channel_id = c.id AND x.workspace_id = c.workspace_id
               AND mm.kind = 'human') = 1
     );

  CREATE TEMP TABLE _tmp_6397_digests (
    id uuid PRIMARY KEY
  ) ON COMMIT DROP;

  INSERT INTO _tmp_6397_digests (id)
  SELECT DISTINCT d.id
    FROM public.mem_digest d
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = d.channel_id AND e.workspace_id = d.workspace_id)
      OR EXISTS (SELECT 1 FROM public.mem_evidence ev
                   JOIN _tmp_6397_excluded_dm e
                     ON e.channel_id = ev.channel_id AND e.workspace_id = ev.workspace_id
                  WHERE ev.digest_id = d.id AND ev.workspace_id = d.workspace_id);

  CREATE TEMP TABLE _tmp_6397_items (
    id uuid PRIMARY KEY
  ) ON COMMIT DROP;

  INSERT INTO _tmp_6397_items (id)
  SELECT DISTINCT i.id
    FROM public.mem_item i
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = i.channel_id AND e.workspace_id = i.workspace_id)
      OR EXISTS (SELECT 1 FROM public.mem_evidence ev
                   JOIN _tmp_6397_excluded_dm e
                     ON e.channel_id = ev.channel_id AND e.workspace_id = ev.workspace_id
                  WHERE ev.item_id = i.id AND ev.workspace_id = i.workspace_id);

  CREATE TEMP TABLE _tmp_6397_topics (
    id uuid PRIMARY KEY
  ) ON COMMIT DROP;

  INSERT INTO _tmp_6397_topics (id)
  WITH RECURSIVE target_topics AS (
    SELECT t.id
      FROM public.mem_topic t
     WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                    WHERE e.channel_id = t.channel_id AND e.workspace_id = t.workspace_id)
        OR t.created_by_item_id IN (SELECT id FROM _tmp_6397_items)
    UNION
    SELECT child.id
      FROM public.mem_topic child
      JOIN target_topics pt ON pt.id = child.parent_id
  )
  SELECT id FROM target_topics;

  -- 자식 → 부모 순서 삭제
  DELETE FROM public.mem_topic_summary ts
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = ts.channel_id AND e.workspace_id = ts.workspace_id)
      OR ts.topic_id IN (SELECT id FROM _tmp_6397_topics)
      OR EXISTS (SELECT 1 FROM pg_catalog.unnest(ts.item_ids) AS x(id)
                   JOIN _tmp_6397_items ti ON ti.id = x.id);
  GET DIAGNOSTICS v_topic_summaries = ROW_COUNT;

  DELETE FROM public.mem_cons_pair cp
   WHERE cp.low_id IN (SELECT id FROM _tmp_6397_items)
      OR cp.high_id IN (SELECT id FROM _tmp_6397_items);
  GET DIAGNOSTICS v_cons_pairs = ROW_COUNT;

  DELETE FROM public.mem_item_embedding emb
   WHERE emb.item_id IN (SELECT id FROM _tmp_6397_items);
  GET DIAGNOSTICS v_embeddings = ROW_COUNT;

  DELETE FROM public.mem_proposal p
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = p.channel_id AND e.workspace_id = p.workspace_id)
      OR p.item_id IN (SELECT id FROM _tmp_6397_items)
      OR p.target_item_id IN (SELECT id FROM _tmp_6397_items)
      OR p.other_item_id IN (SELECT id FROM _tmp_6397_items)
      OR EXISTS (SELECT 1 FROM pg_catalog.unnest(p.evidence_message_ids) AS e_mid(mid)
                   JOIN public.message m
                     ON m.id = e_mid.mid AND m.workspace_id = p.workspace_id
                   JOIN _tmp_6397_excluded_dm ex
                     ON ex.channel_id = m.channel_id AND ex.workspace_id = m.workspace_id);
  GET DIAGNOSTICS v_proposals = ROW_COUNT;

  DELETE FROM public.mem_evidence ev
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = ev.channel_id AND e.workspace_id = ev.workspace_id)
      OR ev.digest_id IN (SELECT id FROM _tmp_6397_digests)
      OR ev.item_id IN (SELECT id FROM _tmp_6397_items);
  GET DIAGNOSTICS v_evidence = ROW_COUNT;

  DELETE FROM public.mem_item i
   WHERE i.id IN (SELECT id FROM _tmp_6397_items);
  GET DIAGNOSTICS v_items = ROW_COUNT;

  FOR v_depth IN REVERSE 3..0 LOOP
    DELETE FROM public.mem_topic t
     WHERE t.depth = v_depth
       AND t.id IN (SELECT id FROM _tmp_6397_topics);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_topics := v_topics + v_n;
  END LOOP;

  DELETE FROM public.mem_digest d
   WHERE d.id IN (SELECT id FROM _tmp_6397_digests);
  GET DIAGNOSTICS v_digests = ROW_COUNT;

  DELETE FROM public.mem_serving s
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = s.channel_id AND e.workspace_id = s.workspace_id);
  GET DIAGNOSTICS v_servings_deleted = ROW_COUNT;

  UPDATE public.mem_serving s
     SET digest_ids = COALESCE((SELECT pg_catalog.array_agg(u.x ORDER BY u.ord)
                                  FROM pg_catalog.unnest(s.digest_ids) WITH ORDINALITY AS u(x, ord)
                                 WHERE u.x NOT IN (SELECT id FROM _tmp_6397_digests)), '{}'::uuid[]),
         item_ids   = COALESCE((SELECT pg_catalog.array_agg(u.x ORDER BY u.ord)
                                  FROM pg_catalog.unnest(s.item_ids) WITH ORDINALITY AS u(x, ord)
                                 WHERE u.x NOT IN (SELECT id FROM _tmp_6397_items)), '{}'::uuid[])
   WHERE EXISTS (SELECT 1 FROM pg_catalog.unnest(s.digest_ids) AS x
                   JOIN _tmp_6397_digests td ON td.id = x)
      OR EXISTS (SELECT 1 FROM pg_catalog.unnest(s.item_ids) AS x
                   JOIN _tmp_6397_items ti ON ti.id = x);
  GET DIAGNOSTICS v_servings_scrubbed = ROW_COUNT;

  DELETE FROM public.mem_cons_state cs
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = cs.channel_id AND e.workspace_id = cs.workspace_id);
  GET DIAGNOSTICS v_cons_states = ROW_COUNT;

  DELETE FROM public.mem_cursor cur
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = cur.channel_id AND e.workspace_id = cur.workspace_id);
  GET DIAGNOSTICS v_cursors = ROW_COUNT;

  DELETE FROM public.mem_suppress sup
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = sup.channel_id AND e.workspace_id = sup.workspace_id);
  GET DIAGNOSTICS v_suppress = ROW_COUNT;

  DELETE FROM public.mem_suppress_msg sm
   WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                  WHERE e.channel_id = sm.channel_id AND e.workspace_id = sm.workspace_id);
  GET DIAGNOSTICS v_suppress_msg = ROW_COUNT;

  SELECT
    (SELECT pg_catalog.count(*) FROM public.mem_digest d
       WHERE d.id IN (SELECT id FROM _tmp_6397_digests)
          OR EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                      WHERE e.channel_id = d.channel_id AND e.workspace_id = d.workspace_id))
    + (SELECT pg_catalog.count(*) FROM public.mem_item i
        WHERE i.id IN (SELECT id FROM _tmp_6397_items)
           OR EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                       WHERE e.channel_id = i.channel_id AND e.workspace_id = i.workspace_id))
    + (SELECT pg_catalog.count(*) FROM public.mem_evidence ev
        WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                       WHERE e.channel_id = ev.channel_id AND e.workspace_id = ev.workspace_id)
           OR ev.digest_id IN (SELECT id FROM _tmp_6397_digests)
           OR ev.item_id IN (SELECT id FROM _tmp_6397_items))
    + (SELECT pg_catalog.count(*) FROM public.mem_proposal p
        WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                       WHERE e.channel_id = p.channel_id AND e.workspace_id = p.workspace_id)
           OR p.item_id IN (SELECT id FROM _tmp_6397_items)
           OR p.target_item_id IN (SELECT id FROM _tmp_6397_items)
           OR p.other_item_id IN (SELECT id FROM _tmp_6397_items)
           OR EXISTS (SELECT 1 FROM pg_catalog.unnest(p.evidence_message_ids) AS e_mid(mid)
                        JOIN public.message m
                          ON m.id = e_mid.mid AND m.workspace_id = p.workspace_id
                        JOIN _tmp_6397_excluded_dm ex
                          ON ex.channel_id = m.channel_id AND ex.workspace_id = m.workspace_id))
    + (SELECT pg_catalog.count(*) FROM public.mem_item_embedding emb
        WHERE emb.item_id IN (SELECT id FROM _tmp_6397_items))
    + (SELECT pg_catalog.count(*) FROM public.mem_cons_pair cp
        WHERE cp.low_id IN (SELECT id FROM _tmp_6397_items)
           OR cp.high_id IN (SELECT id FROM _tmp_6397_items))
    + (SELECT pg_catalog.count(*) FROM public.mem_topic t
        WHERE t.id IN (SELECT id FROM _tmp_6397_topics)
           OR EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                       WHERE e.channel_id = t.channel_id AND e.workspace_id = t.workspace_id))
    + (SELECT pg_catalog.count(*) FROM public.mem_topic_summary ts
        WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                       WHERE e.channel_id = ts.channel_id AND e.workspace_id = ts.workspace_id)
           OR ts.topic_id IN (SELECT id FROM _tmp_6397_topics)
           OR EXISTS (SELECT 1 FROM pg_catalog.unnest(ts.item_ids) AS x(id)
                        JOIN _tmp_6397_items ti ON ti.id = x.id))
    + (SELECT pg_catalog.count(*) FROM public.mem_serving s
        WHERE EXISTS (SELECT 1 FROM _tmp_6397_excluded_dm e
                       WHERE e.channel_id = s.channel_id AND e.workspace_id = s.workspace_id)
           OR EXISTS (SELECT 1 FROM pg_catalog.unnest(s.digest_ids) AS x
                        JOIN _tmp_6397_digests td ON td.id = x)
           OR EXISTS (SELECT 1 FROM pg_catalog.unnest(s.item_ids) AS x
                        JOIN _tmp_6397_items ti ON ti.id = x))
    + (SELECT pg_catalog.count(*) FROM public.mem_cons_state cs
         JOIN _tmp_6397_excluded_dm e ON e.channel_id = cs.channel_id AND e.workspace_id = cs.workspace_id)
    + (SELECT pg_catalog.count(*) FROM public.mem_cursor cur
         JOIN _tmp_6397_excluded_dm e ON e.channel_id = cur.channel_id AND e.workspace_id = cur.workspace_id)
    + (SELECT pg_catalog.count(*) FROM public.mem_suppress sup
         JOIN _tmp_6397_excluded_dm e ON e.channel_id = sup.channel_id AND e.workspace_id = sup.workspace_id)
    + (SELECT pg_catalog.count(*) FROM public.mem_suppress_msg sm
         JOIN _tmp_6397_excluded_dm e ON e.channel_id = sm.channel_id AND e.workspace_id = sm.workspace_id)
    INTO v_remaining;

  IF v_remaining <> 0 THEN
    RAISE EXCEPTION '202 mem group-dm legacy purge left % rows behind', v_remaining;
  END IF;

  DROP TABLE IF EXISTS pg_temp._tmp_6397_topics, pg_temp._tmp_6397_items, pg_temp._tmp_6397_digests, pg_temp._tmp_6397_excluded_dm;
  PERFORM pg_catalog.set_config('row_security', v_prior_rls, true);

  RAISE NOTICE
    '202 mem group-dm legacy purge: digests=% items=% evidence=% proposals=% embeddings=% topics=% topic_summaries=% servings_deleted=% servings_scrubbed=% cons_states=% cons_pairs=% cursors=% suppress=% suppress_msg=%',
    v_digests,
    v_items,
    v_evidence,
    v_proposals,
    v_embeddings,
    v_topics,
    v_topic_summaries,
    v_servings_deleted,
    v_servings_scrubbed,
    v_cons_states,
    v_cons_pairs,
    v_cursors,
    v_suppress,
    v_suppress_msg;
END
$$;
