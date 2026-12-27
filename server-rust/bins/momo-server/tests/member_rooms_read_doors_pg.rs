//! #8175 — which rooms a member is in, as each reader is told (ADR-0219 D2 · ADR-0224 D1).
//!
//! The rule: a read about **another member** names a room only when the reader may see that room —
//! a public channel open to people (ADR-0224), or a room the reader is in now. A guest: only the
//! rooms the guest is in. An owner or an admin follows the same rule: no role widens it. A number
//! of rooms counts exactly the rooms that are named.
//!
//! | test | proves |
//! |---|---|
//! | `the_roster_names_and_counts_only_rooms_the_reader_may_see` | owner · admin · member · guest × every row of the roster: `channelIds` is the member's rooms the reader may see, in joining order, and `channelCount` is their number; the reader's own row is whole; `/members`, `kind`, `section` and `include=suspended` answer the same; a person who left the workspace is refused |
//! | `no_get_door_names_a_room_the_reader_may_not_see` | every GET route of the router that takes no id but the workspace, a member, an agent, a hosted connection or a channel the reader is in: the whole answer carries neither the id nor the name of a room outside the reader's sight. A route added later is swept without touching this file; the doors that answer otherwise are the rows of `MANAGED`, each with its reason, and a row nothing needs is red |
//! | `every_field_that_carries_channels_in_an_answer_has_a_row` | (no database) every field of a serialized type of this server that carries a list or a number of channels, read from the source, is a row of `FIELDS` with whose channels they are; a new field with no row, or a row whose field is gone, is red |
//!
//! `#[ignore]` on the first two: they need a real PostgreSQL (superuser `DATABASE_URL`). People and rooms are made up.

mod common;

use std::collections::{BTreeMap, BTreeSet};

use momo_db::{sqlx, PgPool};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

const SECRET: &str = "member-rooms-read-doors-signing-secret";

struct Person {
    id: Uuid,
    jwt: String,
}

struct Room {
    id: Uuid,
    name: String,
    /// Open to people: a live public channel shown in browse (ADR-0224).
    open: bool,
}

struct World {
    workspace: Uuid,
    owner: Person,
    admin: Person,
    member: Person,
    guest: Person,
    /// Left the workspace: suspended, with a session that was live before.
    gone: Person,
    insider: Uuid,
    other_insider: Uuid,
    hosted: Uuid,
    native: Uuid,
    connection: Uuid,
    /// Everyone's channel; every reader is in it.
    town: Uuid,
    rooms: Vec<Room>,
    /// (room, member), live memberships in joining order.
    seats: Vec<(Uuid, Uuid)>,
}

impl World {
    fn is_in(&self, member: Uuid, room: Uuid) -> bool {
        self.seats.contains(&(room, member))
    }

    fn may_see(&self, reader: Uuid, room: &Room) -> bool {
        self.is_in(reader, room.id) || (room.open && reader != self.guest.id)
    }

    /// The rooms of `member` that `reader` may see, in joining order.
    fn rooms_told(&self, reader: Uuid, member: Uuid) -> Vec<String> {
        self.seats
            .iter()
            .filter(|(_, seated)| *seated == member)
            .filter(|(room, _)| {
                let room = self.rooms.iter().find(|r| r.id == *room).expect("a room");
                self.may_see(reader, room)
            })
            .map(|(room, _)| room.to_string())
            .collect()
    }
}

async fn seed_member(su: &PgPool, ws: Uuid, name: &str, kind: &str, role: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,$3::member_kind,$4,$5)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(format!("{name}-{}", &id.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1,$2,$3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    id
}

async fn seed_person(su: &PgPool, ws: Uuid, name: &str, role: &str) -> Person {
    let id = seed_member(su, ws, name, "human", role).await;
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1,$2,$3,true)",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("{id}@rooms.example.test"))
    .execute(su)
    .await
    .expect("seed human");
    let jwt = momo_auth::sign_access(id, ws, &[], SECRET)
        .expect("sign an App JWT")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'member-rooms')",
    )
    .bind(ws)
    .bind(id)
    .bind(&jwt)
    .execute(su)
    .await
    .expect("record the session");
    Person { id, jwt }
}

async fn seed_agent(su: &PgPool, ws: Uuid, name: &str, owner: Uuid, outside: bool) -> Uuid {
    let id = seed_member(su, ws, name, "agent", "member").await;
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config, \
                           classification, classification_status, classification_source, classified_at) \
         VALUES($1,$2,CASE WHEN $4 THEN 'hosted-agent' ELSE 'some-agent' END, \
                CASE WHEN $4 THEN 'https://hosted-agent.invalid/disabled' \
                     ELSE 'https://agent.example.test/v1' END, $3, \
                CASE WHEN $4 THEN '{\"execution_mode\":\"hosted_dial_in\"}' ELSE '{}' END::jsonb, \
                'team', 'classified', 'legacy_team_hosted', now())",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .bind(outside)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,false)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent profile");
    id
}

