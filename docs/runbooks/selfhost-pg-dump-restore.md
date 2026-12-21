# 셀프호스트 pg_dump 백업·복원

> 대상: 그록봇 VM·개인 VPS·로컬에 올린 oort에서 **내 데이터를 파일로 가져가는** 경로.
> 프로덕션 WAL/PITR(운영자)는 [`pgbackrest-pitr.md`](pgbackrest-pitr.md). 이 문서는 그 대체재가 아니다.
> named volume 복사나 `pg_dump` 성공을 production backup 증거로 보지 않는 계약은 PITR 런북이 유지한다.

이 문서는 법률 자문이 아니다. 덤프 파일·로그·이슈·PR에 비밀번호·토큰·DATABASE_URL을 붙이지 않는다 (ADR-0004).

## T-2 결속

에이전트 플레이북 [`SELF_HOST_AGENT.md`](../SELF_HOST_AGENT.md) §3.2(첫날 백업)·§5(데이터 가져가기)가 이 런북을 가리킨다. **복원 정본은 여기**다.

앱 UI export 버튼은 후속 티켓(본 파도 미발급).

## 이 경로가 필요한 때

| 시나리오 | 무엇이 사라지나 | 덤프가 하는 일 |
|---|---|---|
| 그록봇 **Update / Reset** | VM 설치물·Docker 볼륨이 증발하거나 과거 스냅샷으로 롤백될 수 있다 | `/workspace`에 둔 덤프를 사용자 기기로 내려받으면 산다 |
| **그록 구독 해지·이탈** | VM 자체에 더 이상 못 들어간다 | 해지 전에 덤프를 내려받는다 |
| **B7 트라이얼 잠김** | 크레딧이 마르면 워크스페이스 접근이 막힌다. 스펜드 캡이 없다 | 첫날 덤프가 잠김 이후의 복원 입력이다 |
| **다른 VPS / 로컬로 이사** | 원래 호스트를 버린다 | 아래 복원 절차로 새 oort 스택에 넣는다 |

체험은 **본인 그록봇 계정/VM**에서만 돌린다. 우리 팀 계정을 남에게 여는 절차가 아니다.

## 백업 (스택이 떠 있는 호스트에서)

레포 루트:

```sh
scripts/self_host_pg_dump.sh
```

그록봇 VM이면 기본 저장 위치는 `/workspace/oort-backups/` 다. 그 디렉터리가 없으면 위치를 지정한다:

```sh
scripts/self_host_pg_dump.sh --output-dir /workspace/oort-backups
```

로컬 머신이나 자기 VPS:

```sh
scripts/self_host_pg_dump.sh --output-dir /var/tmp/oort-backups
```

스크립트는 실행 중인 compose `postgres` 서비스에 `pg_dump -Fc` 를 보내고, 압축 방식(`zstd` 또는 기본 `gzip`)·경로·바이트·sha256·다운로드 안내만 출력한다. 비밀번호는 stdout에 없다.

첨부 바이트는 Postgres 밖에 있다. 같은 백업 세트에 보관소 디렉터리(compose 볼륨 `DRIVE_VOLUME_NAME`, 기본 `oort-drive` → 컨테이너 `MOMO_DRIVE_LOCAL_DIR=/var/lib/oort/drive`)를 동반 복사한다. 덤프만 복원하면 메시지 행은 남고 파일은 없다.

