// This Mac's human device key — ADR-0146 개정 2026-09-28 R2-E5 (#3025).
//
// The desktop app is the **root of trust** (D-6): its Secure Enclave P-256 key
// (D-1, D-3) signs the person's instructions (`momo.human.control.v1`),
// approves a phone as an instruction device (`device_endorse.v1`) and revokes
// one (`device_revoke.v1`). The webview never touches the key and never hands
// over bytes to sign; it calls these commands with typed fields, and the
// shell builds the statement, shows it in a native dialog, and only then asks
// the enclave:
//
//   device_key_status          support (ready/absent/unsupported/unsigned_build/
//                              entitlement_missing), public key + fingerprint,
//                              this workspace's root binding, the host's pin
//   device_key_create          make the enclave key (no fallback key, ever)
//   device_key_bind_root       after the server registered the key (password
//                              re-entered in the web UI): remember key id ↔
//                              workspace, then `pin_root` on this Mac's workd
//   device_key_sign_control    momo.human.control.v2 (input · spawn; #3028)
//                              and v3 for permission (#3128: the shell
//                              re-hashes the host's preview, shows it in the
//                              dialog and signs its hash)
//   device_key_sign_endorse    device_endorse.v1 for a phone key; records
//                              (key id → public key) in `endorsed.json`
//   device_key_sign_revoke     device_revoke.v2 over the public key THIS shell
//                              recorded for that id (never the webview's),
//                              delivered to workd over the code-signed socket
//                              right away (D-7)
//   device_key_deliver_revocation  hand a stored letter to workd again
//   device_key_sign_rebind     device_rebind.v1 (#3103): this Mac's own key,
//                              left live on an ended sign-in, moves onto the
//                              current one (the key's own signature, no
//                              password; ADR-0146 D-7 증보 #3097)
//   device_key_reset_signature_requirement
//                              lower this Mac's workd signature latch
//                              (`reset_signature_requirement`, #3117) — only
//                              after the native dialog; nothing is signed
//                              (#3129)
//
// Only `capabilities/device-key.json` grants them: the main webview, bundled
// origin, macOS.
//
// Every enclave call runs on one worker thread, one at a time, which also owns
// the reuse window's `LAContext` (not `Send`). Confirmation dialogs run on the
// main thread and the worker waits for them.

mod confirm;
pub(crate) mod enclave;
pub mod payload;

use std::collections::BTreeMap;
use std::io::Write as _;
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _, PermissionsExt as _};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::Manager;
use uuid::Uuid;

use enclave::{AuthWindow, EnclaveError};
use payload::{
    ControlContent, ControlRequest, EndorseRequest, RebindRequest, RevokeRequest, Signer,
    Statement, Summary, P256_PUBLIC_KEY_LEN,
};

/// Shown by Touch ID / the password sheet when a fresh authentication is due.
const AUTH_REASON: &str = "지시에 서명";
/// The same prompt for a rebind (#3103). macOS sets the reason inside its own
/// sentence, so it stays a phrase like `AUTH_REASON`.
const REBIND_AUTH_REASON: &str = "서명 키를 새 로그인에 다시 연결";
/// Shown by Touch ID / the Mac password sheet when binding this Mac as the root
/// signing device (#7463 MA2), localized across all seven supported languages.
/// macOS embeds this phrase inside its own sentence, so each entry stays a phrase.
pub(crate) fn bind_auth_reason(locale: &str) -> &'static str {
    match locale {
        "ko-KR" => "이 맥을 지시 서명 기기로 등록",
        "en-US" => "register this Mac as an instruction-signing device",
        "ja-JP" => "このMacを指示署名デバイスとして登録",
        "zh-Hans" => "将此 Mac 注册为指令签名设备",
        "zh-Hant" => "將此 Mac 註冊為指令簽章裝置",
        "es-419" => "registrar esta Mac como dispositivo de firma de instrucciones",
        "fr-FR" => "enregistrer ce Mac comme appareil de signature d'instructions",
        _ => "register this Mac as an instruction-signing device",
    }
}

/// Native confirmation dialog copy when binding this Mac as the root signing
/// device (#7463 MA2), localized across all seven supported languages.
pub(crate) fn bind_root_summary(
    locale: &str,
    fingerprint: &str,
    workspace_short: &str,
    key_short: &str,
) -> Summary {
    match locale {
        "ko-KR" => Summary {
            title: "oort: 이 맥을 지시 서명의 뿌리로 씁니다".into(),
            body: format!(
                "지문: {fingerprint}\n워크스페이스 {workspace_short}, 키 {key_short}\n이 맥의 작업 호스트가 이 키를 뿌리로 고정합니다. 고정은 이 맥에서만 되돌릴 수 있습니다."
            ),
            confirm: "뿌리로 쓰기".into(),
            full_text: None,
        },
        "ja-JP" => Summary {
            title: "oort: このMacを指示署名のルートとして使用します".into(),
            body: format!(
                "フィンガープリント: {fingerprint}\nワークスペース {workspace_short}、キー {key_short}\nこのMacの作業ホストがこのキーをルートとして固定します。固定の解除はこのMacからのみ行えます。"
            ),
            confirm: "ルートとして使う".into(),
            full_text: None,
        },
        "zh-Hans" => Summary {
            title: "oort: 将此 Mac 用作指令签名的根设备".into(),
            body: format!(
                "指纹：{fingerprint}\n工作区 {workspace_short}，密钥 {key_short}\n此 Mac 的工作主机将固定此密钥为根密钥。只能在此 Mac 上重置固定。"
            ),
            confirm: "用作根设备".into(),
            full_text: None,
        },
        "zh-Hant" => Summary {
            title: "oort: 將此 Mac 用作指令簽章的根裝置".into(),
            body: format!(
                "指紋：{fingerprint}\n工作區 {workspace_short}，金鑰 {key_short}\n此 Mac 的工作主機將固定此金鑰為根金鑰。只能在此 Mac 上重設固定。"
            ),
            confirm: "用作根裝置".into(),
            full_text: None,
        },
        "es-419" => Summary {
            title: "oort: Usar esta Mac como dispositivo raíz de firma".into(),
            body: format!(
                "Huella digital: {fingerprint}\nEspacio de trabajo {workspace_short}, clave {key_short}\nEl host de trabajo de esta Mac fijará esta clave como raíz. Solo puedes restablecerla desde esta Mac."
            ),
            confirm: "Usar como raíz".into(),
            full_text: None,
        },
        "fr-FR" => Summary {
            title: "oort: Utiliser ce Mac comme appareil racine de signature".into(),
            body: format!(
                "Empreinte : {fingerprint}\nEspace de travail {workspace_short}, clé {key_short}\nL'hôte de travail de ce Mac épinglera cette clé comme racine. La réinitialisation n'est possible que depuis ce Mac."
            ),
            confirm: "Utiliser comme racine".into(),
            full_text: None,
        },
        _ => Summary {
            title: "oort: Use this Mac as your root signing device".into(),
            body: format!(
                "Fingerprint: {fingerprint}\nWorkspace {workspace_short}, key {key_short}\nThis Mac's work host will pin this key as its root. You can only reset the pin from this Mac."
            ),
            confirm: "Use as root".into(),
            full_text: None,
        },
    }
}

