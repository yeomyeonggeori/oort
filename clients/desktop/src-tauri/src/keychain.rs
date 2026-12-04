// Refresh token storage in the OS credential store (ADR-0133 P2, MOMO-603).
//
// In the browser the refresh token lives in localStorage, and `clients/web/src/lib/session.ts`
// says plainly why that is a bound rather than a fix: any script that reaches the
// origin can read it and keep rotating it for 30 days. Inside the shell there is
// a better place — the macOS Keychain / Windows Credential Manager / Secret
// Service — and reaching it needs Rust, which is exactly why this is the plugin
// layer's job and not the React tree's.
//
// The surface is deliberately NOT a generic key-value store. There is one secret
// with one name, so the commands take no key: a free-form `keychain_get(key)`
// would let any script in the webview enumerate whatever else this app ever
// stores, which throws away most of what the keychain was for.
//
// Since #3106 the token also never comes back OUT: the shell rotates it itself
// (`session_refresh`), and the webview gets a handle (`shell:` + a hash) to
// tell one stored token from another. A second item under the same service,
// `refresh-token-origin`, pins the token to the server it belongs to; it is
// not secret.
//
// Keychain calls can block on a user prompt (macOS asks before an unfamiliar
// binary reads an existing item), so every call goes through `spawn_blocking`
// rather than stalling the IPC thread.

use keyring::{Entry, Error as KeyringError};
use tauri::async_runtime::spawn_blocking;

/// Keychain service name. Matches the bundle identifier (`app.momo.desktop`) and
/// is stable across builds on purpose — it is the identity a stored token is
/// filed under, so changing it silently orphans every session.
#[cfg(not(feature = "e2e"))]
const SERVICE: &str = "app.momo.desktop";
/// e2e builds (#6285) file their items under their own service so a test run can never read, rotate
/// or overwrite a signed-in install's token.
#[cfg(feature = "e2e")]
const SERVICE: &str = "app.momo.desktop.e2e";
/// Account name for the one secret this shell stores.
const ACCOUNT: &str = "refresh-token";

fn entry() -> Result<Entry, KeyringError> {
    Entry::new(SERVICE, ACCOUNT)
}

// ---- account slots (ADR-0227 D2, #6176) ---------------------------------------
//
// A device holds up to nine sign-ins, one per SLOT. The commands take a slot
// NUMBER, never a key name, so this stays what it was: not a key-value store.
// A number outside 1..=9 is refused before the credential store is touched.
// Slot 1 is the single-login build's item — same service, same accounts
// (`refresh-token`, `refresh-token-origin`), byte for byte — so rolling back
// never asks for a sign-in again. Slots 2..=9 keep the token and the origin it
// may go to in ONE item (`refresh-token.slot<N>`): there is no moment at which
// a slot-2 token is stored without its pin, and no pin to take on first use.

/// The lowest and highest slot (ADR-0227 O-1).
pub const SLOT_MIN: u8 = 1;
pub const SLOT_MAX: u8 = 9;

/// The slot a command names. None is slot 1 (the single-login build's calls
/// carry none); anything outside 1..=9 is refused here, before any keychain
/// call. A string or a number past 255 never gets this far: the command's
/// arguments do not deserialize.
pub fn account_slot(slot: Option<u8>) -> Result<u8, String> {
    match slot.unwrap_or(SLOT_MIN) {
        slot @ SLOT_MIN..=SLOT_MAX => Ok(slot),
        _ => Err("account_slot_out_of_range".into()),
    }
}

/// The keychain account a slot's item is filed under.
fn slot_account(slot: u8) -> String {
    if slot == SLOT_MIN {
        ACCOUNT.to_owned()
    } else {
        format!("{ACCOUNT}.slot{slot}")
    }
}

/// A slot 2..=9 item: the token and the only origin it may be presented to.
#[derive(serde::Serialize, serde::Deserialize)]
struct PinnedToken {
    origin: String,
    token: String,
}

fn encode_pinned(origin: &str, token: &str) -> String {
    serde_json::json!({ "origin": origin, "token": token }).to_string()
}

fn decode_pinned(raw: &str) -> Result<PinnedToken, String> {
    serde_json::from_str(raw).map_err(|_| "session_slot_item_unreadable".to_string())
}

/// One raw keychain item. The seam the slot logic is tested through.
pub trait RawItem: Send + Sync + 'static {
    fn get(&self) -> Result<Option<String>, String>;
    fn set(&self, value: &str) -> Result<(), String>;
    fn delete(&self) -> Result<(), String>;
}

