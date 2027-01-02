//! The next of the team's keys takes over (#8099, ADR-0135 증보 2027-01-02 KR).
//!
//! `OORT_KEY_RELAY_ENABLED` opens it. What is asked, in what order and for which model is settled in
//! [`momo_settings::key_relay`]; here it is done. Whoever asks a model — an agent's answer, 코메토's, the first greeting,
//! the summaries — resolves a transport that carries its [`Relay`], and after a failure asks [`AgentWorker::relay_next`],
//! the one place that says whether the same request may go out again, and where.
//!
//! Only what cost nothing, or is sent again today as well, opens the next key (KR3). No ledger is written: nothing is
//! reserved, so any number of turns may meet a refused key at once.

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use momo_agent::is_placeholder_model_name;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{sqlx, with_provider_link_admin_tx, with_tenant_tx, DbError};
use momo_settings::ai_consent::ai_consent_is_on_in_tx;
use momo_settings::key_relay::{
    self as keys, company_key, in_order, model_label, stand_ins, KeyFacts, KeyStatus,
};
use momo_settings::{
    answering_row, preset_at, read_chain, read_default_ai, read_link, redacted_endpoint_label,
    DefaultAiRole, PROVIDER_PRESETS,
};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::provider::{
    wire_sees_images, ChatCompletion, ChatUsage, ProviderEndpoint, ProviderError, ProviderWire,
    StatusAnswer,
};
use crate::team_ai::wait_that_fits;
use crate::{AgentWorker, ResolvedTransport, RunLiveness};

pub(crate) const MOVED_AUDIT: &str = "provider.cascade.fallback";
/// Below this nothing more is sent: no answer fits.
const ROOM_FOR_AN_ANSWER: Duration = Duration::from_secs(3);
/// How long a model that is overloaded is left alone before it is asked once more.
const BREATH: Duration = Duration::from_secs(1);

// --- what came back -----------------------------------------------------------------------------

tokio::task_local! {
    static SIGNS: Arc<Signs>;
}

/// What one request has brought, told by the wire itself. An error does not say it: by then an answer that had begun and
/// one that never did look alike, and of a company's own words only the first 300 characters are left.
#[derive(Default)]
pub(crate) struct Signs {
    /// What the company writes of a failure is not passed on: one of its words we know, and the number.
    in_codes: bool,
    began: AtomicBool,
    ruled: AtomicBool,
    overloaded: AtomicBool,
    said: Mutex<Said>,
}

/// The structured part of a refusal. None of it is kept, logged or shown.
#[derive(Default, Clone)]
struct Said {
    kind: String,
    code: String,
    detail: String,
    limit: String,
    low_balance: bool,
}

impl Signs {
    pub(crate) fn of(transport: &ResolvedTransport) -> Arc<Signs> {
        Arc::new(Signs {
            in_codes: transport.relay.is_some(),
            ..Signs::default()
        })
    }

    pub(crate) fn began(&self) -> bool {
        self.began.load(Ordering::SeqCst)
    }

    fn said(&self) -> Said {
        let said = self.said.lock().unwrap_or_else(PoisonError::into_inner);
        said.clone()
    }
}

/// The company has begun: it counts what was sent, or something of an answer is here — words, a thought, a tool call, a
/// search it ran.
pub(crate) fn note_began() {
    let _ = SIGNS.try_with(|signs| signs.began.store(true, Ordering::SeqCst));
}

/// The company answered 200 and then said that it failed.
pub(crate) fn note_ruled(kind: &str) {
    let _ = SIGNS.try_with(|signs| {
        signs.ruled.store(true, Ordering::SeqCst);
        let overloaded = kind == "overloaded_error";
        signs.overloaded.fetch_or(overloaded, Ordering::SeqCst);
        let mut said = signs.said.lock().unwrap_or_else(PoisonError::into_inner);
        said.kind = kind.to_string();
    });
}

/// The whole body of an answer that is not 200.
pub(crate) fn note_refusal(body: &str) {
    let _ = SIGNS.try_with(|signs| {
        let Ok(body) = serde_json::from_str::<Value>(body) else {
            return;
        };
        let error = body.get("error").unwrap_or(&body);
        let word = |at: &str| {
            let word = error.pointer(at).and_then(Value::as_str);
            word.unwrap_or_default().trim().to_ascii_lowercase()
        };
        *signs.said.lock().unwrap_or_else(PoisonError::into_inner) = Said {
            kind: word("/type"),
            code: word("/code"),
            detail: word("/details/error_code"),
            limit: word("/metadata/limit_source"),
            low_balance: word("/message").contains("credit balance is too low"),
        };
    });
}

