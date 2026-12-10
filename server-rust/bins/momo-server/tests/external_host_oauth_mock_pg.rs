//! #6740 — 모의 ② OAuth 호스트(격리 PG 위의 라우터 시험): MCP 인가 규격의 차례를 그대로 걸어요.
//!
//! 자격 없이 호출 → 401 읽기 → 자원 알림 문서 찾기(401이 가리키는 주소 · 경로가 붙은 주소 · 경로
//! 없는 주소 순) → 인가 서버 알림 문서 → 인가 요청(등록된 클라이언트 · 돌아갈 주소 · PKCE · 자원
//! 표시) → 사람의 동의 → 코드 교환 → 도구 목록 → 토큰 갱신 → 폐기.
//!
//! **서버 동작을 고치지 않고 걸음마다 「통과 / 끊김(상태 코드와 까닭)」을 적어요.** 기록은 맨 끝에서
//! 「지금의 답」 표와 한 번에 대조해요. 셋째 칸이 그 자리를 고칠 칸이에요.
//!
//! * 모의는 알림 문서에 적힌 주소를 글자 그대로 따라가요. 그래서 서버는 포트를 먼저 잡고 그 주소를
//!   발급자로 넣어 띄워요([`start_mock_server`]). 시험 서버(루프백) 밖의 주소가 나오면 부르지 않고
//!   「다른 출처」로 적어요.
//! * **다리 하나**: 지금은 OAuth 방식 연결을 HTTP로 만들 수 없어요(첫 걸음이 그 답을 적어요). 그래서
//!   시험이 그 연결 행을 직접 심어 건네고 나머지를 걸어요. 연결 만들기를 여는 칸이 이 다리를 HTTP로
//!   바꿔요.
//! * 사람이 보는 동의 화면은 부르지 않아요. 서버가 보낸 `Location`에서 `request=`만 읽어 사람의
//!   앱 세션으로 미리 보기 · 승인을 불러요. 돌아갈 주소(`redirect_uri`)도 부르지 않고 서버가 돌려준
//!   주소에서 코드를 읽어요.
//! * PKCE 값 · state는 돌릴 때마다 새로 만들어요. 토큰 · 코드는 기록에 남기지 않아요.
//!
//! 격리 DB에서만:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test external_host_oauth_mock_pg -- --ignored --test-threads=1
//! ```
//!
//! 이름 · 글은 모두 지어낸 것이에요.

#[path = "common/apps_pg.rs"]
mod apps_pg;
#[path = "common/external_host.rs"]
mod external_host;

use apps_pg::{ensure_schema_and_roles, momo_app_pool, seed_human, seed_workspace, superuser_pool};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use external_host::*;
use momo_db::sqlx;
use momo_db::PgPool;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const CLIENT_ID: &str = "mock-oauth-host";
/// 등록만 하고 부르지 않는 돌아갈 주소(루프백, 닫힌 포트).
const REDIRECT_URI: &str = "http://127.0.0.1:9/mock-callback";
const PRM_PREFIX: &str = "/.well-known/oauth-protected-resource";
const ASM_PATH: &str = "/.well-known/oauth-authorization-server";

struct World {
    su: PgPool,
    base: String,
    http: reqwest::Client,
    workspace: Uuid,
    admin_jwt: String,
    member_jwt: String,
    team: Uuid,
}

async fn world(oauth_on: bool) -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let base = start_mock_server(
        momo_app_pool().await,
        MockServerOptions {
            hosted_delivery_enabled: true,
            oauth_client: oauth_on.then(|| (CLIENT_ID.to_string(), REDIRECT_URI.to_string())),
            ..MockServerOptions::default()
        },
    )
    .await;
    let workspace = seed_workspace(&su).await;
    let (admin, admin_jwt) = seed_human(&su, workspace, "admin", "문가을").await;
    let (member, member_jwt) = seed_human(&su, workspace, "member", "배하람").await;
    let team = seed_open_channel(&su, workspace, &[admin, member]).await;
    World {
        su,
        base,
        http: http_client(),
        workspace,
        admin_jwt,
        member_jwt,
        team,
    }
}