/// The OS credential store's item for one slot account.
pub struct KeyringItem(String);

impl RawItem for KeyringItem {
    fn get(&self) -> Result<Option<String>, String> {
        match Entry::new(SERVICE, &self.0).and_then(|e| e.get_password()) {
            Ok(value) => Ok(Some(value)),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }
    fn set(&self, value: &str) -> Result<(), String> {
        Entry::new(SERVICE, &self.0)
            .and_then(|e| e.set_password(value))
            .map_err(|error| error.to_string())
    }
    fn delete(&self) -> Result<(), String> {
        match Entry::new(SERVICE, &self.0).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

/// Stage 1 holds one origin across every slot (ADR-0227 I-15, #6176): a token
/// for another origin is refused before it is stored, so the shell never
/// presents it anywhere. `others` are the pinned origins of the other slots.
pub fn admit_slot_origin(others: &[String], origin: &str) -> Result<(), String> {
    if others.iter().any(|other| other != origin) {
        return Err("account_origin_mismatch".into());
    }
    Ok(())
}

/// A slot 2..=9 write: the token and its pin in one item, refused before
/// anything is written when another slot holds another origin (ADR-0227
/// I-15). The store command writes a slot 2..=9 item through this only.
pub fn store_pinned<R: RawItem>(
    item: &R,
    others: &[String],
    origin: &str,
    token: &str,
) -> Result<(), String> {
    admit_slot_origin(others, origin)?;
    item.set(&encode_pinned(origin, token))
}

/// The pinned origins of every slot but `slot` that holds one.
#[cfg(desktop)]
fn other_slot_origins(slot: u8) -> Result<Vec<String>, String> {
    use crate::session_refresh::TokenStore as _;
    let mut origins = Vec::new();
    for other in SLOT_MIN..=SLOT_MAX {
        if other == slot {
            continue;
        }
        if let Some(origin) = store_for_slot(other).origin()? {
            origins.push(origin);
        }
    }
    Ok(origins)
}

/// What a slot holds, as read now. `Unreadable` (a locked keychain, a refused
/// prompt, an error) is never reported as `Absent` (ADR-0227 I-5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SlotState {
    Present,
    Absent,
    Unreadable,
}

pub fn slot_state<R: RawItem>(item: &R) -> SlotState {
    match item.get() {
        Ok(Some(_)) => SlotState::Present,
        Ok(None) => SlotState::Absent,
        Err(_) => SlotState::Unreadable,
    }
}

/// A slot 2..=9 store over one raw item (token and origin together).
#[cfg(desktop)]
pub struct PinnedSlotStore<R: RawItem>(pub R);

#[cfg(desktop)]
impl<R: RawItem> crate::session_refresh::TokenStore for PinnedSlotStore<R> {
    fn load(&self) -> Result<Option<String>, String> {
        match self.0.get()? {
            Some(raw) => Ok(Some(decode_pinned(&raw)?.token)),
            None => Ok(None),
        }
    }

    /// A rotation's successor, written over the same pin. With no pin there is
    /// nowhere this token may go: refused, nothing written.
    fn store(&self, token: &str) -> Result<(), String> {
        let origin = self.origin()?.ok_or("session_origin_unpinned")?;
        self.0.set(&encode_pinned(&origin, token))
    }

    fn clear(&self) -> Result<(), String> {
        self.0.delete()
    }

    fn origin(&self) -> Result<Option<String>, String> {
        match self.0.get()? {
            Some(raw) => Ok(Some(decode_pinned(&raw)?.origin)),
            None => Ok(None),
        }
    }

    /// The pin is written with the token at sign-in and never after. Clearing
    /// it is the item's deletion (`clear`), so None is a no-op.
    fn set_origin(&self, origin: Option<&str>) -> Result<(), String> {
        match origin {
            None => Ok(()),
            Some(_) => Err("session_origin_unpinned".into()),
        }
    }

    fn pins_on_first_use(&self) -> bool {
        false
    }
}

/// The store for a slot: slot 1's two items as before, or a slot 2..=9 item.
#[cfg(desktop)]
pub enum SlotStore {
    First(KeyringStore),
    Pinned(PinnedSlotStore<KeyringItem>),
}

#[cfg(desktop)]
pub fn store_for_slot(slot: u8) -> std::sync::Arc<SlotStore> {
    std::sync::Arc::new(if slot == SLOT_MIN {
        SlotStore::First(KeyringStore)
    } else {
        SlotStore::Pinned(PinnedSlotStore(KeyringItem(slot_account(slot))))
    })
}

#[cfg(desktop)]
impl crate::session_refresh::TokenStore for SlotStore {
    fn load(&self) -> Result<Option<String>, String> {
        match self {
            Self::First(store) => store.load(),
            Self::Pinned(store) => store.load(),
        }
    }
    fn store(&self, token: &str) -> Result<(), String> {
        match self {
            Self::First(store) => store.store(token),
            Self::Pinned(store) => store.store(token),
        }
    }
    fn clear(&self) -> Result<(), String> {
        match self {
            Self::First(store) => store.clear(),
            Self::Pinned(store) => store.clear(),
        }
    }
    fn origin(&self) -> Result<Option<String>, String> {
        match self {
            Self::First(store) => store.origin(),
            Self::Pinned(store) => store.origin(),
        }
    }
    fn set_origin(&self, origin: Option<&str>) -> Result<(), String> {
        match self {
            Self::First(store) => store.set_origin(origin),
            Self::Pinned(store) => store.set_origin(origin),
        }
    }
    fn pins_on_first_use(&self) -> bool {
        match self {
            Self::First(store) => store.pins_on_first_use(),
            Self::Pinned(store) => store.pins_on_first_use(),
        }
    }
}

/// Can this process read (or confirm the absence of) the stored item?
///
/// Reading a probably-absent entry is the only honest probe: it exercises the
/// same path a real read takes. `NoEntry` means the store answered.
fn probe() -> Result<(), KeyringError> {
    match entry()?.get_password() {
        Ok(_) | Err(KeyringError::NoEntry) => Ok(()),
        Err(error) => Err(error),
    }
}

async fn blocking<T, F>(work: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, KeyringError> + Send + 'static,
    T: Send + 'static,
{
    spawn_blocking(work)
        .await
        .map_err(|error| format!("keychain task failed: {error}"))?
        .map_err(|error| error.to_string())
}

/// True when this platform has a usable credential store.
///
/// The web side falls back to web storage when this is false, so a shell on a
/// machine with no Secret Service still signs in — it just does so with the
/// browser's guarantees, and says so.
///
/// ## Why the caller must not ask this at boot (MOMO-606)
///
/// macOS binds a keychain item's ACL to the **signature** of the binary that
/// wrote it. An item left by an earlier build with a different signature (the
/// unsigned spike, an ad-hoc dev build) is one this binary may not read, and
/// macOS does not answer that with an error: it puts up a **login keychain
/// password dialog**. Measured on 2026-07-25 with the signed 0.1.0-next.2
/// bundle against an item written by the unsigned spike: a modal appeared over
/// the window on launch, before the person had signed in or asked for anything.
///
/// Deleting the offending item is not a silent recovery either — `keyring`'s
/// `delete_credential` put up a **second** dialog for the same item (measured),
/// so an automatic delete-and-retry just doubles the prompts. (`security
/// delete-generic-password` does delete it without one, which is why the
/// operator instruction below is a shell one-liner rather than code.)
///
/// So the rule lives at the call site, in `clients/web/src/lib/session.ts`: the
/// credential store is touched only when there is a session to resume or a
/// token to move. A first launch never asks, because the answer would not be
/// used until sign-in anyway.
///
/// On a developer machine that already has an orphaned item:
///
/// ```sh
/// security delete-generic-password -s app.momo.desktop -a refresh-token
/// ```
#[tauri::command]
pub async fn keychain_available() -> bool {
    blocking(|| Ok(probe().is_ok())).await.unwrap_or(false)
}

/// What `getRefreshToken()` answers in the webview while the shell holds the
/// token (#3106): `shell:` + 32 hex of its SHA-256, or `None` when there is no
/// session to resume. The raw token never comes back across the bridge — it
/// used to (`keychain_load_refresh_token`, removed), which let any script in
/// the webview read it; now the shell rotates it itself
/// (`session_refresh_attempt`) and the webview only needs to tell one stored
/// token from another.
#[cfg(desktop)]
#[tauri::command]
pub async fn keychain_refresh_token_handle(
    app: tauri::AppHandle,
    slot: Option<u8>,
) -> Result<Option<String>, String> {
    use crate::session_refresh::TokenStore as _;
    use tauri::Manager as _;
    let slot = account_slot(slot)?;
    let shell = app.state::<crate::session_refresh::SessionShell>();
    let _one = shell.gate(slot).lock().await;
    if slot != SLOT_MIN {
        let store = store_for_slot(slot);
        return spawn_blocking(move || store.load())
            .await
            .map_err(|error| format!("keychain task failed: {error}"))?
            .map(|token| token.map(|token: String| crate::session_refresh::handle_of(&token)));
    }
    blocking(|| match entry()?.get_password() {
        Ok(token) => Ok(Some(crate::session_refresh::handle_of(&token))),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(error) => Err(error),
    })
    .await
}

/// Which slots hold a token (ADR-0227 D3, #6176), for the start-up sweep of
/// slots the ledger no longer lists. Slot 1 is read only when `include_first`
/// — the webview asks for it only when it has a session to resume (MOMO-606:
/// an orphaned slot-1 item from another build's signature answers a read with
/// a password dialog). Never reads more than 1..=9.
#[cfg(desktop)]
#[derive(serde::Serialize)]
pub struct SlotStateAnswer {
    slot: u8,
    state: SlotState,
}

#[cfg(desktop)]
#[tauri::command]
pub async fn keychain_slot_states(include_first: bool) -> Result<Vec<SlotStateAnswer>, String> {
    let first = if include_first {
        SLOT_MIN
    } else {
        SLOT_MIN + 1
    };
    spawn_blocking(move || {
        (first..=SLOT_MAX)
            .map(|slot| SlotStateAnswer {
                slot,
                state: slot_state(&KeyringItem(slot_account(slot))),
            })
            .collect()
    })
    .await
    .map_err(|error| format!("keychain task failed: {error}"))
}

/// Stores (or replaces) the refresh token. `origin` is the server it belongs
/// to (`https://host[:port]`, #3106): the shell will present this token only
/// there, so a script cannot point `session_refresh_attempt` at another host.
/// Required: a store without one is refused (the web layer then keeps the
/// session in web storage). Only an item written by a build before #3106 is
/// unpinned; its first rotation records the origin it is asked for.
#[cfg(desktop)]
#[tauri::command]
pub async fn keychain_store_refresh_token(
    app: tauri::AppHandle,
    token: String,
    origin: Option<String>,
    slot: Option<u8>,
) -> Result<(), String> {
    use tauri::Manager as _;
    let slot = account_slot(slot)?;
    if token.is_empty() {
        return Err("refusing to store an empty refresh token".into());
    }
    // A handle is not a token; storing one would lose the session.
    if token.starts_with(crate::session_refresh::HANDLE_PREFIX) {
        return Err("refusing to store a handle as a refresh token".into());
    }
    // Always pinned on the desktop: an unpinned token would take whatever
    // origin its first rotation names (#3106 review).
    let origin = Some(
        origin
            .as_deref()
            .and_then(crate::session_refresh::origin_of)
            .ok_or("refusing a refresh token without its http(s) server origin")?,
    );
    let shell = app.state::<crate::session_refresh::SessionShell>();
    let _one = shell.gate(slot).lock().await;
    // A new sign-in: a token stashed by an earlier clear belongs to another
    // session and must not be revoked with this one's access token.
    shell.forget_pending_revoke(slot);
    if slot != SLOT_MIN {
        // Token and pin in one write: never one without the other.
        let item = KeyringItem(slot_account(slot));
        let origin = origin.ok_or("refusing a refresh token without its http(s) server origin")?;
        return spawn_blocking(move || {
            // Stage 1: every slot on one origin (ADR-0227 I-15). A slot whose
            // origin cannot be read fails this closed.
            store_pinned(&item, &other_slot_origins(slot)?, &origin, &token)
        })
        .await
        .map_err(|error| format!("keychain task failed: {error}"))?;
    }
    blocking(move || {
        entry()?.set_password(&token)?;
        write_origin(origin.as_deref())
    })
    .await
}

/// Deletes the stored refresh token. Succeeds when there was nothing to delete —
/// logout must never fail because the device was already clean.
///
/// The token is kept in memory (never on disk) until `session_revoke` takes
/// it: the web layer wipes the store BEFORE it revokes (a slow network must
/// never leave a usable token on the device), and the revocation needs the
/// token the webview no longer holds (#3106).
#[cfg(desktop)]
#[tauri::command]
pub async fn keychain_clear_refresh_token(
    app: tauri::AppHandle,
    slot: Option<u8>,
    expected_handle: Option<String>,
) -> Result<(), String> {
    use crate::session_refresh::TokenStore as _;
    use tauri::Manager as _;
    let slot = account_slot(slot)?;
    let shell = app.state::<crate::session_refresh::SessionShell>();
    // Behind any rotation in flight, so what is stashed is the token it wrote.
    let _one = shell.gate(slot).lock().await;
    if slot != SLOT_MIN {
        let store = store_for_slot(slot);
        if let Some(expected) = expected_handle {
            let checked = store.clone();
            let matches = spawn_blocking(move || {
                checked.load().map(|token| {
                    token.is_some_and(|value| crate::session_refresh::handle_of(&value) == expected)
                })
            })
            .await
            .map_err(|error| error.to_string())??;
            if !matches {
                return Ok(());
            }
        }
        // The token and the pin leave the keychain in one item: both are kept
        // for `session_revoke`, which is then held to that pin (ADR-0227 I-1).
        let stashed = {
            let store = store.clone();
            spawn_blocking(move || crate::session_refresh::stash_of(&*store))
                .await
                .map_err(|error| format!("keychain task failed: {error}"))?
        };
        if let Some(stashed) = stashed {
            shell.stash_for_revoke(slot, stashed);
        }
        return spawn_blocking(move || store.clear())
            .await
            .map_err(|error| format!("keychain task failed: {error}"))?;
    }
    let stored = blocking(|| match entry()?.get_password() {
        Ok(token) => {
            let mut item = crate::session_refresh::Stashed::token(token);
            item.origin = KeyringStore.origin().ok().flatten();
            Ok(Some(item))
        }
        Err(KeyringError::NoEntry) => Ok(None),
        Err(error) => Err(error),
    })
    .await?;
    if let Some(expected) = expected_handle {
        if stored
            .as_ref()
            .is_none_or(|item| crate::session_refresh::handle_of(&item.token) != expected)
        {
            return Ok(());
        }
    }
    if let Some(item) = stored {
        shell.stash_for_revoke(slot, item);
    }
    blocking(|| match entry()?.delete_credential() {
        Ok(()) => Ok(()),
        Err(KeyringError::NoEntry) => Ok(()),
        Err(error) => Err(error),
    })
    .await
}

#[cfg(not(desktop))]
#[tauri::command]
pub async fn keychain_store_refresh_token(token: String) -> Result<(), String> {
    if token.is_empty() {
        return Err("refusing to store an empty refresh token".into());
    }
    blocking(move || entry()?.set_password(&token)).await
}

#[cfg(not(desktop))]
#[tauri::command]
pub async fn keychain_clear_refresh_token() -> Result<(), String> {
    blocking(|| match entry()?.delete_credential() {
        Ok(()) => Ok(()),
        Err(KeyringError::NoEntry) => Ok(()),
        Err(error) => Err(error),
    })
    .await
}

// ---- the shell's own rotation (#3106) ---------------------------------------

/// Account for the origin the stored token belongs to. Not secret.
#[cfg(desktop)]
const ORIGIN_ACCOUNT: &str = "refresh-token-origin";

#[cfg(desktop)]
fn origin_entry() -> Result<Entry, KeyringError> {
    Entry::new(SERVICE, ORIGIN_ACCOUNT)
}

#[cfg(desktop)]
fn write_origin(origin: Option<&str>) -> Result<(), KeyringError> {
    match origin {
        Some(origin) => origin_entry()?.set_password(origin),
        None => match origin_entry()?.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(error) => Err(error),
        },
    }
}

/// The OS credential store as `session_refresh::TokenStore`. Same service
/// and account as the commands above: one token, no key parameter.
#[cfg(desktop)]
pub struct KeyringStore;

#[cfg(desktop)]
impl crate::session_refresh::TokenStore for KeyringStore {
    fn load(&self) -> Result<Option<String>, String> {
        match entry().and_then(|e| e.get_password()) {
            Ok(token) => Ok(Some(token)),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn store(&self, token: &str) -> Result<(), String> {
        entry()
            .and_then(|e| e.set_password(token))
            .map_err(|error| error.to_string())
    }

    fn clear(&self) -> Result<(), String> {
        match entry().and_then(|e| e.delete_credential()) {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }

    fn origin(&self) -> Result<Option<String>, String> {
        match origin_entry().and_then(|e| e.get_password()) {
            Ok(origin) => Ok(Some(origin)),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn set_origin(&self, origin: Option<&str>) -> Result<(), String> {
        write_origin(origin).map_err(|error| error.to_string())
    }
}
