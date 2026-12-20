-- 들어오는 웹훅 주소에 PR 거절 경로(pr_deny_paths) 칸을 더해요 (#7762, ADR-0235 D2 · D8 · S7).
ALTER TABLE webhook_installation
  ADD COLUMN pr_deny_paths text[] NOT NULL DEFAULT '{}'::text[];

ALTER TABLE webhook_installation
  ADD CONSTRAINT webhook_installation_pr_deny_paths_ck
    CHECK (
      COALESCE(array_ndims(pr_deny_paths), 0) <= 1
      AND cardinality(pr_deny_paths) <= 64
      AND array_position(pr_deny_paths, NULL) IS NULL
      AND array_position(pr_deny_paths, '') IS NULL
    );
