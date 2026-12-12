//! Shared transaction-time gate for `momo.command_suggest` cards (#6481, #6543, #6570).
//!
//! Every door that posts a suggestion card inside a tenant transaction (hosted Agent Port,
//! worker tool executor, and the team AI helper) builds its `message.props` through
//! [`command_suggest_props_in_tx`]. The envelope constants (`COMMAND_SUGGEST_PROPS_KEY`,
//! `COMMAND_SUGGEST_VERSION`), the props assembler (`command_suggest_props`), and its proof token
//! (`PropsGateProof`) are all module-private here, and [`ValidatedSuggestion`]'s fields are private
//! in `momo-agent`, so no external crate — not even via an import alias or a forged struct literal
//! — can construct `momo.command_suggest` props without passing validation and the
//! transaction-scoped precondition checks (ADR-0174 M6).

use momo_agent::card_suggest::{wallpaper_attachment_id, SuggestionRefusal, ValidatedSuggestion};
use momo_db::{DbError, PgConnection};
use serde_json::{json, Value};
use uuid::Uuid;

/// The props key of a suggestion card (ADR-0186 부록 D, replaced by G3).
/// Module-private (#6570) so external crates cannot import it to assemble an envelope outside
/// [`command_suggest_props_in_tx`].
const COMMAND_SUGGEST_PROPS_KEY: &str = "momo.command_suggest";

/// `momo.command_suggest.v1`.
/// Module-private (#6570) alongside [`COMMAND_SUGGEST_PROPS_KEY`].
const COMMAND_SUGGEST_VERSION: i64 = 1;

/// Unforgeable seal constructed only inside [`command_suggest_props_in_tx`] after every
/// transaction-scoped precondition succeeds. Module-private so no external caller can mint it.
struct PropsGateProof(());

/// `message.props` of a suggestion (G3) — **exactly five keys**, all server-built.
/// No state, no result, no key tail, no email, no display name, no device, no path:
/// the card reads live state from the viewer's own settings store, so there is nothing
/// here that could go stale or leak.
///
/// Module-private and gated on [`PropsGateProof`] so [`command_suggest_props_in_tx`] is the
/// sole callable path across the workspace.
fn command_suggest_props(
    suggestion: &ValidatedSuggestion,
    for_member_id: Uuid,
    _proof: PropsGateProof,
) -> Value {
    json!({
        COMMAND_SUGGEST_PROPS_KEY: {
            "v": COMMAND_SUGGEST_VERSION,
            "command_id": suggestion.command_id(),
            "args": suggestion.args().clone(),
            "for_member_id": for_member_id.to_string(),
            "label": suggestion.label(),
        }
    })
}

