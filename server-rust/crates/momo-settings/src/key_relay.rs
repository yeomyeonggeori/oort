//! The installation's team keys as one list (#8099, ADR-0135 증보 2027-01-02 KR).
//!
//! What both processes have to agree on lives here: which switch opens it, in what order the keys are asked, which
//! model goes to which of them, what stands below a model that cannot answer now, and the two tables of migration 363.
//! The worker sends by it; the API says by it where a person's words go. Nothing here opens an envelope, and no column
//! of either table holds a key, an address or a word a company wrote.
//!
//! A key's order and state hang on its **immutable id** (`provider_link.credential_id` or `provider_link_chain.id`), not
//! on its position. A replaced key has another id, so what is learnt late of the old one says nothing of the new.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::{
    preset_at, redacted_endpoint_label, url_origin, StoredChainEntry, StoredProviderLink,
    PROVIDER_PRESETS,
};

pub const KEY_RELAY_ENV: &str = "OORT_KEY_RELAY_ENABLED";
/// A key that was refused is tried again this often (KR5).
pub const RETRY_REFUSED_KEY_SECS: f64 = 600.0;
/// The worker reads a key's list of models this often, and somebody looking at the screen as often as this (KR9).
pub const MODELS_EVERY_SECS: f64 = 86_400.0;
pub const MODELS_WHEN_LOOKED_AT_SECS: f64 = 3_600.0;
/// 「새로 나왔어요」
pub const NEW_MODEL_DAYS: i64 = 7;
pub const MAX_LISTED_MODELS: usize = 500;

/// KR1: exactly `true`, and never beside the older switch. `live_failover` is what [`crate::live_key_failover_switch_on`]
/// says; the two do not run in one answer.
pub fn key_relay_switch_on(raw: Option<&str>, live_failover: bool) -> bool {
    raw.map(str::trim) == Some("true") && !live_failover
}

/// What a key is known by in `provider_model_seen`: the company's preset id, or the origin of any other address.
pub fn company_key(base_url: &str) -> String {
    preset_at(base_url).map_or_else(
        || url_origin(base_url).unwrap_or_default(),
        |company| company.id.to_string(),
    )
}

/// The company whose own model this name is. OpenRouter names a model `company/model`; nobody else here does.
pub fn company_of_model(model: &str) -> Option<&'static str> {
    let model = model.trim().to_ascii_lowercase();
    if model.contains('/') {
        return Some("openrouter");
    }
    let o_series = model
        .strip_prefix('o')
        .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()));
    if model.starts_with("claude-") {
        Some("anthropic")
    } else if model.starts_with("gpt-") || model.starts_with("chatgpt-") || o_series {
        Some("openai")
    } else if model.starts_with("grok-") {
        Some("xai")
    } else {
        None
    }
}

// --- the ladder ---------------------------------------------------------------------------------

/// A Claude and what a million tokens of it cost, in cents (in, out).
///
/// Read 2027-01-02: <https://platform.claude.com/docs/en/about-claude/pricing>. Changed here by hand; a name that is not
/// on it stands on no ladder. `claude-haiku-5-5` is written down at its price for prompts over 100,000 tokens.
struct Rung {
    model: &'static str,
    family: u8,
    cents: (u32, u32),
}

/// What another company's own model costs, in cents for a million tokens (in, out): the least, and what a long prompt makes
/// of it. Read 2027-01-02: <https://developers.openai.com/api/docs/pricing>, <https://docs.grok.com/developers/pricing>,
/// <https://openrouter.ai/anthropic/claude-sonnet-5.6> (the dearest of who serves it there).
const OTHERS: [(&str, &str, Cents, Cents); 3] = [
    ("openai", "gpt-6.2-sol", (200, 1_000), (400, 1_500)),
    ("xai", "grok-4.7", (200, 600), (400, 1_200)),
    (
        "openrouter",
        "anthropic/claude-sonnet-5.6",
        (200, 1_000),
        (220, 1_100),
    ),
];
type Cents = (u32, u32);

/// What `model` costs at `base_url`, at least and at most. `None`: nobody here knows.
fn price(base_url: &str, model: &str) -> Option<(Cents, Cents)> {
    let company = preset_at(base_url)?.id;
    if company == "anthropic" {
        return claude(model).map(|rung| (rung.cents, rung.cents));
    }
    let known = (OTHERS.iter()).find(|(whose, name, ..)| *whose == company && *name == model);
    known.map(|(_, _, least, most)| (*least, *most))
}

