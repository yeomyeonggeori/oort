//! Parity contract between the v1 coding-tool plugin bundle (`adapters/oort-plugin/`)
//! and the compiled human MCP catalog (`momo_mcp::human::HUMAN_TOOL_CATALOG`).
//!
//! If a tool is added, removed, or renamed on the server — or any input property,
//! required flag, type, numeric/byte bound, scope, read-only hint, or inbox filter
//! enum drifts — this test fails loudly at `cargo test -p momo-mcp`.

use std::collections::{BTreeMap, BTreeSet};

use momo_mcp::human::{HUMAN_TOOL_CATALOG, INBOX_FILTERS, TOOL_INBOX};
use serde_json::Value;

const SKILL_MD: &str = include_str!("../../../../adapters/oort-plugin/skills/oort/SKILL.md");
const MCP_JSON: &str = include_str!("../../../../adapters/oort-plugin/.mcp.json");

#[derive(Debug, Default)]
struct ParsedSkillTool {
    scope: Option<String>,
    mode: Option<String>,
    properties: BTreeMap<String, String>,
    required: BTreeSet<String>,
    filter_enums: Vec<String>,
}

fn parse_skill_tools(markdown: &str) -> Result<BTreeMap<String, ParsedSkillTool>, String> {
    let mut tools: BTreeMap<String, ParsedSkillTool> = BTreeMap::new();
    let mut current_name: Option<String> = None;

    for raw_line in markdown.lines() {
        let line = raw_line.trim_end();

        if let Some(rest) = line.strip_prefix("## ") {
            if !rest.is_empty() {
                current_name = None;
            }
            continue;
        }

        if let Some(rest) = line.strip_prefix("### `") {
            if let Some(name) = rest.strip_suffix('`') {
                if tools.contains_key(name) {
                    return Err(format!("duplicate tool section: {name}"));
                }
                tools.insert(name.to_string(), ParsedSkillTool::default());
                current_name = Some(name.to_string());
                continue;
            }
        }

        let Some(ref name) = current_name else {
            continue;
        };
        let entry = tools.get_mut(name).expect("inserted when current_name set");

        if let Some(rest) = line.strip_prefix("- Scope: `") {
            if let Some((scope, after)) = rest.split_once("` (") {
                if let Some(mode) = after.strip_suffix(')') {
                    entry.scope = Some(scope.to_string());
                    entry.mode = Some(mode.to_string());
                }
            }
            continue;
        }

        if let Some(rest) = line.strip_prefix("  - `") {
            if let Some((arg_name, after)) = rest.split_once("` (") {
                let spec = after.split("):").next().unwrap_or(after);
                if entry
                    .properties
                    .insert(arg_name.to_string(), spec.to_string())
                    .is_some()
                {
                    return Err(format!("duplicate input {arg_name} in {name}"));
                }
                if spec.starts_with("required") {
                    entry.required.insert(arg_name.to_string());
                } else if !spec.starts_with("optional") {
                    return Err(format!(
                        "input {arg_name} in {name} must be marked required or optional"
                    ));
                }
                if arg_name == "filter" {
                    if let Some((_, enum_part)) = spec.split_once("enum:") {
                        let mut parts = enum_part.split('`');
                        let _ = parts.next();
                        while let Some(token) = parts.next() {
                            entry.filter_enums.push(token.to_string());
                            let _ = parts.next();
                        }
                    }
                }
            }
        }
    }

    Ok(tools)
}

fn primary_schema_type(property: &Value) -> Option<&str> {
    match &property["type"] {
        Value::String(s) => Some(s.as_str()),
        Value::Array(items) => items
            .iter()
            .filter_map(Value::as_str)
            .find(|t| *t != "null"),
        _ => None,
    }
}