// ---- the testable core ------------------------------------------------------

/// What the flow needs from the platform: a confirmation and an enclave
/// signature. The real one is AppKit + the Secure Enclave; the tests use a
/// software key and a scripted answer.
pub trait Platform {
    fn confirm(&mut self, summary: &Summary) -> bool;
    /// The enclave key's public half and a DER signature over `message`.
    fn sign(
        &mut self,
        message: &[u8],
    ) -> Result<([u8; P256_PUBLIC_KEY_LEN], Vec<u8>), EnclaveError>;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Signed {
    /// base64 raw r‖s, low-s.
    pub signature: String,
    pub public_key: String,
    pub payload_sha256: String,
}

/// Build → confirm → sign → check. `root_public_key` is the key this
/// workspace's root binding recorded; the enclave must still hold it.
pub fn sign_statement(
    platform: &mut impl Platform,
    statement: &Statement,
    root_public_key: &str,
    now_ms: i64,
    local_host: Option<Uuid>,
) -> Result<Signed, String> {
    let bytes = statement
        .signed_bytes(now_ms)
        .map_err(|error| format!("device_key_payload_rejected: {}", error.code()))?;
    let summary = statement.summary(local_host);
    // H5 (#3120): a `host_register` is never asked about in a dialog that
    // leaves out the host key, the host id or the label.
    if let Statement::Control { request, .. } = statement {
        if !payload::host_register_dialog_complete(&summary, request) {
            return Err("device_key_dialog_incomplete".into());
        }
    }
    if !platform.confirm(&summary) {
        return Err("device_key_declined".into());
    }
    let (public_key, der) = platform.sign(&bytes).map_err(|error| error.code())?;
    let public_b64 = BASE64.encode(public_key);
    if public_b64 != root_public_key {
        return Err("device_key_changed".into());
    }
    let raw = payload::der_to_raw_low_s(&der)
        .ok_or_else(|| "device_key_failed: signature encoding".to_string())?;
    if !payload::verify_raw(&public_key, &bytes, &raw) {
        return Err("device_key_failed: signature does not verify".into());
    }
    Ok(Signed {
        signature: BASE64.encode(raw),
        public_key: public_b64,
        payload_sha256: hex::encode(Sha256::digest(&bytes)),
    })
}

// ---- root bindings on disk --------------------------------------------------

/// This Mac's key as each workspace's server knows it (`member_device_key`
/// row id), written when the person bound it after registering.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RootBinding {
    pub key_id: Uuid,
    pub member_id: Uuid,
    pub public_key: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bindings {
    #[serde(default)]
    pub roots: BTreeMap<Uuid, RootBinding>,
}

fn bindings_path(app_data: &Path) -> PathBuf {
    app_data.join("device-key").join("roots.json")
}

pub fn load_bindings(path: &Path) -> Bindings {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// 0600 in a 0700 folder, written through a sibling + rename.
pub fn save_bindings(path: &Path, bindings: &Bindings) -> Result<(), String> {
    save_private_json(path, bindings)
}

/// Revocation letters this shell signed, by target key id. The only letters
/// `device_key_deliver_revocation` will hand to workd again: a page script
/// cannot replay a letter with a public key of its choosing (security
/// review H1).
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Letters {
    #[serde(default)]
    pub letters: BTreeMap<Uuid, StoredLetter>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredLetter {
    pub workspace_id: Uuid,
    pub revoked_at_ms: i64,
    pub signature: String,
    pub target_public_key: String,
}

/// The phone keys this shell endorsed, by key id (#3028, E7 인계 ③ High).
/// A revocation signs the public key recorded HERE: the webview carries server
/// data, and a server that could name the public key of a revocation could
/// make the root sign "revoke key A" over key B (or over a decoy, letting A
/// come back under a new id).
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Endorsed {
    #[serde(default)]
    pub keys: BTreeMap<Uuid, EndorsedKey>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndorsedKey {
    pub workspace_id: Uuid,
    pub public_key: String,
}

fn endorsed_path(app_data: &Path) -> PathBuf {
    app_data.join("device-key").join("endorsed.json")
}

pub fn load_endorsed(path: &Path) -> Endorsed {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// The public key a revocation of `target_key_id` signs: only one this shell
/// endorsed for the same workspace. Anything else is refused by name.
pub fn revocation_target(
    endorsed: &Endorsed,
    workspace_id: Uuid,
    target_key_id: Uuid,
) -> Result<String, String> {
    endorsed
        .keys
        .get(&target_key_id)
        .filter(|key| key.workspace_id == workspace_id)
        .map(|key| key.public_key.clone())
        .ok_or_else(|| "device_key_not_endorsed_here".to_string())
}

/// May this shell endorse `public_key` under `target_key_id`? Checked BEFORE
/// the dialog, so a letter this shell would not record is never signed
/// (#3028 security review M1: the id is the webview's, unsigned, and not on
/// the dialog, so a page could otherwise file a real phone's key under a
/// stolen phone's id, or under this Mac's own root id).
///
/// - never this Mac's own root key id;
/// - an id already recorded keeps its key (no overwrite with another key);
/// - a key already recorded under another id is not filed twice.
pub fn endorse_precheck(
    endorsed: &Endorsed,
    workspace_id: Uuid,
    root_key_id: Uuid,
    target_key_id: Uuid,
    public_key: &str,
) -> Result<(), String> {
    if target_key_id == root_key_id {
        return Err("device_key_endorse_conflict: root".into());
    }
    if let Some(known) = endorsed.keys.get(&target_key_id) {
        if known.public_key != public_key || known.workspace_id != workspace_id {
            return Err("device_key_endorse_conflict: id".into());
        }
    }
    if endorsed.keys.iter().any(|(id, key)| {
        *id != target_key_id && key.public_key == public_key && key.workspace_id == workspace_id
    }) {
        return Err("device_key_endorse_conflict: key".into());
    }
    Ok(())
}

/// Before a root binding is written: may this Mac's workd take `current` for
/// this workspace? Compared by PUBLIC KEY (#3078): a re-login gives the same
/// enclave key a new server id, and workd rebinds that over the local socket.
/// Only a workd from before #3078 (no `rootPublicKey`) falls back to the id.
pub fn bind_precheck(
    trust: Option<&crate::work_host::HostTrust>,
    workspace_id: Uuid,
    member_id: Uuid,
    key_id: Uuid,
    current_public_key: &str,
) -> Result<(), String> {
    let Some(trust) = trust else { return Ok(()) };
    let ours = trust.workspace_id == workspace_id.to_string()
        && trust.owner_member_id == member_id.to_string();
    if !ours {
        return Ok(());
    }
    match (
        trust.root_public_key.as_deref(),
        trust.root_key_id.as_deref(),
    ) {
        (Some(pinned), _) if pinned != current_public_key => {
            Err("device_key_host_pinned_other".into())
        }
        (Some(_), _) => Ok(()),
        (None, Some(pinned)) if pinned != key_id.to_string() => {
            Err("device_key_host_pinned_other".into())
        }
        _ => Ok(()),
    }
}

fn letters_path(app_data: &Path) -> PathBuf {
    app_data.join("device-key").join("revocations.json")
}

pub fn load_letters(path: &Path) -> Letters {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_private_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let folder = path.parent().ok_or("device_key_failed: no folder")?;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(folder)
        .map_err(|error| format!("device_key_failed: {error}"))?;
    std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("device_key_failed: {error}"))?;
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&temporary);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)
        .map_err(|error| format!("device_key_failed: {error}"))?;
    let body = serde_json::to_vec_pretty(value).expect("state serializes");
    file.write_all(&body)
        .and_then(|()| file.sync_all())
        .map_err(|error| format!("device_key_failed: {error}"))?;
    std::fs::rename(&temporary, path).map_err(|error| format!("device_key_failed: {error}"))
}

// ---- the worker -------------------------------------------------------------

type Job = Box<dyn FnOnce(&mut Worker) + Send>;

/// Lives on the worker thread only.
pub struct Worker {
    app: tauri::AppHandle,
    auth: AuthWindow,
    /// When the person last declined a dialog: a page script that keeps
    /// raising dialogs to catch a click gets none for a short while after a
    /// "no" (security review M3).
    declined_at: Option<std::time::Instant>,
}

/// Quiet period after a declined dialog.
const DECLINE_COOLDOWN: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct DeviceKeyState {
    jobs: Mutex<Option<mpsc::Sender<Job>>>,
    /// One binding write at a time.
    bindings: Mutex<()>,
}

impl DeviceKeyState {
    fn submit(&self, app: &tauri::AppHandle, job: Job) -> Result<(), String> {
        let mut guard = self.jobs.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            let (tx, rx) = mpsc::channel::<Job>();
            let app = app.clone();
            std::thread::Builder::new()
                .name("oort-device-key".into())
                .spawn(move || {
                    let mut worker = Worker {
                        app,
                        auth: AuthWindow::new(enclave::clamp_window(
                            enclave::REUSE_WINDOW_DEFAULT_SECS,
                        )),
                        declined_at: None,
                    };
                    for job in rx {
                        job(&mut worker);
                    }
                })
                .map_err(|error| format!("device_key_failed: {error}"))?;
            *guard = Some(tx);
        }
        guard
            .as_ref()
            .expect("worker started")
            .send(job)
            .map_err(|_| "device_key_failed: worker stopped".to_string())
    }
}

/// Run `work` on the worker and wait for it (off the IPC thread).
async fn on_worker<T: Send + 'static>(
    app: tauri::AppHandle,
    work: impl FnOnce(&mut Worker) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (tx, rx) = mpsc::channel();
        let state = app.state::<DeviceKeyState>();
        state.submit(
            &app,
            Box::new(move |worker| {
                let _ = tx.send(work(worker));
            }),
        )?;
        rx.recv()
            .map_err(|_| "device_key_failed: worker stopped".to_string())?
    })
    .await
    .map_err(|error| format!("device_key_failed: {error}"))?
}