/// May `model` at `base_url` answer because the model that was picked cannot (KR6)? The same model of the same company may;
/// another company's only where neither asking it nor hearing it can cost more. Not knowing is a no.
pub fn no_dearer(asked: (&str, &str), other: (&str, &str)) -> bool {
    if company_key(asked.0) == company_key(other.0) && asked.1 == other.1 {
        return true;
    }
    match (price(asked.0, asked.1), price(other.0, other.1)) {
        (Some((least, _)), Some((_, most))) => most.0 <= least.0 && most.1 <= least.1,
        _ => false,
    }
}

const fn rung(model: &'static str, family: u8, cents: (u32, u32)) -> Rung {
    Rung {
        model,
        family,
        cents,
    }
}

const FABLE: u8 = 3;
const OPUS: u8 = 2;
const SONNET: u8 = 1;
const HAIKU: u8 = 0;

const CLAUDES: [Rung; 17] = [
    rung("claude-fable-5-2", FABLE, (800, 4_000)),
    rung("claude-fable-5-1", FABLE, (1_000, 5_000)),
    rung("claude-fable-5", FABLE, (1_000, 5_000)),
    rung("claude-opus-5-6", OPUS, (400, 2_000)),
    rung("claude-opus-5-5", OPUS, (400, 2_000)),
    rung("claude-opus-5", OPUS, (500, 2_500)),
    rung("claude-opus-4-8", OPUS, (500, 2_500)),
    rung("claude-opus-4-7", OPUS, (500, 2_500)),
    rung("claude-opus-4-6", OPUS, (500, 2_500)),
    rung("claude-opus-4-5", OPUS, (500, 2_500)),
    rung("claude-sonnet-5-6", SONNET, (200, 1_000)),
    rung("claude-sonnet-5-5", SONNET, (200, 1_000)),
    rung("claude-sonnet-5", SONNET, (200, 1_000)),
    rung("claude-sonnet-4-6", SONNET, (300, 1_500)),
    rung("claude-sonnet-4-5", SONNET, (300, 1_500)),
    rung("claude-haiku-5-5", HAIKU, (50, 250)),
    rung("claude-haiku-4-5", HAIKU, (100, 500)),
];
/// Who stands in: one of each family, the one the company offers today.
const STAND_INS: [&str; 3] = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"];

fn claude(model: &str) -> Option<&'static Rung> {
    let model = model.trim().to_ascii_lowercase();
    // `claude-opus-4-5-20251101`: a snapshot costs what its model costs.
    let plain = match model.rsplit_once('-') {
        Some((name, date)) if date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => model.as_str(),
    };
    CLAUDES.iter().find(|rung| rung.model == plain)
}

/// Who answers at `base_url` when `model` cannot, best first: the same company's, of its family or a lower one, and
/// neither dearer to ask nor dearer to hear (KR6). Nobody, for a name this file does not know.
pub fn stand_ins(base_url: &str, model: &str) -> Vec<&'static str> {
    if preset_at(base_url).is_none_or(|company| company.id != "anthropic") {
        return Vec::new();
    }
    let Some(asked) = claude(model) else {
        return Vec::new();
    };
    STAND_INS
        .into_iter()
        .filter_map(claude)
        .filter(|rung| {
            rung.model != asked.model
                && rung.family <= asked.family
                && rung.cents.0 <= asked.cents.0
                && rung.cents.1 <= asked.cents.1
        })
        .map(|rung| rung.model)
        .collect()
}

// --- the order ----------------------------------------------------------------------------------

/// What is known of a key without opening it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KeyFacts {
    pub base_url: String,
    /// The names its company listed for it, and whether that is all of them.
    pub models: Vec<String>,
    pub models_partial: bool,
}

impl KeyFacts {
    /// Does this key have `model`? Its list says so, or the company whose model it is stands at its address. Where neither
    /// is known — a gateway, a name of somebody's own — the key is asked: a guess must not take a picked model away.
    fn has(&self, model: &str) -> bool {
        if self.models.iter().any(|listed| listed == model) {
            return true;
        }
        let whole_list = !self.models.is_empty() && !self.models_partial;
        match (preset_at(&self.base_url), company_of_model(model)) {
            (Some(here), Some(whose)) => here.id == whose,
            _ => !whole_list,
        }
    }
}