보관소 디렉터리는 api를 멈춘 채로 되돌리고 그다음 api를 띄운다. api는 기동할 때 보관소의 대기 중 업로드 세션(`sessions/`)과 받다 만 파일(`incoming/`)을 비운다. 실행 중인 api 밑에서 되돌리면 백업 시점에 열려 있던 업로드 URL이 최대 1시간 다시 쓰일 수 있다(#2628).

덤프 구현은 `scripts/lib/pg_dump_custom.sh` 하나다. 리허설 게이트 `scripts/verify_backup_restore_rehearsal.sh` 도 같은 함수를 쓴다.

### 덤프 압축 (`zstd` 우선 · 기본 `gzip` 폴백)

`scripts/lib/pg_dump_custom.sh`는 컨테이너 길과 T2 연결 문자열 길 모두에서 덤프 **전에** 사용할 `pg_dump`와 `pg_restore` 각각이 `zstd`를 지원하는지 따로 확인한다.

- **둘 다 `zstd` 지원**: `pg_dump -Fc --compress=zstd`로 덤프하고 출력에 `[pg-dump] compression: zstd` 한 줄을 남긴다.
- **어느 한쪽이라도 미지원**(예: `zstd` 없이 빌드된 호스트 `libpq` 클라이언트): 덤프 전에 한 줄 알림을 출력하고 기본 압축(`pg_dump -Fc`, gzip)으로 덤프한다(`[pg-dump] compression: gzip (default)`). 같은 호스트에서 풀 수 없는 덤프를 만들지 않는다.
- **압축 재시도 없음**: 인증 실패·디스크 부족·연결 끊김 등으로 덤프가 실패하면 기본 압축으로 다시 시도하지 않고 그대로 실패하며 반쪽 덤프 파일을 지운다.
- **복원 호환**: `gzip`으로 뜬 옛 커스텀 포맷(`-Fc`) 덤프는 그대로 복원한다. `zstd` 덤프를 `zstd` 미지원 `pg_restore`로 복원하려 하면 DB를 건드리기 전에 까닭을 알리는 한 줄과 함께 실패한다(조용히 빈 DB로 끝나지 않는다). 이 경우 `zstd`를 지원하는 `postgresql-client` 16+(예: PGDG `postgresql-client-18` 또는 컨테이너 안 `pg_restore`)로 복원한다.

## T2 (관리형 컨테이너 + PG 플러그인)

T2는 compose postgres 컨테이너가 없다. dump/restore는 `MIGRATE_DATABASE_URL`(슈퍼유저)만 쓴다. `DATABASE_URL`(momo_app, RLS)로 dump하지 않는다. `--tier t2`는 env `MOMO_SELF_HOST_PLATFORM`의 tier와 같아야 한다 — T1 스택을 URL로 백업하지 않는다. `--platform railway`(별칭 `--railway`)가 `MOMO_SELF_HOST_PLATFORM=railway`를 찍는다. 스탬프 없는 기존 env는 `--tier t2`를 넘기거나 서비스 변수를 설정한다.

실행 위치는 이미지 안 one-off다. 스크립트 경로: `/opt/momo/scripts/oort` (Dockerfile COPY). 그 one-off를 플랫폼 CLI/MCP로 띄우는 명령은 SH-11a 레시피 소유다.

```sh
scripts/oort backup --tier t2 --env <env> --out <dir>
scripts/oort restore <dump> --tier t2 --yes --env <env>
```

복원 전 message count=0 전제는 T1과 같다. dest에 런타임 롤(`momo_app`/`momo_relay`/`momo_worker`)이 없으면 compose `runtime-roles`를 돌리지 않고 정지한다. 문장 원문: 플랫폼 preDeploy(`MOMO_RUNTIME_ROLE_PROVISION=1 momo-migrate`)를 먼저 돌려라.

버전(실측): 호스트 `pg_dump` (Homebrew libpq) **18.4**, 픽스처 서버 `postgres:18` /
`pgvector/pgvector:0.8.7-pg18-trixie`. 런타임 이미지는 PGDG **`postgresql-client-18=18.6-1.pgdg12+2`**
(#2346). 이미지 클라이언트 major가 서버 PG18보다 낮으면 dump가 거부된다. URL·비밀번호는
stdout/stderr/`--json`에 없다. 예시 호스트는 `db.example.test`만.

## 복원 (새 oort 스택)

새 머신에서 env를 만들고 postgres만 먼저 올린 뒤 덤프를 넣는다. migrate가 빈 DB에 스키마를 깔기 **전에** 복원하는 경로다.

```sh
scripts/self_host_env.sh --local-build
scripts/self_host_env.sh --compose up -d --wait postgres
scripts/self_host_pg_restore.sh --dump /workspace/oort-backups/oort-pg.dump
scripts/self_host_env.sh --compose up -d --wait
```

이미 한 번 `up` 해서 스키마가 있는 dest면, 쓰기 프로세스를 멈추고 `--clean` 으로 교체한다.

```sh
scripts/self_host_env.sh --compose stop api relay agent-worker webhook-sender
scripts/self_host_pg_restore.sh --dump /workspace/oort-backups/oort-pg.dump --clean
scripts/self_host_env.sh --compose up -d --wait
```

공개 digest 모드면 `--local-build` 대신 `scripts/self_host_env.sh --published-image` 경로를 쓴다. 절차는 [`SELF_HOST.md`](../SELF_HOST.md) §2.

복원 뒤 브라우저에서 로그인하고 채널의 메시지·멤버가 보이는지 확인한다. dest의 `infra/rust/local.secrets.env` 는 **새 호스트의 시크릿**이다. 덤프가 가져오는 것은 Postgres 안의 멤버·메시지이지, 옛 env 파일이 아니다. 옛 비밀번호 해시가 덤프에 있으면 그 계정으로 로그인하고, dest env의 `MOMO_INITIAL_OWNER_*` 는 이미 있는 오너를 덮어쓰지 않는다.

### TOAST 압축(`lz4`) 되돌림과 `lz4` 없는 서버로 옮기기

`message.body` · `message.props` · `outbox.payload` 열은 서버가 지원할 때 새로 쓰는 값부터 `lz4` TOAST 압축을 쓴다. 나중에 `ALTER TABLE ... ALTER COLUMN ... SET COMPRESSION pglz`로 열 설정을 `pglz`로 되돌려도 PostgreSQL은 표를 다시 쓰지 않으므로 **이미 `lz4`로 저장된 값은 `lz4` 상태로 남는다**(되돌린 뒤 새로 쓰는 값만 `pglz`). 따라서 `lz4`를 지원하지 않는 PostgreSQL 서버로 데이터를 옮길 때는 물리 복사나 기본 덤프가 아니라 `pg_dump --no-toast-compression`으로 논리 덤프를 떠서 복원해야 한다.

## 검증 (개발/게이트)

```sh
scripts/verify_self_host_pg_dump_restore.sh
scripts/verify_backup_restore_rehearsal.sh
```

전자는 고유 compose 프로젝트 두 개에 member/message 시드를 넣고 dump→restore 잔존을 단정한다. 후자는 임시 PG18 마커 리허설이다. 둘 다 같은 `pg_dump -Fc` 구현을 쓴다.

## 함정

- `scripts/self_host_env.sh --compose down` 이 워크트리 스택을 「다른 체크아웃」으로 오인하고 거절할 수 있다(#1650: compose `working_dir` 라벨이 `infra/rust` 인데 가드는 워크트리 루트를 본다). 회수는 canonical compose 파일을 프로젝트 이름으로 직접 호출한다:

```sh
docker compose --project-name momo_example -f infra/rust/docker-compose.rust.yml down -v
```

- 시크릿이 든 `*.secrets.env` 와 덤프 파일을 커밋하지 않는다.
- 이 경로는 셀프호스터 이사·그록 이탈용이다. 공개 운영의 PITR 폐곡선·서명된 migrate evidence가 아니다.