struct EnclavePlatform<'a> {
    worker: &'a mut Worker,
    group: String,
    reason: &'static str,
}

impl Platform for EnclavePlatform<'_> {
    fn confirm(&mut self, summary: &Summary) -> bool {
        self.worker.confirm(summary.clone())
    }

    fn sign(
        &mut self,
        message: &[u8],
    ) -> Result<([u8; P256_PUBLIC_KEY_LEN], Vec<u8>), EnclaveError> {
        let context = self.worker.auth.context(self.reason)?;
        let result = (|| {
            let key = enclave::find(&self.group, Some(&context))?.ok_or(EnclaveError::Absent)?;
            let public = enclave::public_key(&key)?;
            let der = enclave::sign_der(&key, message)?;
            Ok((public, der))
        })();
        match &result {
            Ok(_) => self.worker.auth.authenticated(context),
            Err(_) => self.worker.auth.forget(),
        }
        result
    }
}

impl Worker {
    fn confirm(&mut self, summary: Summary) -> bool {
        if let Some(at) = self.declined_at {
            if at.elapsed() < DECLINE_COOLDOWN {
                return false;
            }
        }
        let cancel = self
            .app_data()
            .map(|root| confirm::cancel_label(crate::locale::effective_locale_in(&root)))
            .unwrap_or_else(|_| confirm::cancel_label("en-US"));
        let yes = confirm::ask(&self.app, summary, cancel);
        self.declined_at = (!yes).then(std::time::Instant::now);
        yes
    }

