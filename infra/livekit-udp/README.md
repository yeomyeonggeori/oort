# 허들 통화 서버 — UDP가 되는 서버에 LiveKit만 따로 (#2799)

ADR-0122 증보 2026-11-30(D-H10~D-H17)의 **기본 길**을 세우는 설치 묶음이다. 팀 서버(api · DB · Centrifugo · notifier)는 있던 자리 그대로 두고, 허들의 소리만 나르는 **통화 서버** 한 대를 UDP가 되는 운영자 소유 가상 서버에 세운다. 팀 서버와 통화 서버 사이에 오가는 것은 값 셋(`MOMO_LIVEKIT_URL` · `MOMO_LIVEKIT_API_KEY` · `MOMO_LIVEKIT_API_SECRET`)뿐이다.

| 파일 | 하는 일 |
|---|---|
| `install.sh` | 한 줄 설치(Ubuntu 22.04/24.04 LTS). 키 쌍 만들기 · 설정 파일 · 방화벽 · compose 기동 · 끝에 세 값 출력. 다시 돌려도 키를 바꾸지 않는다. 키 회전(`--add-key` · `--drop-key`)과 값 다시 보기(`--print-credentials`)도 한다 |
| `tests/test_install.sh` | 설치 스크립트의 계약 시험. `--dry-run`으로 렌더링한 결과(방화벽 명령 · `livekit.yaml` · `caddy.yaml` · `docker-compose.yml` · 키 파일 · 출력)를 읽는다. `--prove-red`는 지키는 줄마다 일부러 깬 사본이 빨개지는지 본다 |

이 폴더에는 compose 파일 · env 견본 · 처음 실행 스크립트(user-data) 견본을 두지 않는다. 설정은 모두 `install.sh`가 서버 안에서 만든다.

## 구성

```
클라이언트 ──443/TCP──▶ Caddy(layer4, TLS 종료) ─ SNI 신호 이름 ─▶ 127.0.0.1:7880  LiveKit 신호(HTTPS·WSS)
                                              └ SNI TURN 이름 ─▶ 127.0.0.1:5349  LiveKit TURN(TLS는 Caddy가 벗김)
클라이언트 ──UDP 50000–50199 / TCP 7881 / UDP 3478──▶ LiveKit(소리, ICE-TCP, TURN/UDP)
팀 서버 api ── 토큰 서명만(통화 서버를 부르지 않음)
팀 서버 notifier ──HTTPS──▶ 신호 이름(방 참가자 대조 스윕, D-H4)
```

- 이미지: `livekit/livekit-server:v1.13.3`(`infra/rust/docker-compose.rust.yml`의 `huddle` 프로파일과 같은 판 — 시험이 둘을 맞춰 본다) · `livekit/caddyl4:v2.11.3@sha256:9dd0…348e`(LiveKit이 만든 layer4 Caddy, Apache-2.0. 배치 모양은 LiveKit의 가상 서버 생성기 `livekit/deploy` 템플릿을 따랐다).
- 두 컨테이너 모두 host 네트워크다. Docker가 내놓는 포트는 ufw를 거치지 않기 때문에, 방화벽이 실제로 문을 쥐게 하려고 고른 모양이다.
- 키 쌍은 `/etc/oort-livekit/keys.yaml`(디렉터리 700, 파일 600)에만 있다. LiveKit은 `key_file`로 읽는다. 명령줄 · 환경 변수 · compose 파일 · 로그에는 들어가지 않는다.
- 방 하나의 참가자 상한은 15명이다(`room.max_participants`, D-H14).
- TURN은 안쪽으로 중계하지 않는다(불변식 11). LiveKit v1.13.3은 루프백 · 사설 대역 · 링크로컬(가상 서버 메타데이터 주소 포함) 상대를 기본으로 거절한다. 설치 스크립트는 그 기본을 여는 `allow_restricted_peer_cidrs`를 쓰지 않고, 기본에 없는 `0.0.0.0/8` · `100.64.0.0/10`을 `deny_peer_cidrs`로 더 막는다.

## 바깥에 여는 포트 (D-H12 닫힌 목록)

