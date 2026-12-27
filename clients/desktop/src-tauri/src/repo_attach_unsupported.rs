// The repository-attaching commands on a desktop platform without the bundled `oort` (#8080, ADR-0190 D3-o): only the macOS app
// carries it. The names exist so the handler table is one list; each answers `unsupported_platform`.

#[derive(Default)]
pub struct RepoAttach;

impl RepoAttach {
    pub fn forget(&self) {}
}

const UNSUPPORTED: &str = "unsupported_platform";

#[tauri::command]
pub async fn repo_attach_list() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn repo_attach_prepare() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn repo_attach_hold() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn repo_attach_run() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn repo_attach_detach() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn repo_attach_stop() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn repo_attach_forget() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn repo_attach_codex_placed() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn repo_attach_leftovers() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn repo_attach_ended() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}