/// Ask, and hear what comes of it.
pub(crate) async fn watched(
    signs: &Arc<Signs>,
    ask: impl Future<Output = Result<ChatCompletion, ProviderError>>,
) -> Result<ChatCompletion, ProviderError> {
    let answer = SIGNS.scope(Arc::clone(signs), ask).await;
    if !signs.in_codes {
        return answer;
    }
    answer.map_err(|error| in_codes(error, &signs.said()))
}

/// The words of a company's errors that may be written down. They are ours to compare with and say nothing of a key.
const KNOWN_WORDS: [&str; 27] = [
    "api_error",
    "api_key_spend_limit_exceeded",
    "authentication_error",
    "billing_error",
    "billing_hard_limit_reached",
    "context_length_exceeded",
    "credit_balance_exhausted",
    "insufficient_quota",
    "invalid_api_key",
    "invalid_request_error",
    "model_not_found",
    "not_found_error",
    "organization_spend_limit_exceeded",
    "organization_usage_limit_exceeded",
    "overloaded_error",
    "permission_error",
    "project_spend_limit_exceeded",
    "rate_limit_error",
    "rate_limit_exceeded",
    "request_too_large",
    "requests",
    "requests_per_minute_exceeded",
    "server_error",
    "server_is_overloaded",
    "timeout_error",
    "tokens",
    "tokens_per_minute_exceeded",
];

/// `error` without a word of the company's own. A body may hold the key it refuses, cut wherever it was cut, so none of it
/// goes on: what is known of it is written anew, in the form the readers of a failure look for.
fn in_codes(error: ProviderError, said: &Said) -> ProviderError {
    let known = |word: &str| KNOWN_WORDS.iter().find(|known| **known == word).copied();
    let kind = known(&said.kind).unwrap_or("error");
    match error {
        ProviderError::HttpStatus(status, answer) => {
            let mut told = serde_json::Map::new();
            told.extend(known(&said.kind).map(|word| ("type".to_string(), json!(word))));
            told.extend(known(&said.code).map(|word| ("code".to_string(), json!(word))));
            if said.low_balance {
                told.insert("message".to_string(), json!("credit balance is too low"));
            }
            let text = match told.is_empty() {
                true => String::new(),
                false => json!({ "error": told }).to_string(),
            };
            ProviderError::HttpStatus(status, StatusAnswer { text, ..answer })
        }
        ProviderError::Unreachable(_) if !said.kind.is_empty() => {
            ProviderError::Unreachable(kind.to_string())
        }
        ProviderError::ErrorEnvelope(_) => ProviderError::ErrorEnvelope(kind.to_string()),
        ProviderError::InvalidResponse(_) => {
            ProviderError::InvalidResponse("not an answer this wire reads".to_string())
        }
        // What is left are our own words: the transport's, the deadline's, the guard's.
        ours => ours,
    }
}

/// [`watched`] for an answer that somebody else could give: after `patience` without a sign of one it is given up.
/// `None` waits to the end. Only a wire that streams shows a sign before the whole answer is there.
pub(crate) async fn watched_for(
    signs: &Arc<Signs>,
    patience: Option<Duration>,
    ask: impl Future<Output = Result<ChatCompletion, ProviderError>>,
) -> Result<ChatCompletion, ProviderError> {
    let ask = watched(signs, ask);
    let Some(patience) = patience else {
        return ask.await;
    };
    tokio::pin!(ask);
    match tokio::time::timeout(patience, &mut ask).await {
        Ok(answer) => answer,
        Err(_) if signs.began() => ask.await,
        Err(_) => Err(ProviderError::TimedOut("no sign of an answer".to_string())),
    }
}

/// `ask`, for no longer than `cut`.
pub(crate) async fn within(
    cut: Option<Duration>,
    ask: impl Future<Output = Result<ChatCompletion, ProviderError>>,
) -> Result<ChatCompletion, ProviderError> {
    let Some(cut) = cut else {
        return ask.await;
    };
    tokio::time::timeout(cut, ask).await.unwrap_or_else(|_| {
        Err(ProviderError::TimedOut(
            "the time of this answer is over".to_string(),
        ))
    })
}

/// As much as a call that was given up can have cost.
pub(crate) fn lost_call(prompt_chars: usize, max_output: i32) -> ChatUsage {
    ChatUsage {
        prompt_tokens: i32::try_from(prompt_chars / 3 + 1).unwrap_or(i32::MAX),
        completion_tokens: max_output,
        cached_tokens: 0,
        reasoning_tokens: 0,
    }
}