fn verify_property_spec(
    tool_name: &str,
    key: &str,
    property: &Value,
    spec: &str,
) -> Result<(), String> {
    let schema_type = primary_schema_type(property)
        .ok_or_else(|| format!("{tool_name}.{key}: missing schema type"))?;

    if property.get("enum").is_some() {
        if !spec.contains("enum:") {
            return Err(format!(
                "{tool_name}.{key}: skill spec missing 'enum:' ({spec})"
            ));
        }
        return Ok(());
    }

    if property.get("format").and_then(Value::as_str) == Some("uuid") {
        if !spec.contains("UUID") {
            return Err(format!(
                "{tool_name}.{key}: skill spec missing 'UUID' ({spec})"
            ));
        }
        return Ok(());
    }

    match schema_type {
        "integer" => {
            if !spec.contains("integer") {
                return Err(format!(
                    "{tool_name}.{key}: skill spec missing 'integer' ({spec})"
                ));
            }
            let min = property["minimum"]
                .as_i64()
                .ok_or_else(|| format!("{tool_name}.{key}: integer missing minimum"))?;
            let max = property["maximum"]
                .as_i64()
                .ok_or_else(|| format!("{tool_name}.{key}: integer missing maximum"))?;
            let expected_bound = if max == i64::MAX {
                format!("`>= {min}`")
            } else {
                format!("`{min}..{max}`")
            };
            if !spec.contains(&expected_bound) {
                return Err(format!(
                    "{tool_name}.{key}: integer bound mismatch: expected {expected_bound} in ({spec})"
                ));
            }
        }
        "string" => {
            if !spec.contains("string") {
                return Err(format!(
                    "{tool_name}.{key}: skill spec missing 'string' ({spec})"
                ));
            }
            if let Some(max_len) = property.get("maxLength").and_then(Value::as_u64) {
                let expected_bound =
                    if let Some(min_len) = property.get("minLength").and_then(Value::as_u64) {
                        format!("`{min_len}..{max_len}` UTF-8 bytes")
                    } else {
                        format!("max `{max_len}` UTF-8 bytes")
                    };
                if !spec.contains(&expected_bound) {
                    return Err(format!(
                        "{tool_name}.{key}: string byte bound mismatch: expected {expected_bound} in ({spec})"
                    ));
                }
            }
        }
        "boolean" => {
            if !spec.contains("boolean") {
                return Err(format!(
                    "{tool_name}.{key}: skill spec missing 'boolean' ({spec})"
                ));
            }
        }
        "array" => {
            let max = property["maxItems"]
                .as_u64()
                .ok_or_else(|| format!("{tool_name}.{key}: array missing maxItems"))?;
            let expected_bound = format!("array, max `{max}`");
            if !spec.contains(&expected_bound) {
                return Err(format!(
                    "{tool_name}.{key}: array bound mismatch: expected {expected_bound} in ({spec})"
                ));
            }
        }
        other => {
            return Err(format!(
                "{tool_name}.{key}: unhandled schema type {other} in parity test"
            ));
        }
    }

    Ok(())
}

