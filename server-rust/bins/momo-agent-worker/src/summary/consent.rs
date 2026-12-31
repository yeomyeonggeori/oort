//! 한 번 보낼 글과 그 근거를 함께 골라요. 회사나 허락은 다음 호출까지 기억하지 않아요.

use super::{
    AgentWorker, EvidenceRef, HashSet, JobOutcome, Loaded, Material, Pass, RollupInput, Source,
    SweepStats,
};
use momo_agent::memory as mem;
use momo_db::DbError;
use momo_settings::{
    ai_consent::ai_consent_is_on_in_tx, resolve_ai_recipient, AiDestination, AiRecipient,
};
use uuid::Uuid;

/// 이번 채널을 처리하면서 저장까지 마친 요약이에요.
pub(super) struct Saved {
    pub body: String,
    pub evidence: Vec<EvidenceRef>,
}

pub(super) fn recipient(url: &str, origins: &str) -> Option<AiRecipient> {
    let target = resolve_ai_recipient(AiDestination::Address(url))?;
    if target.key.ends_with(".invalid") {
        return None;
    }
    // 앱과 같이 회사가 알려지지 않은 주소만 직접 처리 대상으로 인정해요.
    if target.key.starts_with("host:")
        && origins.split(',').any(|raw| {
            let raw = raw.trim().trim_end_matches('/');
            let Some(origin) = momo_settings::url_origin(raw) else {
                return false;
            };
            let short = if origin.starts_with("https://") {
                origin.strip_suffix(":443")
            } else {
                origin.strip_suffix(":80")
            };
            (raw.eq_ignore_ascii_case(&origin)
                || short.is_some_and(|s| raw.eq_ignore_ascii_case(s)))
                && momo_settings::same_origin(&origin, url)
        })
    {
        return resolve_ai_recipient(AiDestination::Local);
    }
    Some(target)
}

impl AgentWorker {
    pub(super) async fn consent_on(&self, ws: Uuid) -> Result<bool, DbError> {
        self.read_tx(ws, move |conn| Box::pin(ai_consent_is_on_in_tx(conn, ws)))
            .await
    }

    pub(super) async fn allowed_ids(
        &self,
        pass: &Pass,
        target: &AiRecipient,
        evidence: Vec<EvidenceRef>,
    ) -> Result<HashSet<Uuid>, DbError> {
        let (ws, ch) = (pass.ws, pass.ch);
        let target = target.clone();
        self.read_tx(ws, move |conn| {
            Box::pin(async move {
                mem::summary_allowed_ids(
                    conn,
                    ws,
                    ch,
                    &evidence,
                    &target.key,
                    target.notice_version(),
                )
                .await
            })
        })
        .await
    }

    /// 토큰을 기다리는 동안 적용일이 지나거나 누군가 허락을 거뒀다면 옛 입력을 버려요.
    pub(super) async fn still_allowed(
        &self,
        pass: &Pass,
        target: Option<&AiRecipient>,
        loaded: &Loaded,
    ) -> Result<bool, DbError> {
        match target {
            None => Ok(!self.consent_on(pass.ws).await?),
            Some(target) => {
                let allowed = self
                    .allowed_ids(pass, target, loaded.evidence.clone())
                    .await?;
                Ok(loaded
                    .evidence
                    .iter()
                    .all(|e| allowed.contains(&e.message_id)))
            }
        }
    }

    /// 하위 요약을 읽는 함수는 근거 번호를 주지 않아요. 구간으로 근거를 짐작하지 않고,
    /// 이번에 저장한 본문과 근거를 확인할 수 없으면 같은 한도 안에서 다시 만들어요.
    pub(super) async fn prepare_rollup(
        &self,
        pass: &mut Pass,
        target: &AiRecipient,
        loaded: &mut Loaded,
        stats: &mut SweepStats,
    ) -> Result<(), DbError> {
        let Material::Digests(inputs) = &mut loaded.material else {
            return Ok(());
        };
        let mut rebuilt = false;
        let known = inputs
            .iter()
            .filter_map(|i| pass.saved.get(&i.id))
            .flat_map(|s| s.evidence.iter().copied())
            .collect();
        let allowed = self.allowed_ids(pass, target, known).await?;
        let mut skipped = HashSet::new();
        for input in inputs.iter() {
            if pass.saved.get(&input.id).is_some_and(|saved| {
                saved.body == input.body
                    && saved
                        .evidence
                        .iter()
                        .all(|e| allowed.contains(&e.message_id))
            }) {
                continue;
            }
            let (from_seq, to_seq) = (input.from_seq, input.to_seq);
            let child = match input.level.as_str() {
                "window" => Source::Range {
                    thread: None,
                    from_seq,
                    to_seq,
                },
                "day" if loaded.level == "week" => Source::Rollup {
                    level: "day",
                    from_seq,
                    to_seq,
                },
                _ => {
                    skipped.insert(input.id);
                    continue;
                }
            };
            // 주 → 일 → 창으로만 내려가요. 매번 보낼 주소와 하루 한도를 다시 확인해요.
            match Box::pin(self.run_job(pass, child, stats)).await {
                JobOutcome::Applied => {
                    rebuilt = true;
                    stats.regenerated += 1;
                }
                JobOutcome::LeaseHeld | JobOutcome::Switched | JobOutcome::NotConfigured => {
                    inputs.clear();
                    break;
                }
                _ => {
                    skipped.insert(input.id);
                }
            }
        }
        if rebuilt && !inputs.is_empty() {
            let ids: HashSet<_> = inputs.iter().map(|i| i.id).collect();
            let (ws, ch, level, from, to) = (
                pass.ws,
                pass.ch,
                loaded.level,
                loaded.from_seq,
                loaded.to_seq,
            );
            *inputs = mem::with_memory_tx(&self.pool, ws, move |conn| {
                Box::pin(async move { mem::rollup_inputs(conn, ch, None, level, from, to).await })
            })
            .await?;
            inputs.retain(|i| ids.contains(&i.id));
        }
        // 다시 만드는 동안 받는 곳이 달라졌을 수도 있어요. 부모 요약의 회사로 판단해요.
        let known = inputs
            .iter()
            .filter_map(|i| pass.saved.get(&i.id))
            .flat_map(|s| s.evidence.iter().copied())
            .collect();
        let allowed = self.allowed_ids(pass, target, known).await?;
        let mut seen = HashSet::new();
        loaded.evidence.clear();
        inputs.retain(|input: &RollupInput| {
            let Some(saved) = pass.saved.get(&input.id) else {
                return false;
            };
            if skipped.contains(&input.id)
                || saved.body != input.body
                || !saved
                    .evidence
                    .iter()
                    .all(|e| allowed.contains(&e.message_id))
            {
                return false;
            }
            loaded.evidence.extend(
                saved
                    .evidence
                    .iter()
                    .filter(|e| seen.insert(e.message_id))
                    .copied(),
            );
            true
        });
        loaded.source_digests = inputs.iter().map(|i| i.id).collect();
        loaded.read_at = self
            .read_tx(pass.ws, |conn| Box::pin(mem::read_clock(conn)))
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_declared_unknown_origins_are_local() {
        let origins = "https://api.openai.com, https://local.example/, https://bad.example/path";
        for (url, key) in [
            ("https://api.openai.com/v1", "company:openai"),
            ("https://local.example/v1", "local"),
            ("http://local.example/v1", "host:local.example"),
            ("https://local.example:8443", "host:local.example"),
            ("https://bad.example/path", "host:bad.example"),
        ] {
            assert_eq!(recipient(url, origins).unwrap().key, key);
        }
        assert!(recipient("?", origins).is_none());
    }
}
