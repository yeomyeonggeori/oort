-- github_app_installation.write_permissions_accepted — 설치마다 「쓰기 권한 승인됨 / 아직」 칸 (#6828, ADR-0205 증보 2026-12-10 §4)
--
-- 앱 매니페스트가 contents · pull_requests 를 쓰기로 올리면(증보 §1) GitHub 은 설치한 계정의 소유자가
-- 새 권한을 승인할 때까지 옛 읽기 권한을 그대로 둔다. 이 칸은 그 승인이 이 설치에 닿았는지를 적는다.
--
--   * 처음 값은 false(「아직」)다. 이 칸 앞에 이미 있던 설치도 ADD COLUMN … DEFAULT false 로 모두 「아직」이다.
--   * 이 값을 쓰는 자리는 서명을 확인한 GitHub 수신 함수 한 곳뿐이다 — 서명된 installation 사건의
--     payload 가 contents · pull_requests 둘 다 write 라고 말할 때만 true 가 된다(코드의 자리 수는
--     momo-settings 시험이 센다).
--   * 정책은 바꾸지 않는다(140_github_app.sql): SELECT 는 ingress | admin | 연결된 자기 워크스페이스,
--     UPDATE 는 ingress | admin, INSERT 는 ingress 뿐이다. 테넌트 세션은 이 칸을 고치지 못한다.
--   * 비밀이 아니다. 「아직」인 설치에서도 알림(읽기) 길은 그대로 돈다.
--
-- schema_v0.sql 은 건드리지 않는다. 다시 적용해도 무해하다.

ALTER TABLE github_app_installation
  ADD COLUMN IF NOT EXISTS write_permissions_accepted boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN github_app_installation.write_permissions_accepted IS
  'ADR-0205 amendment 2026-12-10 §4: true once a signed installation event shows the account owner '
  'accepted contents:write and pull_requests:write for this installation. Written only by the signed '
  'GitHub receiver; false (not yet) for every installation until then, including the ones that '
  'existed before this column.';