struct NewRoom<'a> {
    hint: &'a str,
    kind: &'a str,
    listed: bool,
    archived: bool,
    seats: Vec<Uuid>,
    left: Vec<Uuid>,
}

async fn seed_room(
    su: &PgPool,
    ws: Uuid,
    rooms: &mut Vec<Room>,
    seats: &mut Vec<(Uuid, Uuid)>,
    new: NewRoom<'_>,
) -> Uuid {
    let id = Uuid::new_v4();
    let name = format!("{}-{}", new.hint, &id.simple().to_string()[..12]);
    sqlx::query(
        "INSERT INTO channel(id, workspace_id, kind, name, browse_listed, archived_at, dm_key) \
         VALUES($1,$2,$3::channel_kind,$4,$5,CASE WHEN $6 THEN now() END, \
                CASE WHEN $3 = 'dm' THEN $1::text END)",
    )
    .bind(id)
    .bind(ws)
    .bind(new.kind)
    .bind(&name)
    .bind(new.listed)
    .bind(new.archived)
    .execute(su)
    .await
    .expect("seed room");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed room seq");
    for (member, left) in new
        .seats
        .iter()
        .map(|m| (m, false))
        .chain(new.left.iter().map(|m| (m, true)))
    {
        sqlx::query(
            "INSERT INTO membership(workspace_id, channel_id, member_id, joined_at, left_at) \
             VALUES($1,$2,$3, now() - interval '1 day' + make_interval(secs => $4), \
                    CASE WHEN $5 THEN now() END)",
        )
        .bind(ws)
        .bind(id)
        .bind(member)
        .bind(rooms.len() as f64)
        .bind(left)
        .execute(su)
        .await
        .expect("seat a member");
        if !left {
            seats.push((id, *member));
        }
    }
    rooms.push(Room {
        id,
        name,
        open: new.kind == "public" && new.listed && !new.archived,
    });
    id
}

async fn seed_connection(su: &PgPool, ws: Uuid, by: Uuid, agent: Uuid, rooms: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection(id, workspace_id, agent_member_id, status, \
           pairing_consumed_at, detected_at, detected_by, confirmed_by, confirmed_at, \
           approved_channel_ids, approved_scopes, created_by) \
         VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5,ARRAY['agent:port:connect'],$4)",
    )
    .bind(id)
    .bind(ws)
    .bind(agent)
    .bind(by)
    .bind(rooms)
    .execute(su)
    .await
    .expect("seed hosted connection");
    id
}

async fn seed(su: &PgPool) -> World {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
        .bind(ws)
        .bind(format!("rooms-{}", ws.simple()))
        .execute(su)
        .await
        .expect("seed workspace");
    let owner = seed_person(su, ws, "owner", "owner").await;
    let admin = seed_person(su, ws, "admin", "admin").await;
    let member = seed_person(su, ws, "member", "member").await;
    let guest = seed_person(su, ws, "guest", "guest").await;
    let gone = seed_person(su, ws, "gone", "member").await;
    let insider = seed_person(su, ws, "insider", "member").await.id;
    let other_insider = seed_person(su, ws, "nextdoor", "member").await.id;
    let hosted = seed_agent(su, ws, "outside", owner.id, true).await;
    let native = seed_agent(su, ws, "inside", owner.id, false).await;

    let (mut rooms, mut seats) = (Vec::new(), Vec::new());
    let everyone = [
        owner.id,
        admin.id,
        member.id,
        guest.id,
        insider,
        other_insider,
        hosted,
        native,
    ];
    fn room<'a>(hint: &'a str, kind: &'a str, seats: &[Uuid]) -> NewRoom<'a> {
        NewRoom {
            hint,
            kind,
            listed: kind == "public",
            archived: false,
            seats: seats.to_vec(),
            left: Vec::new(),
        }
    }
    let town = seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        room("town", "public", &everyone),
    )
    .await;
    // Open to people, and none of the readers is in it.
    seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        room("lobby", "public", &[insider, hosted, native]),
    )
    .await;
    // Private, with two of the readers.
    seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        room("shared", "private", &[owner.id, member.id, insider, hosted]),
    )
    .await;
    // Private, with the guest and the admin.
    seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        room("invited", "private", &[admin.id, guest.id, insider, native]),
    )
    .await;
    // Rooms none of the readers is in now.
    let closed = seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        NewRoom {
            left: vec![member.id, owner.id],
            ..room(
                "closed",
                "private",
                &[insider, other_insider, hosted, native],
            )
        },
    )
    .await;
    seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        room("pair", "dm", &[insider, other_insider]),
    )
    .await;
    seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        room("withagent", "dm", &[insider, hosted]),
    )
    .await;
    seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        room("group", "dm", &[insider, other_insider, native]),
    )
    .await;
    seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        NewRoom {
            listed: false,
            ..room("unlisted", "public", &[insider, native])
        },
    )
    .await;
    seed_room(
        su,
        ws,
        &mut rooms,
        &mut seats,
        NewRoom {
            archived: true,
            ..room("shelved", "public", &[insider, hosted])
        },
    )
    .await;
    let connection = seed_connection(su, ws, owner.id, hosted, &[town, closed]).await;
    sqlx::query("UPDATE member SET status='suspended' WHERE id=$1")
        .bind(gone.id)
        .execute(su)
        .await
        .expect("a person who left");
    World {
        workspace: ws,
        owner,
        admin,
        member,
        guest,
        gone,
        insider,
        other_insider,
        hosted,
        native,
        connection,
        town,
        rooms,
        seats,
    }
}