/// The keys in the order they are asked and the model each is asked for (KR7). `keys` come in the list's own order.
///
/// `asked` is the model somebody picked, `None` when nobody did. `agent_model` is the server's `AGENT_MODEL` when that is
/// a model's name, and `placeholder` the word that goes to an address whose models we do not know.
///
/// `only_asked` with nobody's pick keeps to the model the first key is asked for. Where no key has the picked model it is
/// the model that fails, and not a key: another company answers only if it is no dearer.
pub fn plan(
    keys: &[KeyFacts],
    asked: Option<&str>,
    only_asked: bool,
    agent_model: Option<&str>,
    placeholder: &str,
) -> Vec<(usize, String)> {
    let own = |key: &KeyFacts| match preset_at(&key.base_url) {
        Some(company) => agent_model
            .filter(|model| company_of_model(model) == Some(company.id))
            .or(company.default_model)
            .unwrap_or(placeholder)
            .to_string(),
        None => agent_model.unwrap_or(placeholder).to_string(),
    };
    let firsts = (only_asked && asked.is_none())
        .then(|| keys.first().map(own))
        .flatten();
    let Some(asked) = asked.or(firsts.as_deref()) else {
        return keys.iter().map(own).enumerate().collect();
    };
    let (with, without): (Vec<usize>, Vec<usize>) = (0..keys.len()).partition(|at| {
        let key = &keys[*at];
        match &firsts {
            // Nobody wrote this name down: it is the first key's, and another has it only if that is known.
            Some(name) => {
                company_key(&key.base_url) == company_key(&keys[0].base_url)
                    || own(key) == *name
                    || key.models.contains(name)
            }
            None => key.has(asked),
        }
    });
    let mut order: Vec<(usize, String)> = with.iter().map(|at| (*at, asked.to_string())).collect();
    if !only_asked {
        let nobody_has_it = with.is_empty();
        let whose = company_of_model(asked)
            .and_then(|id| PROVIDER_PRESETS.iter().find(|company| company.id == id));
        let may_stand_in = |at: &usize, model: &str| {
            !nobody_has_it
                || whose.is_some_and(|whose| {
                    no_dearer((whose.base_url, asked), (&keys[*at].base_url, model))
                })
        };
        order.extend(
            (without.iter().map(|at| (*at, own(&keys[*at]))))
                .filter(|(at, model)| may_stand_in(at, model)),
        );
    }
    if order.is_empty() && !keys.is_empty() {
        // Nobody has it and nothing else will do: the first key says so itself.
        order.push((0, asked.to_string()));
    }
    order
}

/// The list's own order: what was set, and a key nobody has ordered yet at the place of its position.
pub fn in_order<T>(mut keys: Vec<T>, place: impl Fn(&T) -> (Option<i32>, i32)) -> Vec<T> {
    keys.sort_by_key(|key| {
        let (set, position) = place(key);
        (set.unwrap_or(position), position)
    });
    keys
}

/// Who is asked first when nobody is asking: the position of the key, its address and the model — for the screens that say
/// so. The worker settles it anew for each answer (`relay_first`), by the same order.
pub fn first_asked(
    link: Option<&StoredProviderLink>,
    chain: &[StoredChainEntry],
    states: &HashMap<Uuid, KeyState>,
    now: DateTime<Utc>,
    asked: Option<&str>,
    agent_model: &str,
) -> Option<(i32, String, String)> {
    let nothing = KeyState::default();
    let known = |id: Uuid| states.get(&id).unwrap_or(&nothing);
    let head = link.map(|row| (row.credential_id, 0, &row.base_url));
    let backups =
        (chain.iter().filter(|row| row.enabled)).map(|row| (row.id, row.position, &row.base_url));
    let keys = in_order(head.into_iter().chain(backups).collect(), |(id, at, _)| {
        (known(*id).sort_order, *at)
    });
    let facts: Vec<KeyFacts> = keys
        .iter()
        .map(|(id, _, url)| KeyFacts {
            base_url: url.to_string(),
            models: known(*id).models.clone(),
            models_partial: known(*id).models_partial,
        })
        .collect();
    let agent_model = Some(agent_model).filter(|name| !name.is_empty());
    let order = plan(&facts, asked, false, agent_model, "");
    let rests = |at: usize| {
        let state = known(keys[at].0);
        state.status.is_refused() && state.retry_at.is_some_and(|retry| retry > now)
    };
    let first = (order.iter().find(|(at, _)| !rests(*at))).or_else(|| order.first());
    first.map(|(at, model)| (keys[*at].1, keys[*at].2.clone(), model.clone()))
}

// --- what is remembered -------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum KeyStatus {
    Ok,
    Rejected,
    NoCredit,
    #[default]
    Unknown,
}

