-- 들어오는 웹훅 주소별 시간당·하루 실행 횟수 상한과 하루 PR 상한 칸을 더해요 (#7786, ADR-0235 D2 · D9).
ALTER TABLE webhook_installation
  ADD COLUMN max_runs_per_hour integer NOT NULL DEFAULT 6,
  ADD COLUMN max_runs_per_day integer NOT NULL DEFAULT 30,
  ADD COLUMN max_prs_per_day integer NOT NULL DEFAULT 5;

ALTER TABLE webhook_installation
  ADD CONSTRAINT webhook_installation_max_runs_per_hour_ck
    CHECK (max_runs_per_hour BETWEEN 1 AND 6),
  ADD CONSTRAINT webhook_installation_max_runs_per_day_ck
    CHECK (max_runs_per_day BETWEEN 1 AND 30),
  ADD CONSTRAINT webhook_installation_max_prs_per_day_ck
    CHECK (max_prs_per_day BETWEEN 1 AND 5);