impl World {
    /// 다리: OAuth 방식 연결의 시작점(`pairing_pending` · `auth_mode='oauth'` · 연결 값 없음, migration
    /// 074)과 그 전용 에이전트(멈춤 상태 — 코드 교환이 활성화해요)를 직접 심어요.
    async fn seed_oauth_connection(&self, admin: Uuid) -> Uuid {
        let agent = Uuid::new_v4();
        let handle = format!("mockoauth{}", &agent.simple().to_string()[..8]);
        sqlx::query(
            "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
             VALUES($1,$2,'agent','모의 OAuth 호스트',$3)",
        )
        .bind(agent)
        .bind(self.workspace)
        .bind(&handle)
        .execute(&self.su)
        .await
        .expect("agent member");
        sqlx::query(
            "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config) \
             VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                    '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
        )
        .bind(agent)
        .bind(self.workspace)
        .bind(admin)
        .execute(&self.su)
        .await
        .expect("agent row");
        sqlx::query(
            "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
        )
        .bind(self.workspace)
        .bind(agent)
        .execute(&self.su)
        .await
        .expect("agent membership");
        sqlx::query(
            "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
             VALUES($1,$2,$3,true)",
        )
        .bind(agent)
        .bind(self.workspace)
        .bind(admin)
        .execute(&self.su)
        .await
        .expect("agent profile");
        let connection = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO hosted_agent_connection(id,workspace_id,agent_member_id,status,auth_mode,created_by) \
             VALUES($1,$2,$3,'pairing_pending','oauth',$4)",
        )
        .bind(connection)
        .bind(self.workspace)
        .bind(agent)
        .bind(admin)
        .execute(&self.su)
        .await
        .expect("oauth connection");
        connection
    }

    async fn admin_id(&self) -> Uuid {
        sqlx::query_scalar(
            "SELECT member_id FROM workspace_membership WHERE workspace_id = $1 AND role = 'admin'",
        )
        .bind(self.workspace)
        .fetch_one(&self.su)
        .await
        .expect("the admin")
    }

    /// 시험 서버(루프백) 안의 주소인가. 밖이면 모의는 부르지 않아요.
    fn ours(&self, url: &str) -> bool {
        url == self.base || url.starts_with(&format!("{}/", self.base))
    }
}

fn pkce() -> (String, String) {
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn query_value(url: &str, key: &str) -> Option<String> {
    reqwest::Url::parse(url).ok().and_then(|parsed| {
        parsed
            .query_pairs()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.into_owned())
    })
}

/// `WWW-Authenticate`의 `resource_metadata="…"`.
fn resource_metadata(challenge: Option<&str>) -> Option<String> {
    let challenge = challenge?;
    let start = challenge.find("resource_metadata=\"")? + "resource_metadata=\"".len();
    let rest = &challenge[start..];
    Some(rest[..rest.find('"')?].to_string())
}

fn tools_note(answer: &Answer) -> String {
    let listed = answer.body["result"]["tools"]
        .as_array()
        .is_some_and(|tools| tools.iter().any(|tool| tool["name"] == "oort_inbox_read"));
    format!(
        "{} {}",
        answer.brief(),
        if listed {
            "받은함 도구 있음"
        } else {
            "받은함 도구 없음"
        }
    )
}

fn token_note(answer: &Answer) -> String {
    if answer.status == 200 {
        let bearer = answer.body["token_type"].as_str() == Some("Bearer");
        let refresh = answer.body["refresh_token"].is_string();
        format!(
            "200 {}{}",
            if bearer { "Bearer" } else { "꼴 다름" },
            if refresh {
                " · 갱신 토큰 있음"
            } else {
                ""
            }
        )
    } else {
        answer.brief()
    }
}

