//! Adding a sticker set (ADR-0218 §23.2, #8090): who is waiting, whose turn it is, and the work itself.
//!
//! The line is this process's own. A restart forgets it, what was registered stays, and pressing again goes on from
//! there. While somebody waits, no connection and no lock is held: everything that decides is asked again in a fresh
//! transaction right before a picture is fetched, and once more in the transaction that registers it.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use momo_db::stickers::StickerBlocks;
use momo_expressions::media::{self, Processed};
use momo_expressions::sticker_packs::{add_in_tx, standing_in_tx, Standing};
use momo_expressions::stickers::{Item, Set, Stickers};
use momo_expressions::{self as expressions, Actor, Error};
use momo_unfurl::{FetchError, FetchKind};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::AppState;

/// How long a fetched picture waits for one of the decoder's places.
const DECODER_WAIT: Duration = Duration::from_secs(60);
/// Fetches that fail one after another before the run gives up on the source.
const FAILED_IN_A_ROW: u32 = 3;
const WORKSPACE_PLACES: usize = 5;
// 직접 올리는 그림도 공용 디코더를 쓸 수 있게 세트는 한 번에 한 장만 맡겨요.
static SET_DECODER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Debug, Clone)]
pub struct StickerLimits {
    /// Pictures being fetched and registered at once, over the whole server.
    pub at_once: usize,
    /// Sets waiting or running, over the whole server.
    pub queue: usize,
    /// The longest wait for a turn.
    pub wait: Duration,
    pub window: Duration,
    pub per_member: usize,
    pub per_workspace: usize,
}

impl Default for StickerLimits {
    fn default() -> Self {
        StickerLimits {
            at_once: 2,
            queue: 20,
            wait: Duration::from_secs(600),
            window: Duration::from_secs(3600),
            per_member: 30,
            per_workspace: 60,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    /// Nothing is going on in this process, which says nothing about what was added before.
    #[default]
    Idle,
    Waiting,
    Running,
    Done,
    Stopped,
}

/// Why a run ended before its last picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    WaitedTooLong,
    /// The session ended, or the person may not add any more.
    NotAllowed,
    WorkspaceFull,
    /// Somebody took the set out of the picker meanwhile.
    TakenOut,
    SourceUnavailable,
    Failed,
}

#[derive(Debug, Clone, Copy, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    #[serde(skip)]
    pub id: u64,
    pub state: RunState,
    pub reason: Option<Reason>,
    /// Left out because the name is another picture's.
    pub name_taken: u32,
    /// Left out because somebody deleted it here before.
    pub deleted: u32,
    pub blocked: u32,
    /// Not what the list promised, or not to be had.
    pub failed: u32,
    #[serde(skip)]
    ended: Option<Instant>,
}

impl Run {
    fn live(&self) -> bool {
        matches!(self.state, RunState::Waiting | RunState::Running)
    }
}

type Key = (Uuid, String);

#[derive(Default)]
struct Book {
    started: u64,
    runs: HashMap<Key, Run>,
    turns: HashMap<Uuid, Arc<tokio::sync::Mutex<()>>>,
    /// By workspace, and by person in it.
    presses: HashMap<(Uuid, Option<Uuid>), VecDeque<Instant>>,
}

struct Inner {
    enabled: bool,
    stickers: Stickers,
    limits: StickerLimits,
    slots: Arc<Semaphore>,
    book: Mutex<Book>,
}

/// The sets this server offers and the line for adding them. Clones are the same line.
#[derive(Clone)]
pub struct StickerSets(Arc<Inner>);

/// What a press did.
pub enum Pressed {
    /// The set is being added already; the one run serves both.
    Going,
    Started(Turn),
}

impl StickerSets {
    /// With `enabled` off the routes are not there. What is blocked stays blocked either way (§23.4).
    pub fn new(enabled: bool, stickers: Stickers, limits: StickerLimits) -> StickerSets {
        StickerSets(Arc::new(Inner {
            enabled,
            slots: Arc::new(Semaphore::new(limits.at_once)),
            stickers,
            limits,
            book: Mutex::default(),
        }))
    }

    pub fn enabled(&self) -> bool {
        self.0.enabled
    }

    pub fn stickers(&self) -> &Stickers {
        &self.0.stickers
    }

    pub fn blocks(&self) -> &StickerBlocks {
        self.0.stickers.blocks()
    }

    fn book(&self) -> MutexGuard<'_, Book> {
        self.0
            .book
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn run_of(&self, workspace: Uuid, set: &str) -> Run {
        self.book()
            .runs
            .get(&(workspace, set.to_owned()))
            .copied()
            .unwrap_or_default()
    }