/// Why a request may go out again somewhere else. Everything else ends it, as it does without this module.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fault {
    Rejected,
    NoCredit,
    /// 402 and not a word of why. Nothing was paid, and nothing is known of the key.
    Unpaid,
    /// So many a minute, and Anthropic said so: a refusal it does not charge for
    /// (<https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage>, read 2027-01-02), against a
    /// limit that is one organization's. No other company is known to do both.
    RateLimited,
    Busy,
    ModelGone,
    NoAnswer,
}

impl Fault {
    fn as_str(self) -> &'static str {
        match self {
            Fault::Rejected => "key_rejected",
            Fault::NoCredit => "key_no_credit",
            Fault::Unpaid => "key_unpaid",
            Fault::RateLimited => "key_rate_limited",
            Fault::Busy => "model_busy",
            Fault::ModelGone => "model_gone",
            Fault::NoAnswer => "no_answer",
        }
    }

    /// The model cannot answer, and nothing is wrong with the key.
    fn is_the_models(self) -> bool {
        matches!(self, Fault::Busy | Fault::ModelGone)
    }

    /// For the line under an answer: what was wrong with the model, or that it was the key.
    fn for_the_reader(self) -> &'static str {
        match self.is_the_models() {
            true => self.as_str(),
            false => "key_changed",
        }
    }
}

const NOTHING_LEFT: [&str; 7] = [
    "insufficient_quota",
    "credit_balance_exhausted",
    "billing_hard_limit_reached",
    "organization_spend_limit_exceeded",
    "project_spend_limit_exceeded",
    "api_key_spend_limit_exceeded",
    "organization_usage_limit_exceeded",
];
const OPENROUTER_BUDGETS: [&str; 3] = [
    "openrouter_guardrail_budget",
    "openrouter_workspace_budget",
    "openrouter_key_limit",
];

/// Read a failure by what the company said in a structured form, never by its sentences (but for the one Anthropic has for
/// an empty balance).
fn fault_of(error: &ProviderError, signs: &Signs, endpoint: &ProviderEndpoint) -> Option<Fault> {
    if signs.began() {
        return None;
    }
    let said = signs.said();
    let (kind, code) = (said.kind.as_str(), said.code.as_str());
    match error {
        ProviderError::HttpStatus(status, _) => {
            // What it says of the balance comes before the number. A 403 is a no, whatever it says.
            let empty = matches!(status, 400 | 402 | 429)
                && (matches!(kind, "billing_error" | "insufficient_quota")
                    || NOTHING_LEFT.contains(&code)
                    || said.detail == "enforced_spend_limit_reached"
                    || OPENROUTER_BUDGETS.contains(&said.limit.as_str())
                    || said.low_balance);
            let claude = endpoint.wire == ProviderWire::AnthropicMessages;
            let anthropic =
                preset_at(&endpoint.base_url).is_some_and(|company| company.id == "anthropic");
            match *status {
                _ if empty => Some(Fault::NoCredit),
                401 => Some(Fault::Rejected),
                402 if said.limit != "openrouter_in_flight_budget" => Some(Fault::Unpaid),
                429 if anthropic && kind == "rate_limit_error" => Some(Fault::RateLimited),
                529 => Some(Fault::Busy),
                503 if kind == "overloaded_error" || code == "server_is_overloaded" => {
                    Some(Fault::Busy)
                }
                404 if (claude && kind == "not_found_error") || code == "model_not_found" => {
                    Some(Fault::ModelGone)
                }
                _ => None,
            }
        }
        _ if signs.overloaded.load(Ordering::SeqCst) => Some(Fault::Busy),
        _ if signs.ruled.load(Ordering::SeqCst) => None,
        ProviderError::Unreachable(_) | ProviderError::TimedOut(_) => Some(Fault::NoAnswer),
        _ => None,
    }
}

// --- the keys of one answer ---------------------------------------------------------------------

/// A key as it stands in the order, and the model it is asked for.
#[derive(Debug, Clone)]
struct Place {
    id: Uuid,
    facts: KeyFacts,
    model: String,
    status: KeyStatus,
    rests: bool,
}

/// What is left to try for one answer. It rides in the transport it opened.
#[derive(Debug, Clone)]
pub(crate) struct Relay {
    /// The model that was picked, or the first key's, and where that is.
    asked: String,
    asked_at: String,
    only_asked: bool,
    allowed: Option<Vec<String>>,
    here: Place,
    to_come: VecDeque<Place>,
    lower: Option<VecDeque<&'static str>>,
    asked_again: bool,
    waited: bool,
    no_answer: bool,
    locked: bool,
    changed: Option<&'static str>,
}

