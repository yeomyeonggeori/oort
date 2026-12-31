//! 허락을 켠 서버를 다른 시험에서도 같은 꼴로 열어요(ADR-0251).
#![allow(dead_code)] // 시험마다 쓰는 도우미가 달라요.
use momo_db::{sqlx, PgPool};
use momo_server::config::AiConsentSettings;
use serde_json::{json, Value};
use uuid::Uuid;

pub const OPENAI: &str = "company:openai";

pub async fn switched_on(pool: &PgPool) -> AiConsentSettings {
    AiConsentSettings::at_start(pool, true)
        .await
        .expect("허락을 켜요")
}

/// 이 공간의 에이전트는 팀 키 하나로 OpenAI에만 보내요. 설치에 남은 키가 있어도 달라지지 않아요.
pub async fn team_sends_to_openai(su: &PgPool, ws: Uuid, by: Uuid) {
    sqlx::query(
        "INSERT INTO workspace_provider_link
           (id,workspace_id,slot_kind,position,provider,provider_format,base_url,is_direct_url,billing_org,
            allowed_models,key_source,use_team_agent_reply,use_automated_work,use_voice_transcription,
            enabled,envelope_format,envelope_body_generation,envelope_wrap_generation,envelope_master_key_ref,
            sealed_envelope,bearer_kind,bearer_last4,bearer_unsafe,revision,created_by,updated_by)
         VALUES ($1,$2,'primary',0,'custom','openai','https://api.openai.com/v1',true,'fixture','{}',
                 'workspace_team',true,false,true,true,2,1,1,'fixture',$3,'bearer','0000',false,1,$4,$4)",
    )
    .bind(Uuid::new_v4())
    .bind(ws)
    .bind(vec![1u8; 32])
    .bind(by)
    .execute(su)
    .await
    .expect("팀 키를 놓아요");
}

/// 앱이 읽는 409의 본문이에요. 받는 곳 말고는 아무것도 싣지 않아요.
pub fn refusal(keys: &[&str]) -> Value {
    let targets: Vec<Value> = keys.iter().map(|key| json!({ "key": key })).collect();
    json!({"error": {"code": "ai_consent_required", "targets": targets}})
}

pub async fn answer(su: &PgPool, ws: Uuid, member: Uuid, key: &str, allowed: bool) {
    sqlx::query(
        "INSERT INTO ai_consent (workspace_id,member_id,recipient_key,allowed,notice_version,locale,surface)
         VALUES ($1,$2,$3,$4,1,'ko','settings')
         ON CONFLICT (workspace_id,member_id,recipient_key) DO UPDATE SET allowed=excluded.allowed",
    )
    .bind(ws)
    .bind(member)
    .bind(key)
    .bind(allowed)
    .execute(su)
    .await
    .expect("허락을 남겨요");
}