| 포트 | 프로토콜 | 쓰임 | 누구에게 |
|---|---|---|---|
| 443 | TCP | 신호(HTTPS·WSS)와 TURN/TLS. Caddy가 이름으로 가른다 | 모두 |
| 80 | TCP | 인증서 발급 · 갱신 | 모두 |
| 7881 | TCP | UDP가 막힌 망의 ICE-TCP | 모두 |
| 3478 | UDP | TURN/UDP(STUN 겸함) | 모두 |
| 50000–50199 | UDP | 소리(ICE/UDP). 참가자 한 명이 둘을 써서 동시 100명 | 모두 |
| SSH(기본 22) | TCP | 관리 접속 | `--admin-cidr` 주소만 |

열지 않는 것: 7880(LiveKit API · 신호 — 루프백에만 묶임), 5349(TURN의 안쪽 포트 — Caddy만 루프백으로 닿음), TURN 중계 포트 범위, 계측 포트. 설치 스크립트는 현재 UFW 규칙을 이 표와 대조한다. 빠진 관리 SSH 허용 규칙을 먼저 넣고, 들어오는 연결의 기본 정책을 거절로 유지하면서 표 밖의 규칙(예를 들어 모든 주소에서 SSH 허용)을 지운다. 이미 켜진 방화벽은 적용 중에도 켜져 있다.

## 후보 서버 (확인 2026-12-03)

| 후보 | 사양 | 월 요금 | 출처 · 메모 |
|---|---|---|---|
| **Vultr 서울(권장 — 정한 값 1)** | `vc2-1c-2gb`: 1 vCPU · 2GB · 55GB · 달 전송 2TB | 10달러 | Vultr 공개 API `/v2/plans` · `/v2/regions`(2026-12-03 조회, 서울 `icn`에서 판매 중). 1GB 판(`vc2-1c-1gb`, 5달러)은 LiveKit 메모리 상한 1GB와 겹쳐 권하지 않는다 |
| Fly.io | `shared-cpu-1x` 1GB | 6.70달러(미국 동부) · 8.50달러(싱가포르) + 전용 IPv4 + 전송량 | 요금 fly.io/docs/about/pricing, 지역 docs.fly.io/reference/regions, UDP docs.fly.io/networking/udp-and-tcp(모두 2026-12-03). 한국 지역이 없다(아시아는 도쿄 · 싱가포르 · 시드니). UDP는 전용 IPv4와 `fly-global-services` 주소에 묶는 설정이 필요해 이 설치 스크립트(host 네트워크)가 그대로 서지 않는다. 재 보지 않았다 |
| Hetzner | 가장 작은 공유 vCPU(Regular Performance) | 5.49유로부터(부가세 별도) | hetzner.com/cloud(2026-12-03). 그 페이지에 CPX11 이름은 없었다. 아시아는 싱가포르뿐. 재 보지 않았다 |

## 설치 (owner가 실제 서버에서 하는 차례)

준비물: 고정 공인 IPv4가 있는 Ubuntu 24.04 LTS 서버 한 대, 지금 쓰는 도메인 아래 **서로 다른 이름 둘**(예: `livekit.example.com` · `turn.livekit.example.com`), 내 공인 IP(SSH를 열 주소).

1. 서버를 만든다. 처음 실행 스크립트(user-data · cloud-init) 칸은 **비워 둔다** — 비밀값은 서버 안에서 만든다(D-H13). SSH 공개 키를 등록한다.
2. DNS에 A 레코드 둘을 서버 공인 IPv4로 넣는다: 신호 이름, TURN 이름.
3. 설치 스크립트를 서버로 복사해 한 줄로 돌린다. 저장소의 고정된 커밋에서 가져온 파일을 쓴다.

   ```bash
   scp infra/livekit-udp/install.sh root@203.0.113.10:/root/install.sh
   ssh -t root@203.0.113.10 'bash /root/install.sh --signal-domain livekit.example.com --turn-domain turn.livekit.example.com --admin-cidr 198.51.100.7/32'
   ```

   - 두 이름이 같으면 멈춘다(종료 코드 3). 웹 클라이언트는 「TURN 이름 = 신호 이름, 포트 443」이면 8443으로 바꿔 쓰기 때문이다.
   - 설치와 재설치 모두 현재 SSH 클라이언트의 IPv4·IPv6 주소가 `--admin-cidr` 안에 있고 서버 쪽 포트가 `--ssh-port`(기본 22)와 같아야 한다. 범위나 포트가 다르거나 세션 정보를 확인할 수 없으면 기존 방화벽을 보존하고 종료 코드 4로 멈춘다. `sudo`를 쓰면 `sudo --preserve-env=SSH_CONNECTION bash /root/install.sh …`로 접속 정보를 전달한다. 로컬 시스템 콘솔이나 직렬 콘솔에서는 `--console`을 명시한다.
   - 사설 주소를 알리려 하면 멈춘다. 자동으로 찾은 주소가 틀리면 `--node-ip`로 공인 IPv4를 준다.