impl Relay {
    /// The name its key is asked for now.
    pub(crate) fn model(&self) -> &str {
        &self.here.model
    }

    /// From here on the key and the model stay: something was read or done on them.
    pub(crate) fn lock(&mut self) {
        self.locked = true;
    }

    /// Could somebody else still answer a request that gets no answer?
    pub(crate) fn could_move_on(&self) -> bool {
        !self.locked && !self.no_answer && !self.to_come.is_empty()
    }

    /// `props.model_swap`: another model than the one that was picked is answering, or another company.
    pub(crate) fn swap(&self) -> Option<Value> {
        let here = &self.here.facts.base_url;
        let moved = company_key(here) != company_key(&self.asked_at);
        // An address of somebody's own is the operator's to know.
        let company = |url: &str| preset_at(url).map(|company| company.label);
        (moved || self.here.model != self.asked).then(|| {
            json!({
                "asked": self.asked,
                "asked_label": model_label(&self.asked),
                "asked_company": company(&self.asked_at),
                "answered": self.here.model,
                "answered_label": model_label(&self.here.model),
                "answered_company": company(here),
                "reason": self.changed.unwrap_or("key_changed"),
            })
        })
    }

    fn may_use(&self, model: &str) -> bool {
        self.allowed
            .as_ref()
            .is_none_or(|names| names.iter().any(|name| name == model))
    }

    /// The next of the same company's models below this one.
    fn step_down(&mut self) -> Option<&'static str> {
        if self.only_asked {
            return None;
        }
        let mut lower = self
            .lower
            .take()
            .unwrap_or_else(|| stand_ins(&self.here.facts.base_url, &self.here.model).into());
        let facts = &self.here.facts;
        let listed = |model: &str| {
            facts.models.is_empty()
                || facts.models_partial
                || facts.models.iter().any(|name| name == model)
        };
        let next = loop {
            match lower.pop_front() {
                Some(model) if !listed(model) || !self.may_use(model) => {}
                other => break other,
            }
        };
        self.lower = Some(lower);
        next
    }
}

/// Who asks, and for what.
pub(crate) struct Asking {
    pub workspace_id: Uuid,
    /// The model on the job, a word of ours among them.
    pub model: String,
    /// The agent follows 「기본 AI」: the model on its row comes before the job's.
    pub row: Option<DefaultAiRole>,
    /// Whose 「고른 모델로만 답하기」 is read.
    pub agent: Option<Uuid>,
    pub allowed: Option<Vec<String>>,
    /// Who asked for it (ADR-0251 5절).
    pub requester: Option<Uuid>,
    /// What is sent is chosen after this, by who gets it: it needs no leave here. Only a channel's summary does that.
    pub picks_by_recipient: bool,
    /// This goes out. Somebody who only wants to know whether there is a model takes no key's retry.
    pub sends: bool,
}

pub(crate) enum First {
    /// Not this module's: the switch is off, or the installation has no key for it.
    NotHere,
    /// The transport and the name that was picked, if one was.
    Ready(Box<ResolvedTransport>, Option<String>),
    /// There are keys and none opens.
    Closed,
    ReadFailed(String),
}

/// Whatever else has to hold before the same words go out once more.
pub(crate) type Again<'a> =
    dyn Fn() -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> + Send + Sync + 'a;

/// How things stand for the request that failed.
pub(crate) struct Standing<'a> {
    pub workspace_id: Uuid,
    pub run_id: Option<Uuid>,
    pub requester: Option<Uuid>,
    /// What is left of the one time all the keys share.
    pub left: Duration,
    pub images: bool,
    /// Losing an answer is made good with the next key once, and by a job that has not been tried before.
    pub first_try: bool,
    /// The caller has waited out a refusal for so many a minute.
    pub waited: bool,
    /// Nobody asked for this, and what is in it was settled for the company it goes to: another one is for the next round.
    pub same_company: bool,
    pub again: Option<&'a Again<'a>>,
}