    /// Count this press and take a place in the line. `Err` is how many seconds to wait before pressing again; a press
    /// that was turned away is not counted.
    pub fn press(&self, actor: Actor, set: &str) -> Result<Pressed, u64> {
        let limits = &self.0.limits;
        let now = Instant::now();
        let mut book = self.book();
        book.runs.retain(|_, run| {
            run.ended
                .is_none_or(|ended| now.duration_since(ended) < limits.window)
        });
        book.turns.retain(|_, turn| Arc::strong_count(turn) > 1);
        book.presses.retain(|_, times| {
            while times
                .front()
                .is_some_and(|first| now.duration_since(*first) >= limits.window)
            {
                times.pop_front();
            }
            !times.is_empty()
        });
        let counted = [
            ((actor.workspace, Some(actor.member)), limits.per_member),
            ((actor.workspace, None), limits.per_workspace),
        ];
        let wait = counted
            .iter()
            .filter_map(|(who, most)| {
                let times = book.presses.get(who).filter(|times| times.len() >= *most)?;
                let left = limits
                    .window
                    .saturating_sub(now.duration_since(*times.front()?));
                Some(left.as_secs() + 1)
            })
            .max();
        if let Some(seconds) = wait {
            return Err(seconds);
        }
        let key = (actor.workspace, set.to_owned());
        let going = book.runs.get(&key).is_some_and(Run::live);
        if !going {
            let live = book.runs.iter().filter(|(_, run)| run.live());
            if live.clone().count() >= limits.queue
                || live.filter(|((ws, _), _)| *ws == actor.workspace).count() >= WORKSPACE_PLACES
            {
                return Err(60);
            }
        }
        for (who, _) in counted {
            book.presses.entry(who).or_default().push_back(now);
        }
        if going {
            return Ok(Pressed::Going);
        }
        book.started += 1;
        let id = book.started;
        book.runs.insert(
            key.clone(),
            Run {
                id,
                state: RunState::Waiting,
                ..Run::default()
            },
        );
        let turn = book.turns.entry(actor.workspace).or_default().clone();
        Ok(Pressed::Started(Turn {
            id,
            deadline: (now + limits.wait).into(),
            sets: self.clone(),
            key,
            turn,
        }))
    }
}

/// One place in the line. Dropped before the run ended, it gives the place back.
pub struct Turn {
    id: u64,
    deadline: tokio::time::Instant,
    sets: StickerSets,
    key: Key,
    turn: Arc<tokio::sync::Mutex<()>>,
}

impl Turn {
    fn note(&self, change: impl FnOnce(&mut Run)) {
        if let Some(run) = self
            .sets
            .book()
            .runs
            .get_mut(&self.key)
            .filter(|run| run.id == self.id)
        {
            change(run);
        }
    }

    fn end(&self, reason: Option<Reason>) {
        self.note(|run| {
            if run.live() {
                run.state = if reason.is_some() {
                    RunState::Stopped
                } else {
                    RunState::Done
                };
                run.reason = reason;
                run.ended = Some(Instant::now());
            }
        });
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        self.end(Some(Reason::Failed));
    }
}

/// The person who pressed, and the app session they pressed from. Never the token itself.
#[derive(Debug, Clone, Copy)]
pub struct Presser {
    pub actor: Actor,
    pub token_id: Uuid,
    pub session_id: Option<Uuid>,
}

/// Go through the set in order, one picture at a time. Everything that got in stays in, however this ends.
pub async fn add_set(state: AppState, presser: Presser, set: Set, turn: Turn) {
    let reason = go(&state, presser, &set, &turn).await.err();
    turn.end(reason);
}