async fn get(http: &reqwest::Client, base: &str, jwt: &str, path: &str) -> Option<(u16, String)> {
    let response = http
        .get(format!("{base}{path}"))
        .bearer_auth(jwt)
        .send()
        .await
        .ok()?;
    let status = response.status().as_u16();
    // A stream has no end to read; what it sent before the client's timeout is not kept.
    Some((status, response.text().await.unwrap_or_default()))
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("client")
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8175)"]
async fn the_roster_names_and_counts_only_rooms_the_reader_may_see() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let w = seed(&su).await;
    let base = common::start_server_with_secret(momo_app_pool().await, SECRET).await;
    let http = client();
    let ws = w.workspace;
    let mut wrong = Vec::new();

    for (who, reader) in [
        ("owner", &w.owner),
        ("admin", &w.admin),
        ("member", &w.member),
        ("guest", &w.guest),
    ] {
        for path in [
            format!("/v1/workspaces/{ws}/roster"),
            format!("/v1/workspaces/{ws}/members"),
            format!("/v1/workspaces/{ws}/roster?kind=agent"),
            format!("/v1/workspaces/{ws}/roster?kind=human"),
            format!("/v1/workspaces/{ws}/roster?include=suspended"),
        ] {
            let (status, text) = get(&http, &base, &reader.jwt, &path).await.expect("roster");
            assert_eq!(status, 200, "{who} {path}: {text}");
            let body: Value = serde_json::from_str(&text).expect("roster JSON");
            let rows = body["members"].as_array().expect("rows");
            let expected_rows = match path.split_once("kind=").map(|(_, kind)| kind) {
                Some("agent") => 2,
                Some(_) => 6,
                None => 8,
            };
            let live = rows.iter().filter(|r| r["status"] == "active").count();
            assert_eq!(
                live, expected_rows,
                "{who} {path}: every live member is a row"
            );
            for row in rows {
                let id = Uuid::parse_str(row["id"].as_str().expect("id")).expect("uuid");
                let told: Vec<String> = row["channelIds"]
                    .as_array()
                    .expect("channelIds")
                    .iter()
                    .map(|v| v.as_str().expect("a channel id").to_string())
                    .collect();
                let right = w.rooms_told(reader.id, id);
                if told != right || row["channelCount"] != json!(right.len()) {
                    wrong.push(format!(
                        "{who} {} {}: {} ids and count {}, not {}",
                        path.rsplit('/').next().unwrap(),
                        row["displayName"],
                        told.len(),
                        row["channelCount"],
                        right.len()
                    ));
                }
            }
        }
    }
    assert!(
        wrong.is_empty(),
        "{} rows:\n{}",
        wrong.len(),
        wrong.join("\n")
    );

    // The reader's own row is whole, a private room and all.
    assert_eq!(w.rooms_told(w.member.id, w.member.id).len(), 2);
    assert_eq!(w.rooms_told(w.guest.id, w.guest.id).len(), 2);
    let (status, text) = get(
        &http,
        &base,
        &w.gone.jwt,
        &format!("/v1/workspaces/{ws}/roster"),
    )
    .await
    .expect("roster");
    assert!(matches!(status, 401 | 403), "{status} {text}");
}

// ---------------------------------------------------------------------------
// every GET door
// ---------------------------------------------------------------------------