fn verify_skill_against_catalog(markdown: &str) -> Result<(), String> {
    let parsed = parse_skill_tools(markdown)?;

    let server_names: BTreeSet<&str> = HUMAN_TOOL_CATALOG.iter().map(|t| t.name).collect();
    let skill_names: BTreeSet<&str> = parsed.keys().map(String::as_str).collect();

    if server_names != skill_names {
        let missing: Vec<&str> = server_names.difference(&skill_names).copied().collect();
        let extra: Vec<&str> = skill_names.difference(&server_names).copied().collect();
        return Err(format!(
            "tool name mismatch: missing={missing:?}, extra={extra:?}"
        ));
    }

    for tool in HUMAN_TOOL_CATALOG.iter() {
        let skill = parsed
            .get(tool.name)
            .ok_or_else(|| format!("missing tool {}", tool.name))?;

        if skill.scope.as_deref() != Some(tool.required_scope) {
            return Err(format!(
                "{}: scope mismatch: skill={:?}, server={}",
                tool.name, skill.scope, tool.required_scope
            ));
        }

        let annotations = tool
            .annotations()
            .ok_or_else(|| format!("{} has no annotations", tool.name))?;
        let expected_mode = if annotations.read_only {
            "read-only"
        } else {
            "write"
        };
        if skill.mode.as_deref() != Some(expected_mode) {
            return Err(format!(
                "{}: mode mismatch: skill={:?}, expected={expected_mode}",
                tool.name, skill.mode
            ));
        }

        let schema = tool.input_schema();
        let server_props_obj = schema["properties"].as_object().expect("properties object");
        let server_props: BTreeSet<String> = server_props_obj.keys().cloned().collect();
        let skill_props: BTreeSet<String> = skill.properties.keys().cloned().collect();
        if skill_props != server_props {
            return Err(format!(
                "{}: input properties mismatch: skill={:?}, server={:?}",
                tool.name, skill_props, server_props
            ));
        }

        let server_required: BTreeSet<String> = schema
            .get("required")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if skill.required != server_required {
            return Err(format!(
                "{}: required inputs mismatch: skill={:?}, server={:?}",
                tool.name, skill.required, server_required
            ));
        }

        for (key, property) in server_props_obj {
            let spec = skill
                .properties
                .get(key)
                .ok_or_else(|| format!("{}: missing spec for {key}", tool.name))?;
            verify_property_spec(tool.name, key, property, spec)?;
        }

        if tool.name == TOOL_INBOX {
            let expected_filters: Vec<String> =
                INBOX_FILTERS.iter().map(|s| (*s).to_string()).collect();
            if skill.filter_enums != expected_filters {
                return Err(format!(
                    "{}: filter enum mismatch: skill={:?}, server={:?}",
                    tool.name, skill.filter_enums, expected_filters
                ));
            }
        }
    }

    Ok(())
}

#[test]
fn skill_catalog_matches_human_mcp_tools_and_inputs() {
    if let Err(err) = verify_skill_against_catalog(SKILL_MD) {
        panic!("adapters/oort-plugin/skills/oort/SKILL.md drifted from HUMAN_TOOL_CATALOG: {err}");
    }
}

#[test]
fn mcp_json_uses_env_references_and_human_mcp_path() {
    let parsed: Value = serde_json::from_str(MCP_JSON).expect("valid .mcp.json");
    let server = &parsed["mcpServers"]["oort"];
    assert_eq!(server["type"], Value::String("http".to_string()));
    assert_eq!(
        server["url"],
        Value::String("${OORT_SERVER_URL}/v1/mcp/me".to_string())
    );
    assert_eq!(
        server["headers"]["Authorization"],
        Value::String("Bearer ${OORT_TOKEN}".to_string())
    );
}

#[test]
fn drift_detector_rejects_missing_tool_input_or_bound_changes() {
    let missing_tool = SKILL_MD.replace("### `oort_me_inbox`", "### `oort_me_removed`");
    assert!(
        verify_skill_against_catalog(&missing_tool).is_err(),
        "renamed/missing tool must fail parity check"
    );

    let missing_input =
        SKILL_MD.replace("  - `clientMsgId` (required", "  - `removedArg` (required");
    assert!(
        verify_skill_against_catalog(&missing_input).is_err(),
        "renamed/missing input must fail parity check"
    );

    let flipped_required = SKILL_MD.replace(
        "  - `channelId` (required, UUID): 보낼 채널 ID.",
        "  - `channelId` (optional, UUID): 보낼 채널 ID.",
    );
    assert!(
        verify_skill_against_catalog(&flipped_required).is_err(),
        "required/optional flip must fail parity check"
    );

    let drifted_bound = SKILL_MD.replace("`1..8000` UTF-8 bytes", "`1..4000` UTF-8 bytes");
    assert!(
        verify_skill_against_catalog(&drifted_bound).is_err(),
        "drifted body byte ceiling must fail parity check"
    );

    let drifted_limit = SKILL_MD.replace("`1..500`", "`1..100`");
    assert!(
        verify_skill_against_catalog(&drifted_limit).is_err(),
        "drifted integer range must fail parity check"
    );

    let drifted_items = SKILL_MD.replace("array, max `20`", "array, max `10`");
    assert!(
        verify_skill_against_catalog(&drifted_items).is_err(),
        "drifted array ceiling must fail parity check"
    );
}