async fn go(state: &AppState, presser: Presser, set: &Set, turn: &Turn) -> Result<(), Reason> {
    let wait = state.sticker_sets.0.limits.wait;
    let slots = &state.sticker_sets.0.slots;
    let _mine = tokio::time::timeout_at(turn.deadline, turn.turn.lock())
        .await
        .map_err(|_| Reason::WaitedTooLong)?;
    turn.note(|run| run.state = RunState::Running);
    let mut failed_in_a_row = 0;
    for (index, item) in set.items.iter().enumerate() {
        let deadline = if index == 0 {
            turn.deadline
        } else {
            tokio::time::Instant::now() + wait
        };
        let _place = tokio::time::timeout_at(deadline, slots.acquire())
            .await
            .map_err(|_| Reason::WaitedTooLong)?
            .map_err(|_| Reason::Failed)?;
        // 마감이 지난 뒤 바로 자리가 나면 timeout_at도 성공할 수 있어요.
        if tokio::time::Instant::now() >= deadline {
            return Err(Reason::WaitedTooLong);
        }
        let mut standing = standing(state, presser, set, item).await?;
        if standing == Standing::Open {
            match picture(state, set, item).await {
                Ok(media) => {
                    failed_in_a_row = 0;
                    standing = register(state, presser, set, item, media).await?;
                }
                Err(Lost::Busy) => return Err(Reason::WaitedTooLong),
                Err(lost) => {
                    turn.note(|run| run.failed += 1);
                    if lost == Lost::Source {
                        failed_in_a_row += 1;
                        if failed_in_a_row >= FAILED_IN_A_ROW {
                            return Err(Reason::SourceUnavailable);
                        }
                    }
                    continue;
                }
            }
        }
        match standing {
            Standing::Open | Standing::Here => {}
            Standing::NameTaken => turn.note(|run| run.name_taken += 1),
            Standing::Deleted => turn.note(|run| run.deleted += 1),
            Standing::Blocked => turn.note(|run| run.blocked += 1),
            Standing::Full => return Err(Reason::WorkspaceFull),
            Standing::TakenOut => return Err(Reason::TakenOut),
        }
    }
    Ok(())
}

fn stopped(error: Error) -> Reason {
    match error {
        Error::Role | Error::NotFound => Reason::NotAllowed,
        other => {
            tracing::error!(error = %other, "sticker set: a picture was not added");
            Reason::Failed
        }
    }
}

/// Is the session still there? Asked in the same transaction as what it lets through.
async fn session_in_tx(conn: &mut momo_db::PgConnection, presser: Presser) -> Result<(), Error> {
    let live = momo_auth::app_session_live(
        conn,
        presser.actor.workspace,
        presser.actor.member,
        presser.token_id,
        presser.session_id,
    )
    .await?;
    live.then_some(()).ok_or(Error::Role)
}

async fn standing(
    state: &AppState,
    presser: Presser,
    set: &Set,
    item: &Item,
) -> Result<Standing, Reason> {
    if !state.sticker_sets.enabled() {
        return Err(Reason::NotAllowed);
    }
    let blocks = state.sticker_sets.blocks().clone();
    let (set, item) = (set.id.clone(), item.clone());
    expressions::transaction(&state.pool, presser.actor, move |conn| {
        Box::pin(async move {
            session_in_tx(conn, presser).await?;
            standing_in_tx(conn, presser.actor, &blocks, &set, &item).await
        })
    })
    .await
    .map_err(stopped)
}

