// Writing by voice on a desktop platform without a model (#8098): only the macOS app has one. The names exist so the
// handler table is one list; each answers `unsupported_platform`.

#[derive(Default)]
pub struct Dictation;

impl Dictation {
    pub fn hush(&self) {}

    pub fn leave(&self) {}
}

const UNSUPPORTED: &str = "unsupported_platform";

#[tauri::command]
pub async fn dictation_start() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn dictation_finish() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn dictation_cancel() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

#[tauri::command]
pub async fn dictation_status() -> Result<(), String> {
    Err(UNSUPPORTED.into())
}