    fn app_data(&self) -> Result<PathBuf, String> {
        self.app
            .path()
            .app_data_dir()
            .map_err(|error| format!("device_key_failed: app data folder: {error}"))
    }

    /// The enclave key's public half, or the named reason there is none.
    fn current_public_key(&self) -> Result<(String, String), EnclaveError> {
        let group = enclave::access_group()?;
        let key = enclave::find(&group, None)?.ok_or(EnclaveError::Absent)?;
        Ok((group, BASE64.encode(enclave::public_key(&key)?)))
    }

    fn signer_for(&self, workspace_id: Uuid) -> Result<(Signer, RootBinding), String> {
        let bindings = load_bindings(&bindings_path(&self.app_data()?));
        let binding = bindings
            .roots
            .get(&workspace_id)
            .cloned()
            .ok_or("device_key_not_root_here")?;
        Ok((
            Signer {
                workspace_id,
                member_id: binding.member_id,
                key_id: binding.key_id,
            },
            binding,
        ))
    }

    fn local_host(&self) -> Option<Uuid> {
        let state = self.app.state::<crate::work_host::WorkHostState>();
        let service = crate::work_host::service(&self.app, &state).ok()?;
        service
            .registered()
            .and_then(|r| Uuid::parse_str(&r.host_id).ok())
    }

    fn sign(&mut self, statement: Statement, root_public_key: &str) -> Result<Signed, String> {
        let group = enclave::access_group().map_err(|error| error.code())?;
        let local_host = self.local_host();
        let now = now_ms();
        let reason = match statement {
            Statement::Rebind { .. } => REBIND_AUTH_REASON,
            _ => AUTH_REASON,
        };
        let mut platform = EnclavePlatform {
            worker: self,
            group,
            reason,
        };
        sign_statement(&mut platform, &statement, root_public_key, now, local_host)
    }
}

fn short(id: Uuid) -> String {
    // The tail: a UUIDv7's head is its timestamp, so rows made the same day
    // share it and it would not tell two keys apart.
    let text = id.simple().to_string();
    text[text.len() - 8..].to_string()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---- workd delivery -----------------------------------------------------------

/// What happened on the local socket. The server path is the webview's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum HostDelivery {
    /// workd took it (`pin_root`: pinned now or already the same key).
    Delivered,
    /// This Mac is not running a host right now; the server path still
    /// carries a revocation (pendingControls.deviceRevocations).
    NotRunning,
    /// The host here belongs to another workspace or owner.
    OtherHost,
    /// workd refused, with its reason.
    Refused { reason: String },
}