impl KeyStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            KeyStatus::Ok => "ok",
            KeyStatus::Rejected => "rejected",
            KeyStatus::NoCredit => "no_credit",
            KeyStatus::Unknown => "unknown",
        }
    }

    fn from_label(label: &str) -> KeyStatus {
        match label {
            "ok" => KeyStatus::Ok,
            "rejected" => KeyStatus::Rejected,
            "no_credit" => KeyStatus::NoCredit,
            _ => KeyStatus::Unknown,
        }
    }

    /// Skipped until its next try.
    pub fn is_refused(self) -> bool {
        matches!(self, KeyStatus::Rejected | KeyStatus::NoCredit)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KeyState {
    pub sort_order: Option<i32>,
    pub status: KeyStatus,
    pub reason: Option<String>,
    pub since: Option<DateTime<Utc>>,
    pub retry_at: Option<DateTime<Utc>>,
    pub models: Vec<String>,
    pub models_partial: bool,
    pub models_read_at: Option<DateTime<Utc>>,
}

type StateRow = (
    Uuid,
    Option<i32>,
    String,
    Option<String>,
    Option<DateTime<Utc>>,
    Option<DateTime<Utc>>,
    Vec<String>,
    bool,
    Option<DateTime<Utc>>,
);

pub async fn read_key_states(conn: &mut PgConnection) -> Result<HashMap<Uuid, KeyState>, DbError> {
    let rows: Vec<StateRow> = sqlx::query_as(
        "SELECT key_id, sort_order, status, reason, since_at, retry_at, models, models_partial, models_read_at \
           FROM provider_key_state",
    )
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, sort_order, status, reason, since, retry_at, models, partial, read_at)| {
                let state = KeyState {
                    sort_order,
                    status: KeyStatus::from_label(&status),
                    reason,
                    since,
                    retry_at,
                    models,
                    models_partial: partial,
                    models_read_at: read_at,
                };
                (id, state)
            },
        )
        .collect())
}

/// Every key there is, by its id. A row of state for any other is nobody's.
const LIVE_KEYS: &str =
    "(SELECT credential_id AS id FROM provider_link UNION ALL SELECT id FROM provider_link_chain)";

/// The company refused this key, or said that nothing is left on it. Nothing is written for a key that is gone.
pub async fn note_refused(
    conn: &mut PgConnection,
    key: Uuid,
    status: KeyStatus,
) -> Result<(), DbError> {
    debug_assert!(status.is_refused());
    sqlx::query(&format!(
        "INSERT INTO provider_key_state AS s (key_id, status, since_at, retry_at) \
         SELECT k.id, $2, now(), now() + $3 * interval '1 second' FROM {LIVE_KEYS} k WHERE k.id = $1 \
         ON CONFLICT (key_id) DO UPDATE SET \
           since_at = CASE WHEN s.status = EXCLUDED.status THEN s.since_at ELSE now() END, \
           status = EXCLUDED.status, reason = NULL, retry_at = EXCLUDED.retry_at"
    ))
    .bind(key)
    .bind(status.as_str())
    .bind(RETRY_REFUSED_KEY_SECS)
    .execute(conn)
    .await?;
    Ok(())
}

/// A model answered on this key.
pub async fn note_answered(conn: &mut PgConnection, key: Uuid) -> Result<(), DbError> {
    sqlx::query(&format!(
        "INSERT INTO provider_key_state AS s (key_id, status, since_at) \
         SELECT k.id, 'ok', now() FROM {LIVE_KEYS} k WHERE k.id = $1 \
         ON CONFLICT (key_id) DO UPDATE SET status = 'ok', reason = NULL, retry_at = NULL, since_at = now() \
          WHERE s.status <> 'ok'"
    ))
    .bind(key)
    .execute(conn)
    .await?;
    Ok(())
}