async fn register(
    state: &AppState,
    presser: Presser,
    set: &Set,
    item: &Item,
    media: Processed,
) -> Result<Standing, Reason> {
    let blocks = state.sticker_sets.blocks().clone();
    let address = state.sticker_sets.stickers().address(set, item);
    let (set, item) = (set.id.clone(), item.clone());
    expressions::transaction(&state.pool, presser.actor, move |conn| {
        Box::pin(async move {
            session_in_tx(conn, presser).await?;
            add_in_tx(conn, presser.actor, &blocks, &set, &item, &address, &media).await
        })
    })
    .await
    .map_err(stopped)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lost {
    Busy,
    /// Nothing came.
    Source,
    /// Something came and it is not this picture.
    Picture,
}

/// Fetch one picture, hold it against the list and decode it. No transaction is open.
async fn picture(state: &AppState, set: &Set, item: &Item) -> Result<Processed, Lost> {
    if !state.unfurl_enabled {
        return Err(Lost::Source);
    }
    let address = state.sticker_sets.stickers().address(set, item);
    let kind = FetchKind::Sticker {
        max_bytes: u32::try_from(item.bytes).unwrap_or(u32::MAX),
    };
    let lost = |lost: Lost, why: &str| {
        tracing::warn!(set = %set.id, number = item.no, why, "sticker set picture not added");
        lost
    };
    let fetched = state.unfurl_http.fetch(&address, kind).await;
    let bytes = match fetched {
        Ok(fetched) => fetched.body,
        // Longer than the list says: the source answered, with something else.
        Err(FetchError::TooLarge) => return Err(lost(Lost::Picture, "longer than the list says")),
        Err(error) if error.is_blocked() => return Err(lost(Lost::Source, "moved elsewhere")),
        Err(_) => return Err(lost(Lost::Source, "not received")),
    };
    if !item.is(&bytes) {
        return Err(lost(Lost::Picture, "not the picture on the list"));
    }
    let deadline = Instant::now() + DECODER_WAIT;
    let _decoder = tokio::time::timeout_at(deadline.into(), SET_DECODER.lock())
        .await
        .map_err(|_| Lost::Busy)?;
    media::process_waiting_patiently(
        bytes,
        deadline.saturating_duration_since(Instant::now()),
        state.expression_rendition_table,
    )
    .await
    .map_err(|error| match error {
        media::Rejected::Busy => Lost::Busy,
        _ => lost(Lost::Picture, "not decoded"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sets(limits: StickerLimits) -> StickerSets {
        StickerSets::new(true, Stickers::built_in(), limits)
    }
    fn actor(workspace: u128, member: u128) -> Actor {
        Actor {
            workspace: Uuid::from_u128(workspace),
            member: Uuid::from_u128(member),
        }
    }
    fn started(pressed: Result<Pressed, u64>) -> Turn {
        match pressed {
            Ok(Pressed::Started(turn)) => turn,
            Ok(Pressed::Going) => panic!("already going"),
            Err(seconds) => panic!("turned away for {seconds}s"),
        }
    }

    #[test]
    fn the_limits_are_the_contracts() {
        let l = StickerLimits::default();
        assert_eq!((l.at_once, l.queue), (2, 20));
        assert_eq!((l.wait.as_secs(), l.window.as_secs()), (600, 3600));
        assert_eq!((l.per_member, l.per_workspace), (30, 60));
    }

    #[test]
    fn a_second_press_joins_the_run_and_a_dropped_place_is_given_back() {
        let sets = sets(StickerLimits::default());
        let turn = started(sets.press(actor(1, 1), "aa"));
        assert!(matches!(sets.press(actor(1, 2), "aa"), Ok(Pressed::Going)));
        assert_eq!(
            sets.run_of(Uuid::from_u128(1), "aa").state,
            RunState::Waiting
        );
        drop(turn);
        assert_eq!(
            sets.run_of(Uuid::from_u128(1), "aa").state,
            RunState::Stopped
        );
        started(sets.press(actor(1, 1), "aa"));
    }

    #[test]
    fn dropping_the_finished_run_leaves_the_next_press_waiting() {
        let sets = sets(StickerLimits::default());
        let who = actor(1, 1);
        let first = started(sets.press(who, "aa"));
        first.end(None);
        let next = started(sets.press(who, "aa"));
        assert_ne!(first.id, next.id);
        drop(first);
        let run = sets.run_of(who.workspace, "aa");
        assert_eq!((run.state, run.reason), (RunState::Waiting, None));
    }

    #[test]
    fn one_workspace_can_take_five_places_and_join_one_of_them() {
        let sets = sets(StickerLimits::default());
        let mut line: Vec<_> = (0..5)
            .map(|i| started(sets.press(actor(1, 1), &format!("s{i}"))))
            .collect();
        assert!(matches!(sets.press(actor(1, 2), "s5"), Err(60)));
        assert!(matches!(sets.press(actor(1, 2), "s1"), Ok(Pressed::Going)));
        let _other = started(sets.press(actor(2, 1), "s5"));
        line.pop();
        started(sets.press(actor(1, 2), "s5"));
    }

    #[test]
    fn the_twenty_first_set_is_turned_away_with_a_time() {
        let sets = sets(StickerLimits::default());
        let line: Vec<Turn> = (0..20)
            .map(|n| started(sets.press(actor(n, 1), "aa")))
            .collect();
        assert!(matches!(sets.press(actor(99, 1), "aa"), Err(seconds) if seconds > 0));
        drop(line);
        started(sets.press(actor(99, 1), "aa"));
    }

    #[test]
    fn a_person_has_thirty_presses_an_hour_and_a_workspace_sixty() {
        let sets = sets(StickerLimits::default());
        let press = |member| sets.press(actor(1, member), "aa").map(drop);
        for _ in 0..30 {
            press(1).unwrap();
        }
        let wait = press(1).unwrap_err();
        assert!((3500..=3601).contains(&wait), "{wait}");
        for _ in 0..30 {
            press(2).unwrap();
        }
        assert!(press(3).is_err(), "the workspace's sixty are spent");
        sets.press(actor(2, 1), "aa").map(drop).unwrap();
    }

    #[test]
    fn presses_come_back_after_the_window() {
        let sets = sets(StickerLimits {
            per_member: 1,
            window: Duration::from_millis(30),
            ..StickerLimits::default()
        });
        sets.press(actor(1, 1), "aa").map(drop).unwrap();
        assert!(sets.press(actor(1, 1), "aa").is_err());
        std::thread::sleep(Duration::from_millis(40));
        sets.press(actor(1, 1), "aa").map(drop).unwrap();
    }
}