fn host_delivery(
    app: &tauri::AppHandle,
    workspace_id: Uuid,
    member_id: Uuid,
    act: impl FnOnce(&crate::work_host::Service<'_>) -> Result<(), crate::work_host::WorkdError>,
) -> HostDelivery {
    let state = app.state::<crate::work_host::WorkHostState>();
    let Ok(service) = crate::work_host::service(app, &state) else {
        return HostDelivery::NotRunning;
    };
    let trust = match service.host_trust() {
        Ok(Some(trust)) => trust,
        Ok(None) => return HostDelivery::NotRunning,
        Err(error) => {
            return HostDelivery::Refused {
                reason: error.code(),
            }
        }
    };
    if trust.workspace_id != workspace_id.to_string()
        || trust.owner_member_id != member_id.to_string()
    {
        return HostDelivery::OtherHost;
    }
    match act(&service) {
        Ok(()) => HostDelivery::Delivered,
        Err(error) => HostDelivery::Refused {
            reason: error.code(),
        },
    }
}

fn pin_binding(app: &tauri::AppHandle, workspace_id: Uuid, binding: &RootBinding) -> HostDelivery {
    host_delivery(app, workspace_id, binding.member_id, |service| {
        service
            .pin_root(&binding.key_id.to_string(), &binding.public_key)
            .map(|_| ())
    })
}

/// After a host starts: pin this workspace's root if workd has none yet
/// (host registered after the key, or a local `reset-root`). Idempotent, and
/// only for a binding whose key the enclave still holds.
pub fn pin_after_start(app: &tauri::AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        // workd binds its socket shortly after start.
        let state = app.state::<crate::work_host::WorkHostState>();
        let mut trust = None;
        for _ in 0..25 {
            if let Ok(service) = crate::work_host::service(&app, &state) {
                if let Ok(Some(found)) = service.host_trust() {
                    trust = Some(found);
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        let Some(trust) = trust else { return };
        if trust.root_key_id.is_some() {
            return;
        }
        let Ok(workspace_id) = Uuid::parse_str(&trust.workspace_id) else {
            return;
        };
        let _ = tauri::async_runtime::block_on(on_worker(app.clone(), move |worker| {
            let bindings = load_bindings(&bindings_path(&worker.app_data()?));
            let Some(binding) = bindings.roots.get(&workspace_id).cloned() else {
                return Ok(());
            };
            let (_, current) = worker.current_public_key().map_err(|e| e.code())?;
            if current != binding.public_key {
                return Ok(());
            }
            let _ = pin_binding(&worker.app, workspace_id, &binding);
            Ok(())
        }));
    });
}

// ---- commands -----------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostPin {
    pub running: bool,
    /// The running host is this workspace's and this member's.
    pub matches: bool,
    pub pinned_root_key_id: Option<String>,
    /// `enforced` · `server_only` · `off` ([`crate::work_host::HostTrust::signature_enforcement`],
    /// #3117). `server_only` is the half state: the server requires device
    /// signatures and this Mac's host does not enforce them yet.
    pub signature_enforcement: &'static str,
    /// The running host is this workspace's, whoever's root is bound here
    /// (#3129): the half state is exactly when no root is bound, so `matches`
    /// cannot say whose host it is then.
    pub workspace_matches: bool,
    /// What the server last told the host (`None`: not yet, or an older workd).
    pub server_requires_signatures: Option<bool>,
    /// Why the host enforces: `config` · `server` · `unreadable`.
    pub signatures_required_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceKeyStatus {
    /// `ready` · `absent` · `unsupported` · `unsigned_build` ·
    /// `entitlement_missing` · `error`.
    pub support: &'static str,
    pub detail: Option<String>,
    pub public_key: Option<String>,
    pub fingerprint: Option<String>,
    /// This workspace's binding, when `workspaceId` was given.
    pub root: Option<RootBinding>,
    pub reuse_window_seconds: u64,
    pub host: Option<HostPin>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StatusRequest {
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
}

fn status_of(worker: &Worker, workspace_id: Option<Uuid>) -> DeviceKeyStatus {
    let reuse = worker.auth.window().as_secs();
    let (support, detail, public_key) = match worker.current_public_key() {
        Ok((_, key)) => ("ready", None, Some(key)),
        Err(error) => (error.support(), Some(error.code()), None),
    };
    let root = match (workspace_id, worker.app_data()) {
        (Some(ws), Ok(data)) => load_bindings(&bindings_path(&data))
            .roots
            .get(&ws)
            .cloned()
            // A binding whose key the enclave no longer holds is not a root.
            .filter(|binding| public_key.as_deref() == Some(binding.public_key.as_str())),
        _ => None,
    };
    let host = {
        let state = worker.app.state::<crate::work_host::WorkHostState>();
        crate::work_host::service(&worker.app, &state)
            .ok()
            .map(|service| match service.host_trust() {
                Ok(Some(trust)) => HostPin {
                    signature_enforcement: trust.signature_enforcement(),
                    workspace_matches: workspace_id.map(|w| w.to_string())
                        == Some(trust.workspace_id.clone()),
                    server_requires_signatures: trust.server_requires_signatures,
                    signatures_required_by: trust.signatures_required_by.clone(),
                    running: true,
                    matches: workspace_id.map(|w| w.to_string()) == Some(trust.workspace_id)
                        && root.as_ref().map(|r| r.member_id.to_string())
                            == Some(trust.owner_member_id),
                    pinned_root_key_id: trust.root_key_id,
                },
                _ => HostPin {
                    running: false,
                    matches: false,
                    pinned_root_key_id: None,
                    signature_enforcement: "off",
                    workspace_matches: false,
                    server_requires_signatures: None,
                    signatures_required_by: None,
                },
            })
    };
    DeviceKeyStatus {
        support,
        detail,
        fingerprint: public_key.as_deref().and_then(payload::fingerprint),
        public_key,
        root,
        reuse_window_seconds: reuse,
        host,
    }
}

#[tauri::command]
pub async fn device_key_status(
    app: tauri::AppHandle,
    request: Option<StatusRequest>,
) -> Result<DeviceKeyStatus, String> {
    let workspace_id = request.and_then(|r| r.workspace_id);
    on_worker(app, move |worker| Ok(status_of(worker, workspace_id))).await
}

/// Make the enclave key. An existing key is returned as is (idempotent); a
/// build that cannot hold one gets its named reason and no key.
#[tauri::command]
pub async fn device_key_create(app: tauri::AppHandle) -> Result<DeviceKeyStatus, String> {
    on_worker(app, move |worker| {
        match worker.current_public_key() {
            Ok(_) => {}
            Err(EnclaveError::Absent) => {
                let group = enclave::access_group().map_err(|e| e.code())?;
                enclave::create(&group).map_err(|e| e.code())?;
            }
            Err(error) => return Err(error.code()),
        }
        Ok(status_of(worker, None))
    })
    .await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BindRequest {
    pub workspace_id: Uuid,
    pub member_id: Uuid,
    /// The server's `member_device_key` id for this Mac's key.
    pub key_id: Uuid,
    /// The public key the server registered; must be this enclave's.
    pub public_key: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BindResult {
    pub status: DeviceKeyStatus,
    pub host: HostDelivery,
}

/// Gate root binding behind native confirmation followed by fresh user presence
/// (Touch ID / Mac login password, #7463 MA2). Does not sign any payload or
/// widen `SIGNING_SCHEMAS`: a decline or cancelled/failed presence check stops
/// before pinning or writing the root binding.
pub fn bind_root_after_confirm_and_auth<T>(
    summary: &Summary,
    auth_reason: &str,
    confirm: impl FnOnce(&Summary) -> bool,
    verify_presence: impl FnOnce(&str) -> Result<(), EnclaveError>,
    commit: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    if !confirm(summary) {
        return Err("device_key_declined".into());
    }
    verify_presence(auth_reason).map_err(|error| error.code())?;
    commit()
}

/// Remember the server's key id for this workspace and pin it on this Mac's
/// workd. Confirmed natively and then verified with Touch ID / Mac login
/// password: a pin is permanent until a local reset, so a script must not be
/// able to pin a key id of its choosing.
#[tauri::command]
pub async fn device_key_bind_root(
    app: tauri::AppHandle,
    request: BindRequest,
) -> Result<BindResult, String> {
    on_worker(app, move |worker| {
        let (_, current) = worker.current_public_key().map_err(|e| e.code())?;
        if current != request.public_key {
            return Err("device_key_changed".into());
        }
        // A host already pinned to another KEY would refuse this one for
        // good (only a local reset clears a pin): say so before anything is
        // written (security review M4). The same key under a new id (a
        // re-login) goes on to `pin_root`, which rebinds it (#3078).
        {
            let state = worker.app.state::<crate::work_host::WorkHostState>();
            if let Ok(service) = crate::work_host::service(&worker.app, &state) {
                if let Ok(Some(trust)) = service.host_trust() {
                    bind_precheck(
                        Some(&trust),
                        request.workspace_id,
                        request.member_id,
                        request.key_id,
                        &current,
                    )?;
                }
            }
        }
        let app_for_commit = worker.app.clone();
        let app_data = worker.app_data()?;
        let locale = crate::locale::effective_locale_in(&app_data);
        let summary = bind_root_summary(
            locale,
            &payload::fingerprint(&current).unwrap_or_default(),
            &short(request.workspace_id),
            &short(request.key_id),
        );
        let auth_reason = bind_auth_reason(locale);
        let host = bind_root_after_confirm_and_auth(
            &summary,
            auth_reason,
            |s| worker.confirm(s.clone()),
            enclave::verify_user_presence,
            || {
                let binding = RootBinding {
                    key_id: request.key_id,
                    member_id: request.member_id,
                    public_key: current,
                };
                // Pin first; the binding is written only when the host took it or
                // there is no host here to take it yet (pinned at its next start).
                let host = pin_binding(&app_for_commit, request.workspace_id, &binding);
                if let HostDelivery::Refused { reason } = &host {
                    return Err(format!("device_key_pin_refused: {reason}"));
                }
                {
                    let state = app_for_commit.state::<DeviceKeyState>();
                    let _one = state.bindings.lock().unwrap_or_else(|p| p.into_inner());
                    let path = bindings_path(&app_data);
                    let mut bindings = load_bindings(&path);
                    bindings.roots.insert(request.workspace_id, binding.clone());
                    save_bindings(&path, &bindings)?;
                }
                Ok(host)
            },
        )?;
        Ok(BindResult {
            status: status_of(worker, Some(request.workspace_id)),
            host,
        })
    })
    .await
}

/// The control kinds `device_key_sign_control` signs today (v2; a permission v3).
pub const SIGNABLE_CONTROL_KINDS: [&str; 3] = ["input", "spawn", "permission"];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlSigned {
    pub device_key_id: Uuid,
    pub device_public_key: String,
    pub signature: String,
    pub payload_sha256: String,
}

#[tauri::command]
pub async fn device_key_sign_control(
    app: tauri::AppHandle,
    request: ControlRequest,
) -> Result<ControlSigned, String> {
    // `bundle_manifest` is signable bytes (E1) but no surface asks for it yet,
    // and its dialog cannot yet show every bundle item: refused until it is
    // wired (security review H5). `host_register` is refused HERE for good
    // (#3120): the only host key worth vouching for is the one a
    // `momo-workd register` child of this shell just made, so it is signed
    // by `sign_host_register` from that child's own request, never from a
    // page's (a script must not choose the key a root vouches for).
    let kind = request.content.kind();
    if !SIGNABLE_CONTROL_KINDS.contains(&kind) {
        return Err(format!("device_key_kind_not_enabled: {kind}"));
    }
    on_worker(app, move |worker| {
        let (signer, binding) = worker.signer_for(request.workspace_id)?;
        let signed = worker.sign(Statement::Control { signer, request }, &binding.public_key)?;
        Ok(ControlSigned {
            device_key_id: signer.key_id,
            device_public_key: signed.public_key,
            signature: signed.signature,
            payload_sha256: signed.payload_sha256,
        })
    })
    .await
}

/// What a `momo-workd register` child asked to have signed (#3120), plus the
/// two facts only this shell knows: the workspace it is registering into and
/// the label it configured. Never a page's data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostRegisterAsk {
    pub workspace_id: Uuid,
    pub label: String,
    /// The child's own host public key (base64, 32 bytes).
    pub host_public_key: String,
    /// The server's `signing-context`; `None` when it has none.
    pub instance_id: Option<String>,
    pub server_time_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum HostRegisterAnswer {
    /// The `registration` object of `POST …/work-hosts`.
    Signed(Value),
    /// No root key of this Mac is bound for the workspace (or the server
    /// cannot verify a signature): register without one and let the server's
    /// `MOMO_HOST_REGISTER_SIGNATURE_REQUIRED` decide.
    Unsigned,
}

/// A statement lives this long: the dialog and Touch ID count against it, the
/// server accepts up to 10 minutes and a clock ±5 minutes off
/// (`signing-context`).
const HOST_REGISTER_LIFETIME_MS: i64 = 9 * 60 * 1000;

/// The `host_register` statement for `ask`, minus the signer: a fresh host id
/// candidate and nonce, on the server's clock (D-9 시계 보정).
pub fn host_register_request(
    ask: &HostRegisterAsk,
    instance_id: &str,
    host_id: Uuid,
    nonce: Uuid,
    now_ms: i64,
) -> ControlRequest {
    let issued_at_ms = ask.server_time_ms.unwrap_or(now_ms);
    ControlRequest {
        workspace_id: ask.workspace_id,
        instance_id: instance_id.to_string(),
        host_id,
        session_id: None,
        nonce,
        issued_at_ms,
        expires_at_ms: issued_at_ms.saturating_add(HOST_REGISTER_LIFETIME_MS),
        content: ControlContent::HostRegister {
            host_public_key_b64: ask.host_public_key.clone(),
            host_id,
            label: ask.label.clone(),
        },
    }
}

/// Have the workspace's root key vouch for the host key a register child just
/// made: native dialog with the whole statement, Touch ID, signature. Blocking
/// (call it off the async runtime). Not a Tauri command: a page cannot reach it.
pub fn sign_host_register(
    app: &tauri::AppHandle,
    ask: HostRegisterAsk,
) -> Result<HostRegisterAnswer, String> {
    let Some(instance_id) = ask.instance_id.clone() else {
        return Ok(HostRegisterAnswer::Unsigned);
    };
    let (tx, rx) = mpsc::channel();
    app.state::<DeviceKeyState>().submit(
        app,
        Box::new(move |worker| {
            let _ = tx.send(sign_host_register_on(worker, &ask, &instance_id));
        }),
    )?;
    rx.recv()
        .map_err(|_| "device_key_failed: worker stopped".to_string())?
}

/// Refuse to sign a `host_register` when this Mac's clock is more than the
/// server's window (`MAX_CLOCK_SKEW_MS`, 5 minutes) away from the server's
/// own, before any dialog. `None` (a server that gave no clock) is not
/// refused here: it gave no instance id either, so nothing is signed.
/// The message is what the person reads at the end of the failed
/// registration (workd relays it; it stays under the 120 characters the
/// answer line keeps).
pub(crate) fn check_host_register_clock(
    server_time_ms: Option<i64>,
    now_ms: i64,
) -> Result<(), String> {
    let Some(server) = server_time_ms else {
        return Ok(());
    };
    let skew = now_ms.saturating_sub(server);
    if skew.unsigned_abs() <= payload::MAX_CLOCK_SKEW_MS as u64 {
        return Ok(());
    }
    let minutes = skew.unsigned_abs().div_ceil(60_000);
    let side = if skew > 0 {
        "빠릅니다"
    } else {
        "느립니다"
    };
    Err(format!(
        "device_clock_skew: 이 Mac 시계가 서버보다 약 {minutes}분 {side}. 날짜·시간을 자동으로 맞춘 뒤 다시 등록하세요"
    ))
}

fn sign_host_register_on(
    worker: &mut Worker,
    ask: &HostRegisterAsk,
    instance_id: &str,
) -> Result<HostRegisterAnswer, String> {
    let (signer, binding) = match worker.signer_for(ask.workspace_id) {
        Ok(found) => found,
        Err(reason) if reason == "device_key_not_root_here" => {
            return Ok(HostRegisterAnswer::Unsigned)
        }
        Err(other) => return Err(other),
    };
    // #3154: the statement is dated by this Mac's clock and the server holds
    // it to ±5 minutes of its own. A Mac further off would sign, show a
    // dialog, and be refused as `device_signature_expired` afterwards.
    check_host_register_clock(ask.server_time_ms, now_ms())?;
    let request = host_register_request(ask, instance_id, Uuid::new_v4(), Uuid::new_v4(), now_ms());
    let (host_id, nonce, issued, expires) = (
        request.host_id,
        request.nonce,
        request.issued_at_ms,
        request.expires_at_ms,
    );
    let signed = worker.sign(Statement::Control { signer, request }, &binding.public_key)?;
    Ok(HostRegisterAnswer::Signed(json!({
        "deviceKeyId": signer.key_id,
        "hostId": host_id,
        "nonce": nonce,
        "issuedAtMs": issued,
        "expiresAtMs": expires,
        "signature": signed.signature,
    })))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndorseSigned {
    pub target_key_id: Uuid,
    pub root_key_id: Uuid,
    pub signature: String,
}

#[tauri::command]
pub async fn device_key_sign_endorse(
    app: tauri::AppHandle,
    request: EndorseRequest,
) -> Result<EndorseSigned, String> {
    on_worker(app, move |worker| {
        let (signer, binding) = worker.signer_for(request.workspace_id)?;
        let target_key_id = request.target_key_id;
        let target_public_key = request.target_public_key.clone();
        endorse_precheck(
            &load_endorsed(&endorsed_path(&worker.app_data()?)),
            request.workspace_id,
            signer.key_id,
            target_key_id,
            &target_public_key,
        )?;
        let signed = worker.sign(Statement::Endorse { signer, request }, &binding.public_key)?;
        // Remember what was endorsed under this id: a later revocation signs
        // this public key and no other (#3028).
        {
            let state = worker.app.state::<DeviceKeyState>();
            let _one = state.bindings.lock().unwrap_or_else(|p| p.into_inner());
            let path = endorsed_path(&worker.app_data()?);
            let mut endorsed = load_endorsed(&path);
            endorsed.keys.insert(
                target_key_id,
                EndorsedKey {
                    workspace_id: signer.workspace_id,
                    public_key: target_public_key,
                },
            );
            save_private_json(&path, &endorsed)?;
        }
        Ok(EndorseSigned {
            target_key_id,
            root_key_id: signer.key_id,
            signature: signed.signature,
        })
    })
    .await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeSigned {
    pub root_key_id: Uuid,
    pub target_key_id: Uuid,
    pub revoked_at_ms: i64,
    pub signature: String,
    /// The same letter on the local socket (D-7) — independent of the server.
    pub host: HostDelivery,
}

/// The letter as workd reads it (E4 `human_trust::Revocation`).
pub fn revocation_json(
    signer: &Signer,
    target_key_id: Uuid,
    revoked_at_ms: i64,
    signature: &str,
    target_public_key: &str,
) -> Value {
    json!({
        "workspaceId": signer.workspace_id,
        "memberId": signer.member_id,
        "rootKeyId": signer.key_id,
        "targetKeyId": target_key_id,
        "revokedAtMs": revoked_at_ms,
        "signature": signature,
        "targetPublicKey": target_public_key,
    })
}

#[tauri::command]
pub async fn device_key_sign_revoke(
    app: tauri::AppHandle,
    request: RevokeRequest,
) -> Result<RevokeSigned, String> {
    on_worker(app, move |worker| {
        let (signer, binding) = worker.signer_for(request.workspace_id)?;
        let revoked_at_ms = now_ms();
        let target_key_id = request.target_key_id;
        // The key this shell endorsed under that id — never the webview's.
        let target_public_key = revocation_target(
            &load_endorsed(&endorsed_path(&worker.app_data()?)),
            request.workspace_id,
            target_key_id,
        )?;
        let signed = worker.sign(
            Statement::Revoke {
                signer,
                request,
                target_public_key: target_public_key.clone(),
                revoked_at_ms,
            },
            &binding.public_key,
        )?;
        {
            let state = worker.app.state::<DeviceKeyState>();
            let _one = state.bindings.lock().unwrap_or_else(|p| p.into_inner());
            let path = letters_path(&worker.app_data()?);
            let mut letters = load_letters(&path);
            letters.letters.insert(
                target_key_id,
                StoredLetter {
                    workspace_id: signer.workspace_id,
                    revoked_at_ms,
                    signature: signed.signature.clone(),
                    target_public_key: target_public_key.clone(),
                },
            );
            save_private_json(&path, &letters)?;
        }
        let letter = revocation_json(
            &signer,
            target_key_id,
            revoked_at_ms,
            &signed.signature,
            &target_public_key,
        );
        let host = host_delivery(&worker.app, signer.workspace_id, signer.member_id, |s| {
            s.revoke_device(&letter)
        });
        Ok(RevokeSigned {
            root_key_id: signer.key_id,
            target_key_id,
            revoked_at_ms,
            signature: signed.signature,
            host,
        })
    })
    .await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeliverRequest {
    pub workspace_id: Uuid,
    pub target_key_id: Uuid,
}

/// Hand a letter this shell signed to workd again (it was not running at
/// signing time). Only the stored letter, exactly as signed and confirmed;
/// nothing from the request but which one.
#[tauri::command]
pub async fn device_key_deliver_revocation(
    app: tauri::AppHandle,
    request: DeliverRequest,
) -> Result<HostDelivery, String> {
    on_worker(app, move |worker| {
        let (signer, _) = worker.signer_for(request.workspace_id)?;
        let stored = load_letters(&letters_path(&worker.app_data()?))
            .letters
            .get(&request.target_key_id)
            .cloned()
            .filter(|letter| letter.workspace_id == request.workspace_id)
            .ok_or("device_key_no_letter")?;
        let letter = revocation_json(
            &signer,
            request.target_key_id,
            stored.revoked_at_ms,
            &stored.signature,
            &stored.target_public_key,
        );
        Ok(host_delivery(
            &worker.app,
            signer.workspace_id,
            signer.member_id,
            |s| s.revoke_device(&letter),
        ))
    })
    .await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebindSigned {
    pub key_id: Uuid,
    /// The enclave's public key the letter names.
    pub public_key: String,
    pub signed_at_ms: i64,
    pub signature: String,
}

/// `device_rebind.v1` (#3103). The public key line is this enclave's own; the
/// letter is shown natively and signed with Touch ID like every statement.
/// The key id, member and destination sign-in come from the page (the server
/// rebuilds the letter from its row and the caller, and moves the key only
/// into the caller's own live sign-in: a letter naming anything else fails
/// there). When this shell has a binding for the workspace under the same
/// key, the page's key id must be the bound one.
#[tauri::command]
pub async fn device_key_sign_rebind(
    app: tauri::AppHandle,
    request: RebindRequest,
) -> Result<RebindSigned, String> {
    on_worker(app, move |worker| {
        let (_, public_key) = worker.current_public_key().map_err(|e| e.code())?;
        let binding = load_bindings(&bindings_path(&worker.app_data()?))
            .roots
            .get(&request.workspace_id)
            .cloned();
        rebind_precheck(binding.as_ref(), &request, &public_key)?;
        let signer = Signer {
            workspace_id: request.workspace_id,
            member_id: request.member_id,
            key_id: request.key_id,
        };
        let signed_at_ms = now_ms();
        let signed = worker.sign(
            Statement::Rebind {
                signer,
                public_key: public_key.clone(),
                session_id: request.session_id,
                signed_at_ms,
            },
            &public_key,
        )?;
        Ok(RebindSigned {
            key_id: request.key_id,
            public_key: signed.public_key,
            signed_at_ms,
            signature: signed.signature,
        })
    })
    .await
}

// ---- lowering the host's signature latch (#3129) ------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResetRequirementRequest {
    pub workspace_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetRequirementOutcome {
    /// Whether the host still requires signatures right after: its own config
    /// can keep it on. A server that still requires them latches it again on
    /// the next poll (≈2 s) — the page reads the status again, it never
    /// assumes 「꺼짐」.
    pub required: bool,
}

/// The dialog before the latch goes down. Fixed text: nothing from the page.
pub fn reset_requirement_summary() -> Summary {
    Summary {
        title: "작업 호스트의 서명 검증을 끌까요?".into(),
        body: "끄면 이 맥의 작업 호스트가 서명 없는 지시와 권한 허용도 받습니다. \
               서버가 서명을 요구하면 호스트가 몇 초 안에 스스로 다시 켜고, \
               작업 호스트 설정이 켜 둔 검증은 꺼지지 않습니다."
            .into(),
        confirm: "검증 끄기".into(),
        full_text: None,
    }
}

/// The only way the webview reaches `reset_signature_requirement` (#3129,
/// ADR-0146 증보 #3117 D-10). The latch is a security boundary a page script
/// must not lower quietly: the shell's native dialog (`confirm.rs` — drawn by
/// AppKit, no key confirms, a first-moment click does not count, a decline
/// cools down) comes first, and a "no" never reaches the socket.
pub fn reset_after_confirm(
    confirm: impl FnOnce(&Summary) -> bool,
    reset: impl FnOnce() -> Result<bool, String>,
) -> Result<ResetRequirementOutcome, String> {
    if !confirm(&reset_requirement_summary()) {
        return Err("device_key_declined".into());
    }
    reset().map(|required| ResetRequirementOutcome { required })
}

#[tauri::command]
pub async fn device_key_reset_signature_requirement(
    app: tauri::AppHandle,
    request: ResetRequirementRequest,
) -> Result<ResetRequirementOutcome, String> {
    on_worker(app, move |worker| {
        let app = worker.app.clone();
        let state = app.state::<crate::work_host::WorkHostState>();
        let service = crate::work_host::service(&app, &state)
            .map_err(|error| format!("work_host_failed: {error}"))?;
        let trust = service
            .host_trust()
            .map_err(|error| error.code())?
            .ok_or("work_host_not_running")?;
        if trust.workspace_id != request.workspace_id.to_string() {
            return Err("work_host_other_workspace".into());
        }
        reset_after_confirm(
            |summary| worker.confirm(summary.clone()),
            || {
                service
                    .reset_signature_requirement()
                    .map_err(|error| error.code())
            },
        )
    })
    .await
}

/// A binding for this workspace that still names this enclave key pins the
/// key id and member a rebind may name: the id does not change on a rebind
/// (#3097), so another id there is a page asking about some other row.
pub fn rebind_precheck(
    binding: Option<&RootBinding>,
    request: &RebindRequest,
    enclave_public_key: &str,
) -> Result<(), String> {
    match binding {
        Some(bound)
            if bound.public_key == enclave_public_key
                && (bound.key_id != request.key_id || bound.member_id != request.member_id) =>
        {
            Err("device_key_rebind_conflict".into())
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests;