/// The one answer that may try a refused key again. PostgreSQL looks at the time again after waiting for a competing
/// UPDATE, so of any number of turns that come at once one is told yes.
pub async fn claim_retry(conn: &mut PgConnection, key: Uuid) -> Result<bool, DbError> {
    let done = sqlx::query(
        "UPDATE provider_key_state SET retry_at = now() + $2 * interval '1 second' \
          WHERE key_id = $1 AND status IN ('rejected', 'no_credit') AND retry_at <= now()",
    )
    .bind(key)
    .bind(RETRY_REFUSED_KEY_SECS)
    .execute(conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// Whose turn it is to read this key's list of models, `every` so many seconds.
pub async fn claim_models(conn: &mut PgConnection, key: Uuid, every: f64) -> Result<bool, DbError> {
    let done = sqlx::query(&format!(
        "INSERT INTO provider_key_state AS s (key_id, is_head, models_claimed_at) \
         SELECT k.id, EXISTS (SELECT FROM provider_link p WHERE p.credential_id = k.id), now() \
           FROM {LIVE_KEYS} k WHERE k.id = $1 \
         ON CONFLICT (key_id) DO UPDATE SET models_claimed_at = now(), is_head = EXCLUDED.is_head \
          WHERE s.models_claimed_at IS NULL OR s.models_claimed_at <= now() - $2 * interval '1 second'"
    ))
    .bind(key)
    .bind(every)
    .execute(conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// What asking a key for its list of models has told.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Looked {
    /// It answered; `None` where the company has no list of one key.
    Listed(Option<(Vec<String>, bool)>),
    Refused(KeyStatus),
    /// Nothing that says whether the key is good.
    Unclear(&'static str),
}

/// Write it down. A list is read without credit too, so it lifts a refusal and not an empty balance; and what is unclear
/// takes nothing back that was clear.
pub async fn note_looked(
    conn: &mut PgConnection,
    key: Uuid,
    base_url: &str,
    looked: &Looked,
) -> Result<(), DbError> {
    let listed = match looked {
        Looked::Refused(status) => return note_refused(conn, key, *status).await,
        Looked::Unclear(reason) => {
            sqlx::query(
                "UPDATE provider_key_state SET status = 'unknown', reason = $2, since_at = now() \
                  WHERE key_id = $1 AND status IN ('ok', 'unknown')",
            )
            .bind(key)
            .bind(reason)
            .execute(conn)
            .await?;
            return Ok(());
        }
        Looked::Listed(listed) => listed,
    };
    sqlx::query(
        "UPDATE provider_key_state SET status = 'ok', reason = NULL, retry_at = NULL, since_at = now() \
          WHERE key_id = $1 AND status IN ('rejected', 'unknown')",
    )
    .bind(key)
    .execute(&mut *conn)
    .await?;
    let Some((models, partial)) = listed else {
        return Ok(());
    };
    // What a first look finds has been there; so has what a look finds after one that did not see everything.
    let before: Option<(Option<DateTime<Utc>>, bool)> = sqlx::query_as(
        "SELECT models_read_at, models_partial FROM provider_key_state WHERE key_id = $1 FOR UPDATE",
    )
    .bind(key)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((read_at, was_partial)) = before else {
        return Ok(());
    };
    let baseline = read_at.is_none() || was_partial || *partial;
    sqlx::query(
        "INSERT INTO provider_model_seen (company, model_id, baseline) \
         SELECT $1, m, $3 FROM unnest($2::text[]) AS m ORDER BY m ON CONFLICT DO NOTHING",
    )
    .bind(company_key(base_url))
    .bind(models)
    .bind(baseline)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE provider_key_state SET models = $2, models_partial = $3, models_read_at = now() WHERE key_id = $1",
    )
    .bind(key)
    .bind(models)
    .bind(partial)
    .execute(conn)
    .await?;
    Ok(())
}

/// One change of the list, as the screen that asked for it saw it: the keys that were there, and the order they are to have
/// after it. The vault's door looks at both under its lock, and writes the order with the key and its audit row.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyListChange {
    pub expected: Vec<Uuid>,
    pub order: Vec<Uuid>,
}

/// Every change of the keys and of their order takes this lock, in whichever process.
pub const KEY_LIST_LOCK: &str = "model-vault-cutover";

pub async fn lock_list(conn: &mut PgConnection) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(KEY_LIST_LOCK)
        .execute(conn)
        .await?;
    Ok(())
}

/// The keys there are, as (position, id), the first to be asked first.
pub async fn read_list(conn: &mut PgConnection) -> Result<Vec<(i32, Uuid)>, DbError> {
    Ok(sqlx::query_as(
        "SELECT k.position, k.id \
           FROM (SELECT 0 AS position, credential_id AS id FROM provider_link \
                 UNION ALL SELECT position, id FROM provider_link_chain) k \
           LEFT JOIN provider_key_state s ON s.key_id = k.id \
          ORDER BY COALESCE(s.sort_order, k.position), k.position",
    )
    .fetch_all(conn)
    .await?)
}

pub fn is_the_list(there: &[(i32, Uuid)], expected: &[Uuid]) -> bool {
    let seen: std::collections::BTreeSet<Uuid> = expected.iter().copied().collect();
    seen.len() == expected.len()
        && there.len() == expected.len()
        && there.iter().all(|(_, id)| seen.contains(id))
}

/// After a write of the keys, in its own transaction: the order, and nothing kept of what is gone. `before` is the list as
/// it was. A write that says no order is an older app's, and a key that took another's position takes its place in the order
/// as well.
pub async fn settle_list(
    conn: &mut PgConnection,
    before: &[(i32, Uuid)],
    change: Option<&KeyListChange>,
    by: Uuid,
) -> Result<(), DbError> {
    let after = read_list(conn).await?;
    let Some(change) = change else {
        let now = |position: i32| after.iter().find(|(at, _)| *at == position);
        let mut order: Vec<Uuid> = (before.iter())
            .filter_map(|(position, _)| now(*position).map(|(_, id)| *id))
            .collect();
        let new = after.iter().map(|(_, id)| *id);
        let new: Vec<Uuid> = new.filter(|id| !order.contains(id)).collect();
        order.extend(new);
        return write_order(conn, &order).await;
    };
    write_order(conn, &change.order).await?;
    // A row of 「기본 AI」 that pointed at a key that was taken out points at the first of those left: while the switch is
    // off it is the position that says who answers (KR7). The model somebody picked stays.
    let first = (change.order.first()).and_then(|id| after.iter().find(|(_, there)| there == id));
    let Some((first, _)) = first else {
        return Ok(());
    };
    let gone: Vec<i32> = (before.iter().map(|(at, _)| *at))
        .filter(|at| after.iter().all(|(there, _)| there != at))
        .collect();
    if gone.is_empty() {
        return Ok(());
    }
    let address: String = sqlx::query_scalar(
        "SELECT base_url FROM provider_link WHERE $1 = 0 \
         UNION ALL SELECT base_url FROM provider_link_chain WHERE position = $1",
    )
    .bind(first)
    .fetch_one(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE provider_default_ai SET link_position = $1, link_endpoint_label = $2, updated_by = $4, \
                updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond') \
          WHERE link_position = ANY($3)",
    )
    .bind(first)
    .bind(redacted_endpoint_label(&address))
    .bind(gone)
    .bind(by)
    .execute(conn)
    .await?;
    Ok(())
}

/// Set the order: the first of `keys` is asked first. What was kept of keys that are gone goes with it.
pub async fn write_order(conn: &mut PgConnection, keys: &[Uuid]) -> Result<(), DbError> {
    sweep_states(conn).await?;
    sqlx::query(&format!(
        "INSERT INTO provider_key_state (key_id, sort_order, is_head) \
         SELECT k.id, (o.at - 1)::int, EXISTS (SELECT FROM provider_link p WHERE p.credential_id = k.id) \
           FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, at) \
           JOIN {LIVE_KEYS} k ON k.id = o.id ORDER BY k.id \
         ON CONFLICT (key_id) DO UPDATE SET sort_order = EXCLUDED.sort_order, is_head = EXCLUDED.is_head"
    ))
    .bind(keys)
    .execute(conn)
    .await?;
    Ok(())
}

/// Forget the keys that are gone.
pub async fn sweep_states(conn: &mut PgConnection) -> Result<(), DbError> {
    sqlx::query(&format!(
        "DELETE FROM provider_key_state WHERE key_id NOT IN (SELECT id FROM {LIVE_KEYS} k)"
    ))
    .execute(conn)
    .await?;
    Ok(())
}

/// When each model of a company was seen first, and whether it is news.
pub async fn read_models_seen(
    conn: &mut PgConnection,
) -> Result<HashMap<(String, String), (DateTime<Utc>, bool)>, DbError> {
    let rows: Vec<(String, String, DateTime<Utc>, bool)> = sqlx::query_as(
        "SELECT company, model_id, first_seen_at, \
                NOT baseline AND first_seen_at > now() - $1 * interval '1 day' FROM provider_model_seen",
    )
    .bind(NEW_MODEL_DAYS as f64)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(company, model, at, new)| ((company, model), (at, new)))
        .collect())
}