impl AgentWorker {
    /// The first key that can be asked (KR5, KR7).
    pub(crate) async fn relay_first(&self, asking: Asking) -> First {
        if !self.config.key_relay_enabled {
            return First::NotHere;
        }
        // A subscription's login is renewed and not replaced; none of this is for it.
        if self.resolve_transport().await.is_oauth() {
            return First::NotHere;
        }
        if self.check_vault_epoch_gate().await.is_err() {
            return First::Closed;
        }
        let ws = asking.workspace_id;
        let agent = asking.agent;
        let read = with_provider_link_admin_tx(&self.pool, ws, move |conn| {
            Box::pin(async move {
                let only: Option<bool> = sqlx::query_scalar(
                    "SELECT model_only FROM agent WHERE member_id = $1 AND workspace_id = $2",
                )
                .bind(agent)
                .bind(ws)
                .fetch_optional(&mut *conn)
                .await?;
                Ok((
                    read_link(conn).await?,
                    read_chain(conn).await?,
                    read_default_ai(conn).await?,
                    keys::read_key_states(conn).await?,
                    sqlx::query_scalar::<_, chrono::DateTime<chrono::Utc>>("SELECT now()")
                        .fetch_one(conn)
                        .await?,
                    only.unwrap_or(false),
                ))
            })
        })
        .await;
        let (link, chain, rows, mut states, now, only_asked) = match read {
            Ok(read) => read,
            Err(error) => return First::ReadFailed(error.to_string()),
        };
        let stored = link
            .iter()
            .map(|link| (link.credential_id, 0, link.base_url.clone()))
            .chain(
                (chain.iter().filter(|entry| entry.enabled))
                    .map(|entry| (entry.id, entry.position, entry.base_url.clone())),
            )
            .map(|(id, position, url)| (id, position, url, states.remove(&id).unwrap_or_default()))
            .collect::<Vec<_>>();
        if stored.is_empty() {
            return First::NotHere;
        }
        let stored = in_order(stored, |(_, position, _, state)| {
            (state.sort_order, *position)
        });
        let facts: Vec<KeyFacts> = stored
            .iter()
            .map(|(_, _, url, state)| KeyFacts {
                base_url: url.clone(),
                models: state.models.clone(),
                models_partial: state.models_partial,
            })
            .collect();

        let a_name = |name: &str| {
            let name = name.trim();
            (!name.is_empty() && !is_placeholder_model_name(name)).then(|| name.to_string())
        };
        let picked = asking
            .row
            .and_then(|role| answering_row(&rows, role)?.model_id.clone())
            .or_else(|| a_name(&asking.model));
        let agent_model = a_name(&self.config.default_model);
        let placeholder = match asking.model.trim() {
            "" => self.config.default_model.trim(),
            word => word,
        };
        let order = keys::plan(
            &facts,
            picked.as_deref(),
            only_asked,
            agent_model.as_deref(),
            placeholder,
        );
        let mut plan: VecDeque<Place> = order
            .into_iter()
            .map(|(at, model)| {
                let (id, _, _, state) = &stored[at];
                Place {
                    id: *id,
                    facts: facts[at].clone(),
                    model,
                    status: state.status,
                    rests: state.status.is_refused() && state.retry_at.is_some_and(|at| at > now),
                }
            })
            .collect();
        let Some(first) = plan.front().cloned() else {
            return First::NotHere;
        };
        let all = plan.clone();
        let asked = picked.clone().unwrap_or_else(|| first.model.clone());
        // Where what was picked is: at the first key that has it, or with its company when no key of the team's does.
        let asked_at = match keys::company_of_model(&asked) {
            Some(id) if first.model != asked => PROVIDER_PRESETS
                .iter()
                .find(|company| company.id == id)
                .map(|company| company.base_url.to_string()),
            _ => None,
        };
        let mut relay = Relay {
            asked,
            asked_at: asked_at.unwrap_or_else(|| first.facts.base_url.clone()),
            only_asked,
            allowed: asking.allowed,
            here: first.clone(),
            to_come: VecDeque::new(),
            lower: None,
            asked_again: false,
            waited: false,
            no_answer: false,
            locked: false,
            changed: None,
        };
        if relay.here.model != relay.asked {
            // No key of the team's has what was picked.
            relay.changed = Some(Fault::ModelGone.as_str());
        }
        let from = first.facts.base_url.clone();
        let may_hear = async |place: &Place| {
            asking.picks_by_recipient
                || self
                    .may_hear_it(ws, asking.requester, &from, &place.facts.base_url)
                    .await
        };
        while let Some(place) = plan.pop_front() {
            if !relay.may_use(&place.model)
                || !may_hear(&place).await
                || !self.is_up(ws, &place, asking.sends).await
            {
                continue;
            }
            if let Some(transport) = self.relay_open(ws, &place).await {
                relay.here = place;
                relay.to_come = plan;
                return First::Ready(Box::new(transport.with_relay(relay)), picked);
            }
        }
        // Every key rests. The first that may hear it is asked all the same: it is that or silence.
        for place in all {
            if !relay.may_use(&place.model) || !may_hear(&place).await {
                continue;
            }
            if let Some(transport) = self.relay_open(ws, &place).await {
                relay.here = place;
                return First::Ready(Box::new(transport.with_relay(relay)), picked);
            }
        }
        First::Closed
    }

