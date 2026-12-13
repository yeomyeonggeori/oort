//! The photo-emoji operation of the internal model vault door — ADR-0228 D4 금1 ②-2b (#7223).
//!
//! The API checks who may ask and which company the member agreed to; the worker's door opens the
//! team key, checks the agreed company again right before it connects, and makes the one call. The
//! same mutual HMAC as the seal operation ([`crate::sign_seal_request`]) binds this path. Neither
//! side ever puts a key on this wire: the request carries the photo, the answer carries the
//! picture, the company and the model name.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Private path on the worker's internal door.
pub const MODEL_VAULT_PHOTO_PATH: &str = "/internal/v1/model-vault/photo";
/// A re-encoded photo of at most 4 MiB (`momo_image_model::PHOTO_MAX_BYTES`) in base64, plus the
/// fields around it.
pub const MODEL_VAULT_PHOTO_MAX_BODY_BYTES: usize = 6 * 1024 * 1024;
/// A picture of at most 5 MiB (`momo_image_model::PICTURE_MAX_BYTES`) in base64, plus the fields.
pub const MODEL_VAULT_PHOTO_MAX_RESPONSE_BYTES: usize = 7 * 1024 * 1024;

/// What the API asks the door.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelVaultPhotoRequest {
    pub installation_id: String,
    pub workspace_id: Uuid,
    pub op: PhotoDoorOp,
}

/// `Which` names the company a photo would go to (no call). `Draw` is the one call, and only to
/// `acknowledged_provider`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PhotoDoorOp {
    Which,
    Draw {
        acknowledged_provider: String,
        branch: String,
        safety_id: String,
        photo_mime: String,
        photo_base64: String,
    },
}

impl std::fmt::Debug for ModelVaultPhotoRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let op = match &self.op {
            PhotoDoorOp::Which => "which",
            PhotoDoorOp::Draw { .. } => "draw",
        };
        f.debug_struct("ModelVaultPhotoRequest")
            .field("workspace_id", &self.workspace_id)
            .field("op", &op)
            .finish_non_exhaustive()
    }
}

/// What the door answers. `provider` is `None` when no image model is connected.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelVaultPhotoResponse {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub picture_base64: Option<String>,
    pub asked_transparent: bool,
}

impl std::fmt::Debug for ModelVaultPhotoResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModelVaultPhotoResponse")
            .field("provider", &self.provider)
            .field("model", &self.model)
            .field("picture", &self.picture_base64.as_ref().map(String::len))
            .finish_non_exhaustive()
    }
}