/// A name for people: `claude-opus-5-6` is 「Claude Opus 5.6」. What it cannot read stays as it is.
pub fn model_label(model: &str) -> String {
    let (owner, name) = match model.rsplit_once('/') {
        Some((owner, name)) => (Some(owner), name),
        None => (None, model),
    };
    let is_number = |part: &str| part.len() < 3 && part.bytes().all(|b| b.is_ascii_digit());
    let is_date = |part: &str| part.len() == 8 && part.bytes().all(|b| b.is_ascii_digit());
    let parts: Vec<&str> = name.split('-').filter(|part| !part.is_empty()).collect();
    let known = ["claude", "gpt", "grok"].contains(&parts.first().copied().unwrap_or_default());
    if !known || owner.is_some_and(|owner| owner.contains('/')) {
        return model.to_string();
    }
    let mut said: Vec<String> = Vec::new();
    let mut after_number = false;
    for part in parts {
        if is_date(part) {
            continue;
        }
        if is_number(part) && after_number {
            let last = said.last_mut().expect("a number came before");
            last.push('.');
            last.push_str(part);
            continue;
        }
        after_number = is_number(part);
        said.push(match part {
            "gpt" => "GPT".to_string(),
            _ => {
                let mut letters = part.chars();
                letters.next().map_or_else(String::new, |first| {
                    first.to_uppercase().chain(letters).collect()
                })
            }
        });
    }
    let said = said.join(" ");
    // `GPT-5.6` is how the company writes it.
    said.strip_prefix("GPT ")
        .map_or(said.clone(), |rest| format!("GPT-{rest}"))
}