    /// May the request that failed for `fault` go out again? If so `transport` is where, and the answer the model's name
    /// there. Whatever is known of the key by now is written down either way.
    pub(crate) async fn relay_next(
        &self,
        transport: &mut ResolvedTransport,
        error: Option<&ProviderError>,
        signs: &Signs,
        standing: Standing<'_>,
    ) -> Option<String> {
        let mut relay = transport.relay.clone()?;
        let fault = match error {
            Some(error) => fault_of(error, signs, &transport.endpoint)?,
            // Its time was over, and it is the caller who says so.
            None => (!signs.began()).then_some(Fault::NoAnswer)?,
        };
        let ws = standing.workspace_id;
        let here = transport.endpoint.base_url.clone();
        let refused = match fault {
            Fault::Rejected => Some(KeyStatus::Rejected),
            Fault::NoCredit => Some(KeyStatus::NoCredit),
            _ => None,
        };
        if let Some(status) = refused {
            let key = relay.here.id;
            self.note_key(ws, move |conn| {
                Box::pin(async move { keys::note_refused(conn, key, status).await })
            })
            .await;
        }
        if relay.locked || standing.left < ROOM_FOR_AN_ANSWER {
            return None;
        }
        match fault {
            Fault::Busy if !relay.asked_again => {
                relay.asked_again = true;
                tokio::time::sleep(BREATH).await;
                if !self.may_go_out(&standing, &here).await {
                    return None;
                }
                let model = relay.here.model.clone();
                transport.relay = Some(relay);
                return Some(model);
            }
            Fault::Busy | Fault::ModelGone => {
                if let Some(model) = relay.step_down() {
                    if !self.may_go_out(&standing, &here).await {
                        return None;
                    }
                    relay.here.model = model.to_string();
                    relay.changed.get_or_insert(fault.for_the_reader());
                    tracing::warn!(
                        workspace_id = %ws, run_id = ?standing.run_id, reason = fault.as_str(), model,
                        "the model cannot answer now; the company's next one is asked"
                    );
                    transport.relay = Some(relay);
                    return Some(model.to_string());
                }
            }
            // ADR-0245 CQ16-2: waited out once an answer, if the company says for how long and an answer still fits behind it.
            Fault::RateLimited if !standing.waited && !relay.waited => {
                let wait = error.and_then(|error| wait_that_fits(error, standing.left));
                if let Some(wait) = wait {
                    relay.waited = true;
                    tokio::time::sleep(wait).await;
                    if !self.may_go_out(&standing, &here).await {
                        return None;
                    }
                    let model = relay.here.model.clone();
                    transport.relay = Some(relay);
                    return Some(model);
                }
            }
            Fault::NoAnswer if relay.no_answer || !standing.first_try => return None,
            Fault::NoAnswer => relay.no_answer = true,
            _ => {}
        }

        while let Some(place) = relay.to_come.pop_front() {
            let url = &place.facts.base_url;
            let company = company_key(url) == company_key(&here);
            let asked = (relay.asked_at.as_str(), relay.asked.as_str());
            if (fault == Fault::Busy && company)
                || (standing.same_company && !company)
                || !relay.may_use(&place.model)
                || (fault.is_the_models() && !keys::no_dearer(asked, (url, &place.model)))
                || !(self.may_hear_it(ws, standing.requester, &here, url)).await
                || !self.is_up(ws, &place, true).await
            {
                continue;
            }
            let Some(next) = self.relay_open(ws, &place).await else {
                continue;
            };
            if standing.images && !wire_sees_images(next.endpoint.wire) {
                continue;
            }
            if !self.still_wanted(&standing).await {
                return None;
            }
            // A change of key that cannot be written down is not made (ADR-0228 D4).
            self.write_the_move_down(&standing, fault, &relay.here, &place)
                .await
                .ok()?;
            relay.changed.get_or_insert(fault.for_the_reader());
            let model = place.model.clone();
            relay.here = place;
            relay.lower = None;
            *transport = next.with_relay(*relay);
            return Some(model);
        }
        transport.relay = Some(relay);
        None
    }