4. 끝에 세 값이 **터미널에만** 한 번 나온다(그래서 위 줄은 `ssh -t`로 돌린다). 설치 · 다시 보기 · 키 추가 모두 출력이 파이프나 파일이면 키 식별자와 비밀값을 숨긴다. 다시 보기는 아래 명령을 터미널에서 실행하라는 한 줄만 출력한다.

   ```bash
   sudo bash /root/install.sh --print-credentials
   ```

5. 인증서가 나왔는지 본다(DNS가 퍼진 뒤 몇 분): `docker compose -p oort-livekit logs caddy`에 `certificate obtained successfully`가 두 이름 모두 보이면 된다.
6. 관리 접속 잠그기(정한 값 5): 내 키로 접속하는 일반 사용자를 만든 뒤 `/etc/ssh/sshd_config.d/`에 `PasswordAuthentication no` · `PermitRootLogin no`를 두고 `systemctl reload ssh`. 설치 스크립트는 이 둘이 켜져 있으면 경고만 하고 고치지 않는다(잘못 고치면 잠기기 때문).

같은 값으로 다시 설치하면 키 쌍을 보존한다. UFW 규칙과 기본 정책이 같으면 방화벽 변경은 0건이다. 대기 중인 키 폐기가 있으면 먼저 마치고, 그 밖에는 설정이 같은 서비스를 다시 띄우지 않는다. 이름이나 주소를 바꿔 돌리면 바뀐 파일의 서비스만 다시 띄운다(그때 진행 중인 통화는 끊긴다).

## 팀 서버에 잇기 · 전환