/// MCP 인가 규격의 차례. `bridge`는 HTTP로 만들 수 없는 OAuth 연결(시험이 심은 것)이에요.
async fn walk_oauth(w: &World, bridge: Option<Uuid>) -> Walk {
    let mut walk = Walk::default();

    // 0. 관리자가 OAuth 방식 연결을 만들 수 있나.
    let handle = format!("mockoauth{}", &Uuid::new_v4().simple().to_string()[..8]);
    let created = create_connection(
        &w.http,
        &w.base,
        w.workspace,
        &w.admin_jwt,
        &handle,
        Some("oauth"),
    )
    .await;
    walk.record("연결 만들기(OAuth 방식)", created.status.to_string());

    // 1. 자격 없이 호출.
    let anonymous = MockHost::new(&w.base, Era::Modern, None);
    let first = anonymous.list().await;
    walk.record("자격 없이 호출", first.brief());

    // 2. 자원 알림 문서 찾기: 401이 가리키는 주소 → 경로가 붙은 주소 → 경로 없는 주소.
    let mut prm: Option<Value> = None;
    let pointed = resource_metadata(first.challenge.as_deref());
    let pointed_note = match &pointed {
        None => "없음".to_string(),
        Some(url) if !w.ours(url) => "다른 출처라 묻지 않음".to_string(),
        Some(url) => {
            let answer = get_json(&w.http, url, None).await;
            if answer.status == 200 && answer.body.is_object() {
                prm = Some(answer.body.clone());
            }
            answer.status.to_string()
        }
    };
    walk.record("알림 문서 · 401이 가리키는 주소", pointed_note);
    let resource = format!("{}{PORT_PATH}", w.base);
    for (name, url) in [
        (
            "알림 문서 · 경로가 붙은 주소",
            format!("{}{PRM_PREFIX}{PORT_PATH}", w.base),
        ),
        (
            "알림 문서 · 경로 없는 주소",
            format!("{}{PRM_PREFIX}", w.base),
        ),
    ] {
        let answer = get_json(&w.http, &url, None).await;
        let note = if answer.status == 200 {
            if answer.body["resource"].as_str() == Some(resource.as_str()) {
                "200 자원 맞음"
            } else {
                "200 자원 다름"
            }
            .to_string()
        } else {
            answer.status.to_string()
        };
        if prm.is_none() && answer.status == 200 && answer.body.is_object() {
            prm = Some(answer.body.clone());
        }
        walk.record(name, note);
    }
    let Some(prm) = prm else {
        walk.record("인가 서버 알림 문서", "찾을 자원 문서 없음 — 여기서 멈춤");
        return walk;
    };

    // 3. 인가 서버 알림 문서.
    let Some(issuer) = prm["authorization_servers"][0].as_str().map(str::to_string) else {
        walk.record(
            "인가 서버 알림 문서",
            "자원 문서에 인가 서버 없음 — 여기서 멈춤",
        );
        return walk;
    };
    if !w.ours(&issuer) {
        walk.record("인가 서버 알림 문서", "다른 출처라 묻지 않음 — 여기서 멈춤");
        return walk;
    }
    let metadata = get_json(&w.http, &format!("{issuer}{ASM_PATH}"), None).await;
    let s256 = metadata.body["code_challenge_methods_supported"]
        .as_array()
        .is_some_and(|methods| methods.iter().any(|method| method == "S256"));
    walk.record(
        "인가 서버 알림 문서",
        format!(
            "{} {}",
            metadata.status,
            if s256 { "S256 있음" } else { "S256 없음" }
        ),
    );
    walk.record(
        "스스로 등록(DCR) 끝점",
        if metadata.body["registration_endpoint"].is_string() {
            "있음"
        } else {
            "없음"
        },
    );
    walk.record(
        "주소 꼴 클라이언트 문서(CIMD)",
        if metadata.body["client_id_metadata_document_supported"] == json!(true) {
            "있음"
        } else {
            "없음"
        },
    );
    let endpoint = |key: &str| {
        metadata.body[key]
            .as_str()
            .filter(|url| w.ours(url))
            .map(str::to_string)
    };
    let (Some(authorize), Some(token), Some(revoke)) = (
        endpoint("authorization_endpoint"),
        endpoint("token_endpoint"),
        endpoint("revocation_endpoint"),
    ) else {
        walk.record("인가 요청", "끝점이 없거나 다른 출처 — 여기서 멈춤");
        return walk;
    };

    // 4. 인가 요청. 먼저 운영자 목록에 없는 클라이언트, 그다음 등록된 클라이언트.
    let (verifier, challenge) = pkce();
    let state = format!("mockstate{}", Uuid::new_v4().simple());
    let scope = HOSTED_SCOPES.join(" ");
    let prm_resource = prm["resource"].as_str().unwrap_or_default().to_string();
    let authorize_with = |client_id: &'static str| {
        w.http.get(&authorize).query(&[
            ("response_type", "code"),
            ("client_id", client_id),
            ("redirect_uri", REDIRECT_URI),
            ("scope", scope.as_str()),
            ("state", state.as_str()),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
            ("resource", prm_resource.as_str()),
        ])
    };
    let stranger = answer_of(
        authorize_with("mock-unregistered-host")
            .send()
            .await
            .expect("authorize responds"),
    )
    .await;
    walk.record(
        "인가 요청 · 등록 안 된 클라이언트",
        format!(
            "{}{}",
            stranger.brief(),
            if stranger.location.is_some() {
                " · 돌려보냄"
            } else {
                ""
            }
        ),
    );
    let asked = answer_of(
        authorize_with(CLIENT_ID)
            .send()
            .await
            .expect("authorize responds"),
    )
    .await;
    let envelope = asked
        .location
        .as_deref()
        .filter(|location| location.starts_with(&format!("{}{CONSENT_PATH}", w.base)))
        .and_then(|location| query_value(location, "request"));
    walk.record(
        "인가 요청 · 등록된 클라이언트",
        format!(
            "{} {}",
            asked.status,
            if envelope.is_some() {
                "동의 화면으로"
            } else {
                "동의 화면 아님"
            }
        ),
    );
    let (Some(envelope), Some(connection)) = (envelope, bridge) else {
        walk.record("사람의 동의", "요청이나 연결이 없음 — 여기서 멈춤");
        return walk;
    };

    // 5. 사람의 동의.
    let approve_url = format!(
        "{}/v1/workspaces/{}/oauth/authorization-requests/approve",
        w.base, w.workspace
    );
    let decision = json!({
        "request": envelope,
        "connectionId": connection,
        "approvedScopes": HOSTED_SCOPES,
        "approvedChannelIds": [w.team],
    });
    let by_member = post_json(&w.http, &approve_url, &w.member_jwt, &decision).await;
    walk.record("동의 · 관리자 아닌 멤버", by_member.status.to_string());
    let preview = w
        .http
        .get(format!(
            "{}/v1/workspaces/{}/oauth/authorization-requests/preview",
            w.base, w.workspace
        ))
        .query(&[("request", envelope.as_str())])
        .bearer_auth(&w.admin_jwt)
        .send()
        .await
        .expect("preview responds");
    let preview = answer_of(preview).await;
    let listed = preview.body["candidates"].as_array().is_some_and(|rows| {
        rows.iter()
            .any(|row| row["connectionId"].as_str() == Some(connection.to_string().as_str()))
    });
    walk.record(
        "동의 미리 보기 · 관리자",
        format!(
            "{} {}",
            preview.status,
            if listed {
                "후보 있음"
            } else {
                "후보 없음"
            }
        ),
    );
    let by_admin = post_json(&w.http, &approve_url, &w.admin_jwt, &decision).await;
    let redirect = by_admin.body["redirectTo"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let code = query_value(&redirect, "code");
    walk.record(
        "동의 · 관리자",
        format!(
            "{} {} · {} · {}",
            by_admin.status,
            if code.is_some() {
                "코드 있음"
            } else {
                "코드 없음"
            },
            if query_value(&redirect, "state").as_deref() == Some(state.as_str()) {
                "state 같음"
            } else {
                "state 다름"
            },
            if query_value(&redirect, "iss").as_deref() == Some(issuer.as_str()) {
                "iss 같음"
            } else {
                "iss 없음"
            }
        ),
    );
    let Some(code) = code else {
        return walk;
    };

    // 6. 코드 교환.
    let issued = post_form(
        &w.http,
        &token,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", &code),
            ("code_verifier", &verifier),
            ("redirect_uri", REDIRECT_URI),
            ("resource", &prm_resource),
        ],
    )
    .await;
    walk.record("코드 교환", token_note(&issued));
    let (Some(access), Some(refresh)) = (
        issued.body["access_token"].as_str().map(str::to_string),
        issued.body["refresh_token"].as_str().map(str::to_string),
    ) else {
        return walk;
    };

    // 7. 도구 목록.
    let host = MockHost::new(&w.base, Era::Modern, Some(&access));
    walk.record("도구 목록", tools_note(&host.list().await));

    // 8. 토큰 갱신.
    let renewed = post_form(
        &w.http,
        &token,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", CLIENT_ID),
            ("refresh_token", &refresh),
            ("resource", &prm_resource),
        ],
    )
    .await;
    walk.record("토큰 갱신", token_note(&renewed));
    walk.record("갱신 뒤 옛 접근 토큰", host.list().await.brief());
    let (Some(access), Some(refresh)) = (
        renewed.body["access_token"].as_str().map(str::to_string),
        renewed.body["refresh_token"].as_str().map(str::to_string),
    ) else {
        return walk;
    };
    let host = host.with_bearer(Some(&access));
    walk.record("갱신 뒤 새 접근 토큰", tools_note(&host.list().await));

    // 9. 폐기.
    let revoked = post_form(
        &w.http,
        &revoke,
        &[("token", refresh.as_str()), ("client_id", CLIENT_ID)],
    )
    .await;
    walk.record("폐기", revoked.status.to_string());
    walk.record("폐기 뒤 접근 토큰", host.list().await.brief());
    walk
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_oauth_host_walks_the_mcp_authorization_order_on_an_enabled_server() {
    let w = world(true).await;
    let bridge = w.seed_oauth_connection(w.admin_id().await).await;
    walk_oauth(&w, Some(bridge)).await.assert_matches(
        "모의 ② OAuth 호스트 · 켠 서버",
        &[
            (
                "연결 만들기(OAuth 방식)",
                "400",
                "끊김 — OAuth 연결 만들기 칸",
            ),
            ("자격 없이 호출", "401 challenge", ""),
            (
                "알림 문서 · 401이 가리키는 주소",
                "없음",
                "끊김 — OAuth 전용 호스트 맞춤 칸(401에 알림 문서 주소)",
            ),
            ("알림 문서 · 경로가 붙은 주소", "200 자원 맞음", ""),
            (
                "알림 문서 · 경로 없는 주소",
                "404",
                "끊김 — OAuth 전용 호스트 맞춤 칸(경로 없는 주소)",
            ),
            ("인가 서버 알림 문서", "200 S256 있음", ""),
            (
                "스스로 등록(DCR) 끝점",
                "없음",
                "결정 문서(클라이언트 등록) — 지금은 비목표",
            ),
            (
                "주소 꼴 클라이언트 문서(CIMD)",
                "없음",
                "결정 문서(클라이언트 등록) — 지금은 비목표",
            ),
            (
                "인가 요청 · 등록 안 된 클라이언트",
                "400 invalid_client",
                "설계상 — 운영자 목록에 적어야 함",
            ),
            ("인가 요청 · 등록된 클라이언트", "302 동의 화면으로", ""),
            (
                "동의 · 관리자 아닌 멤버",
                "404",
                "팀원 호출 칸(개인 연결의 주인 승인)",
            ),
            ("동의 미리 보기 · 관리자", "200 후보 있음", ""),
            ("동의 · 관리자", "200 코드 있음 · state 같음 · iss 같음", ""),
            ("코드 교환", "200 Bearer · 갱신 토큰 있음", ""),
            ("도구 목록", "200 받은함 도구 있음", ""),
            ("토큰 갱신", "200 Bearer · 갱신 토큰 있음", ""),
            ("갱신 뒤 옛 접근 토큰", "401 invalid_token", "설계상"),
            ("갱신 뒤 새 접근 토큰", "200 받은함 도구 있음", ""),
            ("폐기", "200", ""),
            ("폐기 뒤 접근 토큰", "401 invalid_token", "설계상"),
        ],
    );
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_same_walk_on_a_default_server_stops_at_discovery() {
    let w = world(false).await;
    let mut walk = walk_oauth(&w, None).await;
    let authorize = get_json(
        &w.http,
        &format!("{}/v1/oauth/authorize?client_id={CLIENT_ID}", w.base),
        None,
    )
    .await;
    walk.record("인가 끝점(바로 부름)", authorize.status.to_string());
    walk.assert_matches(
        "모의 ② OAuth 호스트 · 기본 서버(OAuth 꺼짐)",
        &[
            (
                "연결 만들기(OAuth 방식)",
                "400",
                "끊김 — OAuth 연결 만들기 칸",
            ),
            ("자격 없이 호출", "401 challenge", ""),
            (
                "알림 문서 · 401이 가리키는 주소",
                "없음",
                "설계상 — 꺼진 서버는 알리지 않음",
            ),
            (
                "알림 문서 · 경로가 붙은 주소",
                "404",
                "설계상 — 운영자가 켜야 함",
            ),
            ("알림 문서 · 경로 없는 주소", "404", "설계상"),
            (
                "인가 서버 알림 문서",
                "찾을 자원 문서 없음 — 여기서 멈춤",
                "",
            ),
            ("인가 끝점(바로 부름)", "404", "설계상"),
        ],
    );
}