    /// What the turns of 코메토 do with what came back, whatever it was. `Some` is a request to make again where `transport`
    /// points now: the model's name, and whether the lost call may have been paid for.
    pub(crate) async fn relay_goes_on<E>(
        &self,
        transport: &mut ResolvedTransport,
        attempt: &Result<Result<ChatCompletion, ProviderError>, E>,
        signs: &Signs,
        standing: Standing<'_>,
    ) -> Option<(String, bool)> {
        transport.relay.as_ref()?;
        if matches!(attempt, Ok(Ok(_))) {
            self.relay_answered(standing.workspace_id, transport).await;
            return None;
        }
        let error = match attempt {
            Ok(Err(error)) => Some(error),
            _ => None,
        };
        let paid = matches!(attempt, Err(_) | Ok(Err(ProviderError::TimedOut(_))));
        let model = Box::pin(self.relay_next(transport, error, signs, standing)).await?;
        Some((model, paid))
    }

    /// A model answered. From here on the turn goes on where it is.
    pub(crate) async fn relay_answered(&self, ws: Uuid, transport: &mut ResolvedTransport) {
        let Some(relay) = transport.relay.as_mut() else {
            return;
        };
        relay.locked = true;
        if relay.here.status == KeyStatus::Ok {
            return;
        }
        relay.here.status = KeyStatus::Ok;
        let key = relay.here.id;
        self.note_key(ws, move |conn| {
            Box::pin(async move { keys::note_answered(conn, key).await })
        })
        .await;
    }

    /// Not refused lately — or the one answer that may try it again.
    async fn is_up(&self, ws: Uuid, place: &Place, sends: bool) -> bool {
        if !place.status.is_refused() {
            return true;
        }
        if place.rests {
            return false;
        }
        if !sends {
            return true;
        }
        let key = place.id;
        with_provider_link_admin_tx(&self.pool, ws, move |conn| {
            Box::pin(async move { keys::claim_retry(conn, key).await })
        })
        .await
        .unwrap_or(false)
    }

    /// The stored key as it is now: one that was taken out or replaced meanwhile is not there any more.
    async fn relay_open(&self, ws: Uuid, place: &Place) -> Option<ResolvedTransport> {
        let (link, chain) = with_provider_link_admin_tx(&self.pool, ws, |conn| {
            Box::pin(async move { Ok((read_link(conn).await?, read_chain(conn).await?)) })
        })
        .await
        .ok()?;
        let opened = match link.filter(|link| link.credential_id == place.id) {
            Some(link) => self.open_primary_for_failover(&link),
            None => {
                let entry = chain.iter().find(|entry| entry.id == place.id)?;
                self.open_chain_entry_for_failover(entry)
            }
        };
        if opened.is_none() {
            tracing::warn!(key_id = %place.id, "a team key does not open; the next one is asked");
        }
        opened.filter(|opened| opened.endpoint.base_url == place.facts.base_url)
    }

    /// May `to` be sent what `requester` asked for and `from` was to hear (ADR-0251)? Who asked must not have taken their
    /// leave back. To the same company nothing else has changed. For another, everybody whose words a request may hold must
    /// have said yes, those who have left among them: whose they are is not counted here. What cannot be read is a no.
    pub(crate) async fn may_hear_it(
        &self,
        ws: Uuid,
        requester: Option<Uuid>,
        from: &str,
        to: &str,
    ) -> bool {
        let origins = std::env::var("MOMO_AI_CONSENT_LOCAL_ORIGINS").unwrap_or_default();
        let hears = |url: &str| crate::summary::consent::recipient(url, &origins);
        let target = hears(to);
        let version = target.as_ref().and_then(|target| target.notice_version());
        let same = match (hears(from), &target) {
            (Some(before), Some(target)) => before.key == target.key,
            _ => from == to,
        };
        let asked = with_tenant_tx(&self.pool, ws, move |conn| {
            Box::pin(async move {
                if !ai_consent_is_on_in_tx(conn, ws).await? {
                    return Ok(true);
                }
                let Some(target) = target else {
                    return Ok(false);
                };
                let Some(version) = version else {
                    return Ok(true);
                };
                Ok(sqlx::query_scalar::<_, bool>(
                    "SELECT NOT EXISTS ( \
                       SELECT FROM member m \
                        WHERE m.workspace_id = $1 AND m.kind = 'human' \
                          AND NOT public.ai_consent_allows($1, m.id, $2, $3) \
                          AND (m.id = $4 OR NOT $5 AND ( \
                            m.status = 'active' AND m.deleted_at IS NULL \
                              AND EXISTS (SELECT FROM workspace_membership w \
                                           WHERE w.workspace_id = $1 AND w.member_id = m.id) \
                            OR EXISTS (SELECT FROM message said \
                                        WHERE said.workspace_id = $1 AND said.author_member_id = m.id \
                                          AND said.deleted_at IS NULL))))",
                )
                .bind(ws)
                .bind(target.key)
                .bind(version)
                .bind(requester)
                .bind(same)
                .fetch_one(conn)
                .await?)
            })
        });
        asked.await.unwrap_or_else(|error| {
            tracing::warn!(workspace_id = %ws, %error, "consent could not be read; nothing is sent there");
            false
        })
    }