> **선행 조건(D-H11 2):** 팀 서버의 스윕이 리다이렉트를 따르지 않고(칸 2b ②), api와 notifier가 바깥 평문 주소를 거절하는 수리(칸 2b ④ — #6235)가 트랙에 착륙하기 **전에는** 팀 서버를 이 통화 서버에 잇지 않는다. 잇는 일과 5분 통화 실측은 #2759의 몫이다.

1. 활성 허들이 없을 때 고른다.
2. 팀 서버의 **api와 notifier 둘 다**에 세 값을 봉인 변수로 넣는다(두 곳이 같은 값이어야 한다). 주소는 `wss://신호 이름`이다.
3. CSP `connect-src`에 신호 오리진이 붙는지 본다(와일드카드 없음). 어디서 붙이는지는 #2759가 정한다.
4. 데스크탑 둘로 허들을 열어 소리가 오가는지 본다.

## 되돌리기 (허들 끄기 · 통화 서버 내리기 — ADR 「되돌리는 법」 차례)

세 값이 빠지면 「나가기」도 503이라 차례가 있다.

1. 활성 허들이 없는 때를 고른다.
2. api의 세 값을 지운다. 허들 단추가 사라진다. 채팅 · 알림은 그대로다.
3. notifier의 세 값과 통화 서버는 잠시 둔다. 남은 허들은 스윕이 끝낸다(방 없음을 연속 두 번 본 뒤). 활성 허들 행이 0인지 본다.
4. notifier의 세 값을 지운다.
5. 통화 서버를 지운다. 저장한 것이 없어 지우면 끝이다(인증서는 다시 받을 수 있다).

## 키 회전 (D-H13)

관리 접근을 가진 사람이 바뀔 때, 뚫림이 의심될 때, 그리고 적어도 1년에 한 번. 활성 허들이 없을 때 한다(LiveKit을 다시 띄우면 진행 중인 통화가 끊긴다).

1. 새 쌍을 옛 쌍 앞에 넣는다. LiveKit이 다시 뜨고 새 값이 터미널에 나온다.

   ```bash
   sudo bash /root/install.sh --add-key
   ```

2. 팀 서버의 api와 notifier의 키 · 비밀값을 새 값으로 함께 바꾼다.
3. 10분(참가 토큰 수명)이 지난 뒤 옛 키를 뺀다. 마지막 남은 쌍은 빼지 않는다.

   ```bash
   sudo bash /root/install.sh --drop-key APIoldkeyexample
   ```

4. 폐기 명령은 `/etc/oort-livekit/drop.pending`에 옛 키 식별자 한 줄을 권한 600으로 기록한 뒤 키 파일을 바꾸고 LiveKit을 재시작한다. 루프백 `/rtc/validate`에서 남은 키가 200이고 옛 식별자가 미등록 키로 거절(401)되어야 표시를 지운다.
5. 중간에 끊기거나 확인에 실패하면 같은 `--drop-key` 명령을 다시 실행한다. 일반 재설치도 표시가 남아 있으면 같은 확인까지 마친다.

뚫림이 의심되면 겹치지 않는다: api의 세 값을 지워 허들을 끄고, 서버를 지우고 새로 세운 뒤 새 값을 넣는다.

## 시험

```bash
infra/livekit-udp/tests/test_install.sh --prove-red
```

## 재 본 것과 재지 않은 것

- **로컬 Docker에서 잰 것(2026-12-03, PR 본문에 숫자):** 설치 스크립트가 렌더링한 `livekit.yaml`과 키 파일로 LiveKit v1.13.3을 띄우고, 컨테이너 안 Chromium 둘(가짜 마이크)이 UDP로 통화(후보 쌍 udp/host, 포트 50000–50199 안), 브라우저 쪽 UDP를 막으면 TCP 7881로 붙음, 키 회전(겹치는 동안 둘 다 200, 옛 키를 뺀 뒤 401), TURN이 루프백 · 사설 · 링크로컬 · `100.64.0.0/10` 상대를 거절하고 공인 주소는 허락, `bind_addresses`가 7880을 컨테이너 루프백에만 묶음, 렌더링한 `caddy.yaml`이 고정한 Caddy 이미지의 `caddy validate`를 통과, 깨끗한 `ubuntu:24.04` · `ubuntu:22.04`에서 `--dry-run`과 설치할 패키지 이름(`apt-get install -s`), 깨끗한 `ubuntu:24.04`에서 실제 설치 갈래(root · apt는 진짜, `ufw` · `systemctl` · `docker` · `curl`은 기록만 하는 대역)가 끝까지 서고 다시 돌려도 키 · 재시작이 그대로인 것, 수리 전 판에서 범위 밖 주소와 IPv6 세션을 거절한 것.
- **로컬과 실제가 다른 두 줄:** 로컬은 Docker 브리지라 `node_ip`를 컨테이너 주소로, `--bind 0.0.0.0`으로 바꿔 띄웠다(실제는 host 네트워크 · 공인 주소 · 루프백).
- **`runtime-unverified`:** 실제 가상 서버 위의 설치 전체(ufw · systemd · Docker host 네트워크 — 위 대역 실행은 명령 차례만 본다), 수리 후 실제 SSH 재접속과 활성 UFW 규칙 변경, 키 폐기 중단 후 실제 LiveKit의 응답, Caddy의 실제 인증서 발급과 443 TURN/TLS, 공인 주소에서의 TURN 중계, 서로 다른 망 두 곳의 통화, 폰. 계정 · 결제 · DNS가 owner 몫이라 만들지 않았다.

영상 · 화면 공유 · 녹화는 이 묶음이 열지 않는다(D-H7 · D-H9 · D-H15). 이 배치는 그 길을 막지 않는다 — 같은 LiveKit 표준 배포다.