/// Does a name on a company's list answer a question in words? What draws, listens, speaks or measures does not.
pub fn answers_in_words(model: &str) -> bool {
    const OTHER_WORK: [&str; 16] = [
        "embed",
        "whisper",
        "tts",
        "audio",
        "realtime",
        "image",
        "dall-e",
        "moderation",
        "sora",
        "transcribe",
        "video",
        "imagine",
        "davinci",
        "babbage",
        "rerank",
        "search-preview",
    ];
    let model = model.to_ascii_lowercase();
    !OTHER_WORK.iter().any(|word| model.contains(word))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLAUDE: &str = "https://api.anthropic.com/v1";
    const OPENAI: &str = "https://api.openai.com/v1";
    const GATEWAY: &str = "https://gateway.example/v1";

    fn key(base_url: &str) -> KeyFacts {
        KeyFacts {
            base_url: base_url.into(),
            models: Vec::new(),
            models_partial: true,
        }
    }

    #[test]
    fn the_switch_is_one_word_and_yields_to_the_older_one() {
        assert!(key_relay_switch_on(Some(" true "), false));
        assert!(!key_relay_switch_on(Some("true"), true));
        for off in [None, Some(""), Some("1"), Some("TRUE"), Some("on")] {
            assert!(!key_relay_switch_on(off, false), "{off:?}");
        }
    }

    #[test]
    fn nobody_dearer_stands_in() {
        let at = |model| stand_ins(CLAUDE, model);
        let (opus, sonnet, haiku) = ("claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5");
        assert_eq!(at("claude-fable-5-2"), [opus, sonnet, haiku]);
        assert_eq!(at(opus), [sonnet, haiku]);
        assert_eq!(at("claude-opus-5"), [opus, sonnet, haiku]);
        assert_eq!(at(sonnet), [haiku]);
        assert_eq!(at("claude-sonnet-4-5-20250929"), [sonnet, haiku]);
        assert!(at(haiku).is_empty());
        assert!(at("claude-next-9").is_empty(), "a stranger has no price");
        assert!(stand_ins(OPENAI, "gpt-6.2-sol").is_empty());
        assert!(stand_ins(GATEWAY, opus).is_empty());
        for asked in &CLAUDES {
            for stand_in in at(asked.model).into_iter().filter_map(claude) {
                assert!(stand_in.cents.0 <= asked.cents.0 && stand_in.cents.1 <= asked.cents.1);
            }
        }
    }

    #[test]
    fn a_picked_model_goes_first_to_the_keys_that_have_it() {
        let keys = [key(OPENAI), key(CLAUDE), key(CLAUDE)];
        let order = |asked, only| plan(&keys, asked, only, None, "hermes-agent");
        let named = |list: &[(usize, &str)]| -> Vec<(usize, String)> {
            list.iter()
                .map(|(at, name)| (*at, name.to_string()))
                .collect()
        };
        assert_eq!(
            order(Some("claude-opus-5-6"), false),
            named(&[
                (1, "claude-opus-5-6"),
                (2, "claude-opus-5-6"),
                (0, "gpt-6.2-sol")
            ])
        );
        assert_eq!(
            order(Some("claude-opus-5-6"), true),
            named(&[(1, "claude-opus-5-6"), (2, "claude-opus-5-6")])
        );
        assert_eq!(
            order(None, false),
            named(&[
                (0, "gpt-6.2-sol"),
                (1, "claude-sonnet-5-6"),
                (2, "claude-sonnet-5-6")
            ])
        );
        // Nobody has it, and nothing else will do: the first key is asked and says so.
        assert_eq!(order(Some("grok-4.7"), true), named(&[(0, "grok-4.7")]));
        assert!(plan(&[], Some("grok-4.7"), false, None, "").is_empty());
    }

    #[test]
    fn another_company_answers_for_a_model_only_if_it_is_no_dearer() {
        let (opus, sonnet) = ((CLAUDE, "claude-opus-5-6"), (CLAUDE, "claude-sonnet-5-6"));
        let gpt = (OPENAI, "gpt-6.2-sol");
        assert!(no_dearer(opus, gpt) && no_dearer(opus, sonnet) && no_dearer(gpt, sonnet));
        assert!(!no_dearer(sonnet, gpt), "a long question costs more there");
        assert!(!no_dearer(sonnet, opus));
        assert!(no_dearer(
            (CLAUDE, "claude-next-9"),
            (CLAUDE, "claude-next-9")
        ));
        for stranger in [(GATEWAY, "claude-haiku-5-5"), (OPENAI, "gpt-next")] {
            assert!(
                !no_dearer(opus, stranger) && !no_dearer(stranger, sonnet),
                "{stranger:?}"
            );
        }
        // Nobody has what was picked: the same rule, and failing it the first key says so itself.
        let order =
            |asked: &'static str| plan(&[key(OPENAI), key(GATEWAY)], Some(asked), false, None, "");
        let first = |asked: &'static str| order(asked).first().cloned();
        assert_eq!(
            first("claude-opus-5-6"),
            Some((1, "claude-opus-5-6".into())),
            "a gateway may have it"
        );
        let only = |asked: &'static str| plan(&[key(OPENAI)], Some(asked), false, None, "");
        assert_eq!(only("claude-opus-5-6"), [(0, "gpt-6.2-sol".to_string())]);
        assert_eq!(
            only("claude-sonnet-5-6"),
            [(0, "claude-sonnet-5-6".to_string())]
        );
    }

    #[test]
    fn kept_to_a_model_nobody_picked_is_kept_to_the_first_keys() {
        let keys = [key(CLAUDE), key(OPENAI), key(GATEWAY), key(CLAUDE)];
        let sonnet = || "claude-sonnet-5-6".to_string();
        assert_eq!(
            plan(&keys, None, true, None, "hermes-agent"),
            [(0, sonnet()), (3, sonnet())]
        );
        assert_eq!(
            plan(&keys[1..], None, true, None, "hermes-agent"),
            [(0, "gpt-6.2-sol".to_string())]
        );
    }

    /// `AGENT_MODEL` is one company's name; another company is not asked for it.
    #[test]
    fn the_servers_own_model_stays_with_its_company() {
        let keys = [key(CLAUDE), key(OPENAI), key(GATEWAY)];
        let names: Vec<String> = plan(&keys, None, false, Some("claude-haiku-5-5"), "hermes-agent")
            .into_iter()
            .map(|(_, name)| name)
            .collect();
        assert_eq!(
            names,
            ["claude-haiku-5-5", "gpt-6.2-sol", "claude-haiku-5-5"]
        );
    }

    #[test]
    fn a_name_of_somebodys_own_is_not_taken_away_on_a_guess() {
        let listed = |models: &[&str], partial| KeyFacts {
            models: models.iter().map(|m| m.to_string()).collect(),
            models_partial: partial,
            ..key(GATEWAY)
        };
        assert!(key(GATEWAY).has("our-own"));
        assert!(listed(&["our-own"], false).has("our-own"));
        assert!(listed(&["another"], true).has("our-own"));
        assert!(!listed(&["another"], false).has("our-own"));
        assert!(!key(OPENAI).has("anthropic/claude-sonnet-5.6"));
    }

    #[test]
    fn a_key_nobody_ordered_stands_at_its_position() {
        let keys = vec![
            ("a", None, 0),
            ("b", Some(0), 1),
            ("c", Some(1), 2),
            ("d", None, 3),
        ];
        let order: Vec<&str> = in_order(keys, |(_, set, position)| (*set, *position))
            .into_iter()
            .map(|(name, _, _)| name)
            .collect();
        assert_eq!(order, ["a", "b", "c", "d"]);
    }

    #[test]
    fn names_for_people() {
        for (model, label) in [
            ("claude-opus-5-6", "Claude Opus 5.6"),
            ("claude-sonnet-5", "Claude Sonnet 5"),
            ("claude-opus-4-5-20251101", "Claude Opus 4.5"),
            ("gpt-5.6", "GPT-5.6"),
            ("gpt-6.2-sol", "GPT-6.2 Sol"),
            ("grok-4.7", "Grok 4.7"),
            ("anthropic/claude-sonnet-5.6", "Claude Sonnet 5.6"),
            ("our-own", "our-own"),
        ] {
            assert_eq!(model_label(model), label, "{model}");
        }
        assert!(answers_in_words("gpt-6.2-sol") && answers_in_words("claude-haiku-5-5"));
        for other in [
            "text-embedding-3-large",
            "whisper-1",
            "gpt-image-2",
            "gpt-realtime",
        ] {
            assert!(!answers_in_words(other), "{other}");
        }
    }
}