    /// The last look before the company that was asked is asked again.
    async fn may_go_out(&self, standing: &Standing<'_>, here: &str) -> bool {
        (self.may_hear_it(standing.workspace_id, standing.requester, here, here)).await
            && self.still_wanted(standing).await
    }

    async fn still_wanted(&self, standing: &Standing<'_>) -> bool {
        if let Some(run_id) = standing.run_id {
            let live = self.check_run_liveness(standing.workspace_id, run_id).await;
            if !matches!(live, Ok(RunLiveness::Live)) {
                return false;
            }
        }
        match standing.again {
            Some(again) => again().await,
            None => true,
        }
    }

    async fn note_key<F>(&self, ws: Uuid, write: F)
    where
        F: for<'c> FnOnce(
                &'c mut momo_db::PgConnection,
            ) -> std::pin::Pin<
                Box<dyn Future<Output = Result<(), DbError>> + Send + 'c>,
            > + Send,
    {
        if let Err(error) = with_provider_link_admin_tx(&self.pool, ws, write).await {
            tracing::warn!(%error, "what is known of a team key could not be written down");
        }
    }

    async fn write_the_move_down(
        &self,
        standing: &Standing<'_>,
        why: Fault,
        from: &Place,
        to: &Place,
    ) -> Result<(), DbError> {
        let detail = json!({
            "from": redacted_endpoint_label(&from.facts.base_url),
            "from_key_id": from.id,
            "to": redacted_endpoint_label(&to.facts.base_url),
            "to_key_id": to.id,
            "model": to.model,
            "reason": why.as_str(),
        });
        let (ws, run) = (standing.workspace_id, standing.run_id);
        tracing::warn!(workspace_id = %ws, run_id = ?run, %detail, "the next team key takes over");
        let written = with_tenant_tx(&self.pool, ws, move |conn| {
            Box::pin(async move {
                let mut entry = AuditEntry::new(ws, MOVED_AUDIT)
                    .with_schema("momo.provider.cascade.fallback.v1", detail);
                entry.run_id = run;
                write_audit(conn, &entry).await
            })
        });
        let written = written.await;
        if let Err(error) = &written {
            tracing::warn!(%error, "a change of key could not be written down, and is not made");
        }
        written.map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(url: &str, wire: ProviderWire, status: u16, body: &Value) -> (Option<Fault>, String) {
        let endpoint = ProviderEndpoint {
            base_url: url.to_string(),
            bearer: String::new(),
            source: "database",
            wire,
            account_id: None,
        };
        let signs = Arc::new(Signs {
            in_codes: true,
            ..Signs::default()
        });
        let text = body.to_string();
        SIGNS.sync_scope(Arc::clone(&signs), || note_refusal(&text));
        let error = ProviderError::HttpStatus(status, text.into());
        let fault = fault_of(&error, &signs, &endpoint);
        (fault, in_codes(error, &signs.said()).to_string())
    }

    /// The same words from another address say nothing of who pays.
    #[test]
    fn so_many_a_minute_opens_the_next_key_at_anthropic_alone() {
        let body = json!({"error": {"type": "rate_limit_error", "message": "slow down"}});
        let claude = ProviderWire::AnthropicMessages;
        for (url, wire, fault) in [
            (
                "https://api.anthropic.com/v1",
                claude,
                Some(Fault::RateLimited),
            ),
            ("https://claude.example.com/v1", claude, None),
            (
                "https://api.openai.com/v1",
                ProviderWire::ChatCompletions,
                None,
            ),
        ] {
            assert_eq!(read(url, wire, 429, &body).0, fault, "{url}");
        }
    }

    #[test]
    fn nothing_a_company_wrote_goes_on_but_its_codes() {
        let said = "what-it-was-sent";
        let wire = ProviderWire::ChatCompletions;
        let body =
            json!({"error": {"type": "authentication_error", "code": said, "message": said}});
        let (fault, told) = read("https://api.openai.com/v1", wire, 401, &body);
        assert_eq!(fault, Some(Fault::Rejected));
        assert!(
            told.contains("authentication_error") && !told.contains(said),
            "{told}"
        );
    }
}