/// The doors that do name such a room, to whom, and why that is the rule there.
#[rustfmt::skip]
const MANAGED: &[(&str, &str, &str)] = &[
    ("/v1/workspaces/{ws}/hosted-agent-connections", "owner", "the manager of a team connection reads what it was approved for, to take it back (ADR-0162)"),
    ("/v1/workspaces/{ws}/hosted-agent-connections", "admin", "the same"),
    ("/v1/workspaces/{ws}/hosted-agent-connections/{connection}", "owner", "the same"),
    ("/v1/workspaces/{ws}/hosted-agent-connections/{connection}", "admin", "the same"),
    ("/v1/workspaces/{ws}/hosted-agent-connections/{connection}/dm-approvals", "owner", "whoever owns the agent decides who may write to it one to one (ADR-0162 증보 2 B3)"),
    ("/v1/workspaces/{ws}/hosted-agent-connections/{connection}/dm-approvals", "admin", "an admin reads that list and cannot change it (ADR-0162 증보 2 B3)"),
];

/// The GET routes of the router, from its source.
fn get_routes() -> BTreeSet<String> {
    let source = include_str!("../src/lib.rs");
    let mut routes = BTreeSet::new();
    for piece in source.split(".route(").skip(1) {
        let Some(path) = piece
            .split_once('"')
            .and_then(|(before, rest)| before.trim().is_empty().then_some(rest))
            .and_then(|rest| rest.split_once('"'))
        else {
            continue;
        };
        let methods: String = path
            .1
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        if methods.contains("get(") {
            routes.insert(path.0.to_string());
        }
    }
    routes
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8175)"]
async fn no_get_door_names_a_room_the_reader_may_not_see() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let w = seed(&su).await;
    let base = common::start_server_with_secret(momo_app_pool().await, SECRET).await;
    let http = client();

    let routes = get_routes();
    assert!(routes.len() > 150, "the router was read: {}", routes.len());
    let fills: BTreeMap<&str, Vec<Uuid>> = BTreeMap::from([
        ("{ws}", vec![w.workspace]),
        ("{workspace}", vec![w.workspace]),
        ("{ch}", vec![w.town]),
        ("{channel}", vec![w.town]),
        ("{member}", vec![w.insider, w.other_insider]),
        ("{agent}", vec![w.hosted, w.native]),
        ("{connection}", vec![w.connection]),
    ]);
    let mut doors: Vec<(String, String)> = Vec::new();
    for route in &routes {
        let mut paths = vec![route.clone()];
        for (hole, ids) in &fills {
            paths = paths
                .iter()
                .flat_map(|path| ids.iter().map(|id| path.replace(hole, &id.to_string())))
                .collect();
            paths.dedup();
        }
        if paths[0].contains('{') || !route.contains("{w") {
            continue;
        }
        doors.extend(paths.into_iter().map(|path| (route.clone(), path)));
    }
    assert!(doors.len() > 80, "doors swept: {}", doors.len());

    let mut answered = 0;
    let mut told: BTreeSet<(String, &str)> = BTreeSet::new();
    let mut found = Vec::new();
    for (who, reader) in [
        ("owner", &w.owner),
        ("admin", &w.admin),
        ("member", &w.member),
        ("guest", &w.guest),
        ("gone", &w.gone),
    ] {
        let hidden: Vec<&Room> = w
            .rooms
            .iter()
            .filter(|room| who == "gone" || !w.may_see(reader.id, room))
            .collect();
        assert!(hidden.len() >= 6, "{who}: {}", hidden.len());
        for (route, path) in &doors {
            let Some((status, text)) = get(&http, &base, &reader.jwt, path).await else {
                continue;
            };
            answered += usize::from(status == 200);
            let text = text.to_lowercase();
            for room in &hidden {
                // The town's own id is in the path a removed person asked with.
                if who == "gone" && room.id == w.town {
                    continue;
                }
                if text.contains(&room.id.to_string()) || text.contains(&room.name) {
                    told.insert((route.clone(), who));
                    if !MANAGED.iter().any(|(r, by, _)| r == route && *by == who) {
                        found.push(format!("{who} {status} {route}: {}", room.name));
                    }
                }
            }
        }
    }
    assert!(answered > 150, "doors that answered 200: {answered}");
    found.sort();
    found.dedup();
    assert!(found.is_empty(), "{}", found.join("\n"));
    for (route, who, _) in MANAGED {
        assert!(
            told.contains(&(route.to_string(), *who)),
            "nothing needs this row any more: {who} {route}"
        );
    }
}

// ---------------------------------------------------------------------------
// every field
// ---------------------------------------------------------------------------

