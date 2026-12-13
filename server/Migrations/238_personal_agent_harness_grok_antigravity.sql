-- 개인 에이전트 하네스에 grok_build · antigravity, 두 도구 프로필(꺼진 채) (#7213)
-- =============================================================================
-- server/Migrations/238_personal_agent_harness_grok_antigravity.sql — #7213 (ADR-0188 §8.14 X5)
--
-- 개인 에이전트의 하네스 값에 `grok_build` · `antigravity`를 더하고, 두 도구의
-- 작업 도구 프로필(029의 꼴)을 심는다.
--
--   * 089의 검사 제약 `agent_subscription_harness_check`를 네 값으로 바꾼다.
--     089의 모양 제약(owner_only ⇔ 하네스) · 한 방향 트리거는 그대로다.
--   * `momo_seed_work_tool_profiles`에 두 줄(`grok` · `antigravity`)을 더하고,
--     이미 있는 공간에는 029와 같은 고르기로 채운다. 두 줄은 꺼진 채로 심는다
--     (닫는 쪽의 처음 값 — 실측 전에는 관리자가 켜기 전까지 그 도구의 작업 0).
--     이미 있는 줄은 건드리지 않는다(ON CONFLICT DO NOTHING).
--
-- RLS: `agent` · `work_tool_profile`은 기존 테넌트 표이고 정책은 그대로다. 새 표 ·
-- 새 정책 · 새 권한 없음. schema_v0.sql · 기존 migration 무접촉. 다시 올려도 같다.
-- =============================================================================

ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_subscription_harness_check;
ALTER TABLE agent ADD CONSTRAINT agent_subscription_harness_check
  CHECK (subscription_harness IS NULL
         OR subscription_harness IN ('claude_code', 'codex', 'grok_build', 'antigravity'));

COMMENT ON COLUMN agent.subscription_harness IS
  '#2815 ADR-0193 D5 · #7213 ADR-0188 §8.14 X5: which official CLI the owner runs (claude_code | codex | grok_build | antigravity). Present exactly when invocation_scope = owner_only. grok_build and antigravity are personal-agent harnesses only.';

CREATE OR REPLACE FUNCTION momo_seed_work_tool_profiles(
  seed_workspace_id uuid,
  seed_member_id uuid
) RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO work_tool_profile
    (workspace_id, tool_key, display_name, launch_template, tier_defaults,
     enabled, created_by, updated_by)
  VALUES
    (seed_workspace_id, 'claude', 'Claude',
     '{"command":"claude","arguments":[]}'::jsonb, '{}'::jsonb,
     true, seed_member_id, seed_member_id),
    (seed_workspace_id, 'codex', 'Codex',
     '{"command":"codex","arguments":[]}'::jsonb, '{}'::jsonb,
     true, seed_member_id, seed_member_id),
    (seed_workspace_id, 'opencode', 'OpenCode',
     '{"command":"opencode","arguments":[]}'::jsonb, '{}'::jsonb,
     true, seed_member_id, seed_member_id),
    (seed_workspace_id, 'shell', 'Shell',
     '{"command":"sh","arguments":[]}'::jsonb, '{}'::jsonb,
     true, seed_member_id, seed_member_id),
    (seed_workspace_id, 'grok', 'Grok Build',
     '{"command":"grok","arguments":[]}'::jsonb, '{}'::jsonb,
     false, seed_member_id, seed_member_id),
    (seed_workspace_id, 'antigravity', 'Antigravity',
     '{"command":"agy","arguments":[]}'::jsonb, '{}'::jsonb,
     false, seed_member_id, seed_member_id)
  ON CONFLICT (workspace_id, tool_key) DO NOTHING;
$$;

WITH seed_actor AS (
  SELECT DISTINCT ON (wm.workspace_id) wm.workspace_id, wm.member_id
    FROM workspace_membership wm
    JOIN member m
      ON m.workspace_id = wm.workspace_id
     AND m.id = wm.member_id
     AND m.kind = 'human'
     AND m.status = 'active'
     AND m.deleted_at IS NULL
   WHERE wm.role IN ('owner', 'admin')
   ORDER BY wm.workspace_id,
            CASE wm.role WHEN 'owner' THEN 0 ELSE 1 END,
            wm.joined_at,
            wm.member_id
)
SELECT momo_seed_work_tool_profiles(workspace_id, member_id)
  FROM seed_actor;