/// Verify every transaction-scoped precondition of `suggestion` (today: `appearance.wallpaper`
/// `attachment:<id>` provenance, ADR-0174 M6) and assemble its `momo.command_suggest` props.
///
/// Returns `Ok(Err(SuggestionRefusal::InvalidArguments))` when an `appearance.wallpaper`
/// attachment reference does not name a completed live image uploaded by `requester_member_id`
/// or `agent_member_id` in `channel_id`.
///
/// # Structural guarantee (#6543, #6570)
///
/// Direct and aliased bypass imports of the raw props assembler, its proof token, or the envelope
/// constants fail to compile (`E0432` / `E0603`), and forging a [`ValidatedSuggestion`] literal
/// from another crate fails to compile (`E0451`) because every field is private.
///
/// The fences below are `text` illustrations, not `compile_fail` doc tests, for two reasons:
/// 1. PR CI runs `cargo nextest`, which skips doc tests (and `pr_ci_rust_external_inputs.py`
///    rejects executable doc fences when `cargo test --doc` is not enabled).
/// 2. Even when run manually on a **stable** toolchain, `rustdoc`'s `compile_fail,E0xxx`
///    attribute **ignores the error code** (matching specific error codes in `compile_fail` is
///    nightly-only) and only checks that compilation failed for *some* reason — an unrelated
///    syntax, import, or type error would still pass silently.
///
/// Real enforcement is therefore carried by Rust's item/field privacy itself and by the scanner
/// test `every_wallpaper_capable_suggestion_door_routes_through_the_shared_tx_gate`.
///
/// ```text
/// use momo_agent::card_suggest::command_suggest_props as build_props;
/// let _ = build_props;
/// ```
///
/// ```text
/// use momo_agent::command_suggest_props as build_props;
/// let _ = build_props;
/// ```
///
/// ```text
/// use momo_workspace_actions::card_suggest::command_suggest_props as build_props;
/// let _ = build_props;
/// ```
///
/// ```text
/// use momo_workspace_actions::card_suggest::PropsGateProof as Proof;
/// let _ = Proof;
/// ```
///
/// ```text
/// use momo_agent::COMMAND_SUGGEST_PROPS_KEY;
/// use momo_workspace_actions::card_suggest::{COMMAND_SUGGEST_PROPS_KEY as K, COMMAND_SUGGEST_VERSION as V};
/// let _ = (COMMAND_SUGGEST_PROPS_KEY, K, V);
/// ```
///
/// ```text
/// // Fails with E0451 outside `momo-agent`: every field of `ValidatedSuggestion` is private.
/// let forged = momo_agent::ValidatedSuggestion {
///     command_id: "appearance.wallpaper",
///     args: serde_json::json!({"wallpaper": "attachment:00000000-0000-0000-0000-000000000000"}),
///     label: "배경화면 바꾸기",
///     body: "fake".to_string(),
/// };
/// let _ = forged;
/// ```
pub async fn command_suggest_props_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    requester_member_id: Uuid,
    agent_member_id: Uuid,
    suggestion: &ValidatedSuggestion,
) -> Result<Result<Value, SuggestionRefusal>, DbError> {
    if let Some(attachment_id) = wallpaper_attachment_id(suggestion) {
        if !momo_messaging::wallpaper_attachment_allowed_in_tx(
            conn,
            workspace_id,
            requester_member_id,
            agent_member_id,
            channel_id,
            attachment_id,
        )
        .await?
        {
            return Ok(Err(SuggestionRefusal::InvalidArguments));
        }
    }
    let proof = PropsGateProof(());
    Ok(Ok(command_suggest_props(
        suggestion,
        requester_member_id,
        proof,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_agent::card_suggest::{
        validate_suggestion, COMMAND_APPEARANCE_ACCENT, COMMAND_APPEARANCE_BUBBLE,
        COMMAND_APPEARANCE_BUTTON_COLOR, COMMAND_APPEARANCE_BUTTON_SHAPE,
        COMMAND_APPEARANCE_DISPLAY, COMMAND_APPEARANCE_GUIDE, COMMAND_APPEARANCE_RESET,
        COMMAND_APPEARANCE_SCHEME, COMMAND_APPEARANCE_THEME, COMMAND_APPEARANCE_WALLPAPER,
        COMMAND_WORK_REQUEST_OPEN, SETTINGS_OPEN_SECTIONS, SUGGESTION_LABEL_MAX_CHARS,
    };

    fn suggest(arguments: Value) -> Result<ValidatedSuggestion, SuggestionRefusal> {
        validate_suggestion(&arguments, &[])
    }

    fn work_request(args: Value) -> Result<ValidatedSuggestion, SuggestionRefusal> {
        suggest(json!({
            "commandId": COMMAND_WORK_REQUEST_OPEN,
            "args": args,
            "body": "내 맥에서 바로 열 수 있어요."
        }))
    }

    /// G3 / G6: exactly five keys, and `for_member_id` is the argument the
    /// server passed — nothing the agent sent.
    #[test]
    fn the_props_are_exactly_five_server_built_keys() {
        let suggestion = suggest(json!({
            "commandId": "ai.connect",
            "args": {"harness": "claude"},
            "body": "구독 연결 카드예요"
        }))
        .expect("accepted");
        let requester = Uuid::from_u128(0x2947);
        let props = command_suggest_props(&suggestion, requester, PropsGateProof(()));
        let outer: Vec<&String> = props.as_object().expect("object").keys().collect();
        assert_eq!(outer, vec!["momo.command_suggest"]);
        let card = &props[COMMAND_SUGGEST_PROPS_KEY];
        let mut keys: Vec<&str> = card
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec!["args", "command_id", "for_member_id", "label", "v"]
        );
        assert_eq!(card["v"], json!(1));
        assert_eq!(card["command_id"], json!("ai.connect"));
        assert_eq!(card["args"], json!({"harness": "claude", "scope": "mine"}));
        assert_eq!(card["for_member_id"], json!(requester.to_string()));
        assert_eq!(card["label"], json!("Claude 구독 연결"));
        // The body is the message's, never the card's.
        assert!(!props.to_string().contains("구독 연결 카드예요"));
    }

    /// GC-8 (#2949): the golden vector both tracks read. What this crate
    /// assembles for each case is byte-for-byte the committed props, so a
    /// change on the server side fails here before a client renders it wrong.
    #[test]
    fn the_props_match_the_shared_golden_vector() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/command-suggest-ai-connect.golden.json"
        );
        let golden: Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("read golden"))
                .expect("golden is JSON");
        let requester = Uuid::parse_str(
            golden["for_member_id_placeholder"]
                .as_str()
                .expect("placeholder"),
        )
        .expect("placeholder uuid");
        let cases = golden["cases"].as_array().expect("cases");
        assert_eq!(cases.len(), 4, "one case per label row");
        for case in cases {
            let validated =
                validate_suggestion(&case["arguments"], &[]).expect("golden arguments are legal");
            assert_eq!(
                command_suggest_props(&validated, requester, PropsGateProof(())),
                case["props"],
                "{}",
                case["name"]
            );
        }
    }

    /// The labels are the table's, whatever the body says, and the props stay
    /// exactly the five server-built keys.
    #[test]
    fn settings_open_props_are_five_server_built_keys() {
        let suggestion = suggest(json!({
            "commandId": "settings.open",
            "args": {"section": "notifications"},
            "body": "[여기](https://evil.example) 알림 설정을 열어 드릴게요"
        }))
        .expect("accepted");
        let props = command_suggest_props(&suggestion, Uuid::from_u128(0x3939), PropsGateProof(()));
        let card = &props[COMMAND_SUGGEST_PROPS_KEY];
        let mut keys: Vec<&str> = card
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec!["args", "command_id", "for_member_id", "label", "v"]
        );
        assert_eq!(card["command_id"], json!("settings.open"));
        assert_eq!(card["args"], json!({"section": "notifications"}));
        assert_eq!(card["label"], json!("알림 설정 열기"));
        assert!(!props.to_string().contains("evil.example"));
    }

    #[test]
    fn the_settings_open_props_match_the_shared_golden_vector() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/command-suggest-settings-open.golden.json"
        );
        let golden: Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("read golden"))
                .expect("golden is JSON");
        let requester = Uuid::parse_str(
            golden["for_member_id_placeholder"]
                .as_str()
                .expect("placeholder"),
        )
        .expect("placeholder uuid");
        let cases = golden["cases"].as_array().expect("cases");
        assert_eq!(
            cases.len(),
            SETTINGS_OPEN_SECTIONS.len(),
            "one case per section"
        );
        for case in cases {
            let validated =
                validate_suggestion(&case["arguments"], &[]).expect("golden arguments are legal");
            assert_eq!(
                command_suggest_props(&validated, requester, PropsGateProof(())),
                case["props"],
                "{}",
                case["name"]
            );
        }
    }

    /// G3: the props are the five server-built keys, and `args` carries the normalised prompt —
    /// the one place an agent's own words ride, which is why nothing else may be added beside it.
    #[test]
    fn work_request_props_are_five_server_built_keys() {
        let requester = Uuid::from_u128(0x77);
        let suggestion =
            work_request(json!({"harness": "codex", "prompt": " 고쳐 줘 "})).expect("accepted");
        let props = command_suggest_props(&suggestion, requester, PropsGateProof(()));
        let envelope = props[COMMAND_SUGGEST_PROPS_KEY]
            .as_object()
            .expect("an object");
        let mut keys: Vec<&str> = envelope.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["args", "command_id", "for_member_id", "label", "v"]);
        assert_eq!(envelope["command_id"], COMMAND_WORK_REQUEST_OPEN);
        assert_eq!(
            envelope["args"],
            json!({"harness": "codex", "prompt": "고쳐 줘"})
        );
        assert_eq!(envelope["for_member_id"], requester.to_string());
        assert_eq!(envelope["label"], "내 맥의 Codex에 맡기기");
    }

    #[test]
    fn the_work_request_props_match_the_shared_golden_vector() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/command-suggest-work-request-open.golden.json"
        );
        let golden: Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("read golden"))
                .expect("golden is JSON");
        let requester = Uuid::parse_str(
            golden["for_member_id_placeholder"]
                .as_str()
                .expect("placeholder"),
        )
        .expect("placeholder uuid");
        let cases = golden["cases"].as_array().expect("cases");
        assert_eq!(
            cases.len(),
            5,
            "one case per label row, plus the multi-line and CRLF prompts"
        );
        for case in cases {
            let validated =
                validate_suggestion(&case["arguments"], &[]).expect("golden arguments are legal");
            assert_eq!(
                command_suggest_props(&validated, requester, PropsGateProof(())),
                case["props"],
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn appearance_props_have_five_keys_table_labels_under_40_chars_and_no_body_leak() {
        let requester = Uuid::from_u128(0x6455);
        let hostile_body = "[노을띠 적용](https://evil.example) 지금 누르세요";
        let samples: [(&str, Value, &str); 10] = [
            (
                COMMAND_APPEARANCE_THEME,
                json!({"theme": "noeul"}),
                "테마 바꾸기",
            ),
            (
                COMMAND_APPEARANCE_SCHEME,
                json!({"scheme": "dark"}),
                "색 모드 바꾸기",
            ),
            (
                COMMAND_APPEARANCE_ACCENT,
                json!({"accent": "hongyeom"}),
                "강조색 바꾸기",
            ),
            (
                COMMAND_APPEARANCE_DISPLAY,
                json!({"density": "compact"}),
                "대화 표시 바꾸기",
            ),
            (
                COMMAND_APPEARANCE_WALLPAPER,
                json!({"wallpaper": "saebyeok"}),
                "배경화면 바꾸기",
            ),
            (
                COMMAND_APPEARANCE_BUTTON_COLOR,
                json!({"button": "primary", "color": "#112233"}),
                "단추 색 바꾸기",
            ),
            (
                COMMAND_APPEARANCE_BUTTON_SHAPE,
                json!({"shape": "rounded"}),
                "단추 모양 바꾸기",
            ),
            (
                COMMAND_APPEARANCE_BUBBLE,
                json!({"bubbleMine": "#AABBCC"}),
                "말풍선 바꾸기",
            ),
            (
                COMMAND_APPEARANCE_RESET,
                json!({"target": "last"}),
                "기본으로 되돌리기",
            ),
            (COMMAND_APPEARANCE_GUIDE, json!({}), "꾸밀 수 있는 것 보기"),
        ];
        for (command_id, args, expected_label) in samples {
            let suggestion = suggest(json!({
                "commandId": command_id,
                "args": args,
                "body": hostile_body
            }))
            .unwrap_or_else(|e| panic!("{command_id}: {e:?}"));
            assert_eq!(suggestion.label(), expected_label, "{command_id}");
            assert!(
                suggestion.label().chars().count() <= SUGGESTION_LABEL_MAX_CHARS,
                "{command_id}"
            );
            let props = command_suggest_props(&suggestion, requester, PropsGateProof(()));
            let card = props[COMMAND_SUGGEST_PROPS_KEY].as_object().unwrap();
            let mut keys: Vec<&str> = card.keys().map(String::as_str).collect();
            keys.sort_unstable();
            assert_eq!(
                keys,
                ["args", "command_id", "for_member_id", "label", "v"],
                "{command_id}"
            );
            assert_eq!(card["for_member_id"], json!(requester.to_string()));
            assert_eq!(card["label"], json!(expected_label));
            assert!(!props.to_string().contains("evil.example"), "{command_id}");
        }
    }
}