/// `(file under src, type, field, whose channels and who is told)`.
#[rustfmt::skip]
const FIELDS: &[(&str, &str, &str, &str)] = &[
    ("dto.rs", "RosterMemberDto", "channel_ids", "another member's, as far as the reader may see (the first test)"),
    ("dto.rs", "RosterMemberDto", "channel_count", "the number of those"),
    ("dto.rs", "WorkspaceChannelsResponse", "channels", "the reader's own"),
    ("dto.rs", "BrowseChannelsResponse", "channels", "open to people (ADR-0224 D3)"),
    ("dto.rs", "EventSubscriptionDto", "channel_ids", "a subscription's; one that names a room the reader is not in is not listed (ADR-0233)"),
    ("dto.rs", "HostedAgentConnectionDto", "approved_channel_ids", "a connection's, told to whoever manages it (MANAGED)"),
    ("routes/hosted_team_quick_add.rs", "QuickAddCandidateDto", "approved_channel_count_before", "a number of a team connection's, told to an admin about to add one more, beside its ceiling"),
    ("routes/hosted_team_quick_add.rs", "QuickAddCandidateDto", "approved_channel_count_after", "the same"),
    ("routes/hosted_team_quick_add.rs", "QuickAddCandidateDto", "max_approved_channels", "the ceiling, the same for everyone"),
    ("routes/hosted_team_quick_add.rs", "ListAddableHostedTeamAgentsResponse", "max_approved_channels", "the ceiling"),
    ("routes/hosted_team_quick_add.rs", "ApproveHostedTeamAgentQuickAddResponse", "approved_channel_count", "the number after adding, told to the admin who added"),
    ("routes/memory.rs", "MemorySettingsResponse", "channels", "with a memory setting, of those the reader reads (row security)"),
    ("routes/memory.rs", "WorkspaceTopicListResponse", "channels", "with a topic, of those the reader reads (row security)"),
];

/// `(type, field)` of the serialized types in `source` whose field carries a list or a number of
/// channels. Test modules and comments are not read.
fn channel_fields(source: &str) -> Vec<(String, String)> {
    let source = source.split("#[cfg(test)]\nmod tests").next().unwrap_or("");
    let (mut found, mut derives, mut inside) = (Vec::new(), "", None);
    for line in source.lines() {
        let text = line.trim();
        if text.starts_with("#[derive(") {
            derives = text;
        }
        let bare = ["pub(crate) ", "pub(super) ", "pub "]
            .iter()
            .find_map(|vis| text.strip_prefix(vis))
            .unwrap_or(text);
        if let Some(rest) = bare.strip_prefix("struct ") {
            let name: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric())
                .collect();
            inside = derives.contains("Serialize").then_some(name);
            derives = "";
        } else if line.starts_with('}') || bare.starts_with("fn ") {
            inside = None;
        } else if let (Some(name), Some((field, kind))) = (&inside, bare.split_once(':')) {
            let kind = kind.trim().trim_start_matches("Option<");
            let many = ["Vec<", "usize", "i32", "i64", "u32"]
                .iter()
                .any(|kinds| kind.starts_with(kinds));
            if many && field.contains("channel") && !text.starts_with("//") {
                found.push((name.clone(), field.to_string()));
            }
        }
    }
    found
}

#[test]
fn every_field_that_carries_channels_in_an_answer_has_a_row() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let (mut folders, mut found) = (vec![root.clone()], BTreeSet::new());
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).expect("a source folder") {
            let path = entry.expect("an entry").path();
            if path.is_dir() {
                folders.push(path);
            } else if path.extension().is_some_and(|kind| kind == "rs") {
                let file = path.strip_prefix(&root).expect("under src");
                let source = std::fs::read_to_string(&path).expect("a source file");
                for (name, field) in channel_fields(&source) {
                    found.insert((file.display().to_string(), name, field));
                }
            }
        }
    }
    let listed: BTreeSet<(String, String, String)> = FIELDS
        .iter()
        .map(|(file, name, field, _)| (file.to_string(), name.to_string(), field.to_string()))
        .collect();
    assert_eq!(found, listed);

    // The reader sees a new field, and does not see what only looks like one.
    let made_up = "#[derive(Debug, Serialize)]\npub struct Card {\n    pub seats: Vec<Uuid>,\n    \
                   pub their_channels: Option<Vec<Uuid>>,\n    // pub channels: Vec<Uuid>,\n    \
                   pub channel_id: Uuid,\n}\n#[derive(Deserialize)]\nstruct Ask {\n    channels: Vec<Uuid>,\n}\n";
    let card = ("Card".to_string(), "their_channels".to_string());
    assert_eq!(channel_fields(made_up), [card]);
}
