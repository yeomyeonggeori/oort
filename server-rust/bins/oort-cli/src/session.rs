//! Which credential a command uses, and how a login session's access half is kept alive.
//!
//! The credential is, in order: `OORT_TOKEN` (never stored, never refreshed — `whoami` says
//! `source: env`), else the profile `current.json` points at. `oort mcp` and `oort work` look at the
//! folder first (`crate::choice`), and a folder's attached connection comes before both. A login
//! session's access half is refreshed **under the lock of the place that keeps it** ([`Keeper`]): the
//! lock is taken, the place is read again, and if another process already rotated the pair that result
//! is used instead of presenting the old refresh half a second time (the server reads a repeated refresh
//! as theft and ends the whole session).

use reqwest::blocking::RequestBuilder;

use crate::api::{
    is_the_doors_401, network_error, parse_json, read_reply, Api, Reply, Route, SelfInfo,
    TokenResponse,
};
use crate::attachments::{no_credential, Attachments, Row};
use crate::error::{CliError, Kind};
use crate::output::{note, now_ms};
use crate::secret::{parse_envelope, EnvelopeKind, Secret};
use crate::store::{Credential, FileLock, Form, ProfileKey, StorageKind, Store};

/// The built-in public OAuth client of this CLI.
pub const CLIENT_ID: &str = "oort-cli";
/// The code of [`Active::refuse_a_projects`]'s refusal, told from a question that got no answer.
pub const LIMITED_TO_A_PROJECT: &str = "attachment_required";
/// The code of a refresh the server refused.
pub const LOGIN_EXPIRED: &str = "login_expired";

/// The settings of one invocation.
pub struct Ctx {
    pub env: crate::Env,
    pub json: bool,
    pub server: Option<String>,
    pub workspace: Option<String>,
}

impl Ctx {
    pub fn store(&self) -> Result<Store, CliError> {
        Store::locate(
            self.env.xdg_config_home.as_deref(),
            self.env.home.as_deref(),
        )
    }

    /// The list of attached folders, at the account's home and nowhere else.
    pub fn attachments(&self) -> Result<Attachments, CliError> {
        Attachments::of(self.env.account_home.as_deref())
    }

    /// `--server`, else `OORT_SERVER`.
    pub fn requested_server(&self) -> Option<&str> {
        self.server.as_deref().or(self.env.server.as_deref())
    }

    /// `--workspace`, else `OORT_WORKSPACE`.
    pub fn requested_workspace(&self) -> Option<&str> {
        self.workspace.as_deref().or(self.env.workspace.as_deref())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Env,
    Stored(StorageKind),
    /// The connection attached to the folder.
    Attached(StorageKind),
}

impl Source {
    pub fn label(self) -> &'static str {
        match self {
            Source::Env => "env",
            Source::Stored(_) => "stored",
            Source::Attached(_) => "attached",
        }
    }

    pub fn storage(self) -> Option<StorageKind> {
        match self {
            Source::Env => None,
            Source::Stored(kind) | Source::Attached(kind) => Some(kind),
        }
    }
}

/// The place a stored credential lives in: its lock, and how its pair is read and written back there. A
/// credential has exactly one, so two processes never refresh it under two locks.
enum Keeper {
    /// The one login's (`crate::store`).
    Login {
        storage: StorageKind,
        key: ProfileKey,
    },
    /// An attached connection's (`crate::attachments`): the row's eight marks are matched on every load
    /// and written back with every save.
    Row(Box<Row>),
}

impl Keeper {
    fn lock(&self, ctx: &Ctx) -> Result<FileLock, CliError> {
        match self {
            Keeper::Login { .. } => ctx.store()?.lock(),
            Keeper::Row(_) => ctx.attachments()?.lock(),
        }
    }

    fn load(&self, ctx: &Ctx) -> Result<Credential, CliError> {
        match self {
            Keeper::Login { storage, key } => ctx
                .store()?
                .backend(*storage)?
                .load(key)?
                .ok_or_else(CliError::login_required),
            Keeper::Row(row) => ctx.attachments()?.load(row),
        }
    }

    fn save(&self, ctx: &Ctx, credential: &Credential) -> Result<(), CliError> {
        match self {
            Keeper::Login { storage, key } => ctx.store()?.backend(*storage)?.save(key, credential),
            Keeper::Row(row) => ctx.attachments()?.save(row, credential),
        }
    }

    /// What is kept here cannot be refreshed.
    fn unusable(&self) -> CliError {
        match self {
            Keeper::Login { .. } => CliError::login_required(),
            Keeper::Row(_) => no_credential("새로 고칠 값이 없어요"),
        }
    }

    /// The way out that is this credential's own.
    fn again(&self) -> &'static str {
        match self {
            Keeper::Login { .. } => "`oort login`으로 다시 로그인해 주세요.",
            Keeper::Row(_) => "`oort login --here`로 다시 붙여 주세요.",
        }
    }
}

/// A resolved credential plus the client that talks to its server.
pub struct Active {
    api: Api,
    pub server: String,
    pub workspace_id: String,
    pub source: Source,
    /// What is stored and where; `None` for a token from the environment.
    stored: Option<(Credential, Keeper)>,
    token: Secret,
}

/// A login session's token response, checked and turned into what is saved: both halves must be
/// envelopes of the right kind for the same workspace, and the expiry must be sane.
pub fn credential_from_response(
    server: &str,
    token_endpoint: &str,
    response: TokenResponse,
    expected_workspace: Option<&str>,
) -> Result<Credential, CliError> {
    let bad = || {
        CliError::new(
            Kind::Server,
            "bad_response",
            "서버가 준 토큰 모양이 올바르지 않아요. 서버 버전을 확인해 주세요.",
        )
    };
    let access = parse_envelope(response.access_token.expose())
        .filter(|envelope| envelope.kind == EnvelopeKind::Access)
        .ok_or_else(bad)?;
    let refresh_secret = response.refresh_token.ok_or_else(bad)?;
    let refresh = parse_envelope(refresh_secret.expose())
        .filter(|envelope| envelope.kind == EnvelopeKind::Refresh)
        .ok_or_else(bad)?;
    let workspace_id = access.workspace_id.to_string();
    if refresh.workspace_id != access.workspace_id
        || response
            .workspace_id
            .as_deref()
            .is_some_and(|reported| reported != workspace_id)
        || expected_workspace.is_some_and(|expected| expected != workspace_id)
        || !(1..=86_400).contains(&response.expires_in)
    {
        return Err(bad());
    }
    Ok(Credential {
        v: Credential::VERSION,
        server: server.to_string(),
        workspace_id,
        form: Form::Session,
        access: response.access_token,
        refresh: Some(refresh_secret),
        access_expires_at_ms: Some(now_ms() + response.expires_in * 1000),
        token_endpoint: Some(token_endpoint.to_string()),
        saved_at_ms: now_ms(),
    })
}

impl Active {
    pub fn resolve(ctx: &Ctx) -> Result<Active, CliError> {
        if let Some(token) = &ctx.env.token {
            let envelope = parse_envelope(token.expose())
                .filter(|envelope| envelope.kind == EnvelopeKind::Access)
                .ok_or_else(|| {
                    CliError::usage(
                        "invalid_token_env",
                        "OORT_TOKEN이 oort 카드 토큰(momo_dev_v1…) 모양이 아니에요.",
                    )
                })?;
            let server = ctx.requested_server().ok_or_else(|| {
                CliError::usage(
                    "server_required",
                    "OORT_TOKEN을 쓰려면 서버 주소가 필요해요(--server 또는 OORT_SERVER).",
                )
            })?;
            let origin = crate::api::parse_server(server)?;
            let workspace_id = envelope.workspace_id.to_string();
            if ctx
                .requested_workspace()
                .is_some_and(|requested| requested != workspace_id)
            {
                return Err(CliError::usage(
                    "workspace_mismatch",
                    "OORT_TOKEN의 워크스페이스와 --workspace가 달라요.",
                ));
            }
            return Ok(Active {
                api: Api::new(&origin)?,
                server: origin,
                workspace_id,
                source: Source::Env,
                stored: None,
                token: token.clone(),
            });
        }

        let store = ctx.store()?;
        let current = store.current()?.ok_or_else(CliError::login_required)?;
        if let Some(server) = ctx.requested_server() {
            if crate::api::parse_server(server)? != current.server {
                return Err(CliError::new(
                    Kind::LoginRequired,
                    "login_required",
                    "그 서버로 로그인한 기록이 없어요. `oort login --server …`을 해 주세요.",
                ));
            }
        }
        if ctx
            .requested_workspace()
            .is_some_and(|requested| requested != current.workspace_id)
        {
            return Err(CliError::new(
                Kind::LoginRequired,
                "login_required",
                "그 워크스페이스로 로그인한 기록이 없어요.",
            ));
        }
        let keeper = Keeper::Login {
            storage: current.storage,
            key: current.key(),
        };
        Active::kept(ctx, Source::Stored(current.storage), keeper)
    }

    /// The connection of an attached row, if the credential kept for it is the row's own. `OORT_TOKEN`, `OORT_SERVER`
    /// and `OORT_WORKSPACE` are not looked at; a `--server` or `--workspace` that says something else is refused.
    pub fn attached(ctx: &Ctx, row: &Row) -> Result<Active, CliError> {
        let other = |what: &str| {
            CliError::usage(
                "attachment_mismatch",
                format!("이 폴더에 붙인 연결의 {what}와 달라요. 그 깃발을 빼고 다시 불러 주세요."),
            )
        };
        if let Some(server) = &ctx.server {
            if crate::api::parse_server(server)? != row.server {
                return Err(other("서버가 `--server`"));
            }
        }
        if ctx
            .workspace
            .as_ref()
            .is_some_and(|ws| *ws != row.workspace_id)
        {
            return Err(other("워크스페이스가 `--workspace`"));
        }
        let keeper = Keeper::Row(Box::new(row.clone()));
        Active::kept(ctx, Source::Attached(row.storage), keeper)
    }

    fn kept(ctx: &Ctx, source: Source, keeper: Keeper) -> Result<Active, CliError> {
        let credential = keeper.load(ctx)?;
        Ok(Active {
            api: Api::new(&credential.server)?,
            server: credential.server.clone(),
            workspace_id: credential.workspace_id.clone(),
            source,
            token: credential.access.clone(),
            stored: Some((credential, keeper)),
        })
    }

    /// Refuse a credential that is limited to one project, wherever it came from: outside a folder attached to that
    /// project nothing says the work is this folder's (ADR-0216 증보 D35). Asked of the server each time a command starts
    /// and remembered nowhere; what could not be asked is not used either.
    pub fn refuse_a_projects(&mut self, ctx: &Ctx) -> Result<(), CliError> {
        let path = self.path(Route::SelfInfo, None, None);
        let info: SelfInfo = parse_json(&self.get(ctx, &path, &[])?)?;
        if info.project_id.is_some() {
            return Err(CliError::new(
                Kind::LoginRequired,
                LIMITED_TO_A_PROJECT,
                "프로젝트 하나로 좁힌 연결은 붙인 폴더에서만 써요. 저장소 폴더에서 `oort login --here`로 붙여 주세요.",
            ));
        }
        Ok(())
    }

    pub fn api(&self) -> &Api {
        &self.api
    }

    /// When the stored access half lapses (a login session only; a card's own expiry is the
    /// server's to say, in `whoami`).
    pub fn stored_expiry_ms(&self) -> Option<i64> {
        self.stored
            .as_ref()
            .filter(|(credential, _)| credential.form == Form::Session)
            .and_then(|(credential, _)| credential.access_expires_at_ms)
    }

    pub fn form(&self) -> Option<Form> {
        self.stored.as_ref().map(|(credential, _)| credential.form)
    }

    /// The path of `route` in this profile's workspace.
    pub fn path(&self, route: Route, channel: Option<&str>, root: Option<&str>) -> String {
        route.fill(&self.workspace_id, channel, root)
    }

    /// The access half to present now (refreshed first if it is about to lapse).
    pub fn fresh_token(&mut self, ctx: &Ctx) -> Result<Secret, CliError> {
        self.ensure_fresh(ctx)?;
        Ok(self.token.clone())
    }

    fn ensure_fresh(&mut self, ctx: &Ctx) -> Result<(), CliError> {
        let stale = self
            .stored
            .as_ref()
            .filter(|(credential, _)| credential.access_is_stale(now_ms()))
            .map(|(credential, _)| credential.access.clone());
        match stale {
            Some(stale) => self.refresh(ctx, &stale),
            None => Ok(()),
        }
    }

    /// [`Active::send_as_kept`], and what a `401` that is still there means for an attached connection: it has its own words,
    /// and a card that the server says is over is forgotten here (ADR-0216 증보 D36).
    pub fn send(
        &mut self,
        ctx: &Ctx,
        build: &dyn Fn(&Api, &Secret) -> RequestBuilder,
    ) -> Result<Reply, CliError> {
        let reply = self.send_as_kept(ctx, build)?;
        match &self.stored {
            Some((credential, Keeper::Row(row))) if reply.status == 401 => {
                Err(self.refused(ctx, credential.form, row))
            }
            _ => Ok(reply),
        }
    }

    /// The server did not take the connection of a folder. One refusal says nothing for good — a login's comes back when
    /// the person does — so a card is asked about once more, and only the door's own "it is over" ends it here.
    fn refused(&self, ctx: &Ctx, form: Form, row: &Row) -> CliError {
        let whoami = self.api.url(&self.path(Route::SelfInfo, None, None));
        let is_over = form == Form::Card
            && self
                .send_once(&|api, token| api.client().get(&whoami).bearer_auth(token.expose()))
                .is_ok_and(|reply| is_the_doors_401(&reply));
        if !is_over {
            return CliError::new(
                Kind::LoginRequired,
                "attachment_refused",
                "서버가 이 폴더의 연결을 받지 않았어요. 연결은 그대로 뒀어요. 잠시 뒤에도 그러면 `oort login --here`로 다시 붙여 주세요.",
            )
            .with_status(401);
        }
        let closed = ctx
            .attachments()
            .and_then(|store| store.close(row, &self.token));
        if let Err(error) = closed {
            note(&error.message);
        }
        crate::choice::ended().with_status(401)
    }

    /// Send one request with the current token. A `401` on a login session earns exactly one
    /// refresh and one more try (the clock, or another process, may have outrun our expiry).
    fn send_as_kept(
        &mut self,
        ctx: &Ctx,
        build: &dyn Fn(&Api, &Secret) -> RequestBuilder,
    ) -> Result<Reply, CliError> {
        self.ensure_fresh(ctx)?;
        let reply = self.send_once(build)?;
        if reply.status == 401 && self.form() == Some(Form::Session) {
            let stale = self.token.clone();
            self.refresh(ctx, &stale)?;
            return self.send_once(build);
        }
        Ok(reply)
    }

    fn send_once(
        &self,
        build: &dyn Fn(&Api, &Secret) -> RequestBuilder,
    ) -> Result<Reply, CliError> {
        let response = build(&self.api, &self.token)
            .send()
            .map_err(|error| network_error(&error))?;
        read_reply(response)
    }

    pub fn get(
        &mut self,
        ctx: &Ctx,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<Reply, CliError> {
        let url = self.api.url(path);
        let query: Vec<(String, String)> = query
            .iter()
            .map(|(key, value)| ((*key).to_string(), value.clone()))
            .collect();
        self.send(ctx, &|api, token| {
            api.client()
                .get(&url)
                .query(&query)
                .bearer_auth(token.expose())
        })
    }

    pub fn post_json(
        &mut self,
        ctx: &Ctx,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<Reply, CliError> {
        let url = self.api.url(path);
        self.send(ctx, &|api, token| {
            api.client()
                .post(&url)
                .bearer_auth(token.expose())
                .json(body)
        })
    }

    pub fn delete(&mut self, ctx: &Ctx, path: &str) -> Result<Reply, CliError> {
        let url = self.api.url(path);
        self.send(ctx, &|api, token| {
            api.client().delete(&url).bearer_auth(token.expose())
        })
    }

    /// End this very connection (L2), and what the server said to that. A login is refreshed on the way like for any other
    /// request, but when that is refused the first answer stands: the door does not call a login over because the person
    /// is out of the project, and a refresh is refused for that too.
    pub fn end(&mut self, ctx: &Ctx) -> Result<Reply, CliError> {
        let url = self.api.url(&self.path(Route::SelfEnd, None, None));
        let build =
            |api: &Api, token: &Secret| api.client().delete(&url).bearer_auth(token.expose());
        self.ensure_fresh(ctx)?;
        let reply = self.send_once(&build)?;
        if reply.status != 401 || self.form() != Some(Form::Session) {
            return Ok(reply);
        }
        let stale = self.token.clone();
        match self.refresh(ctx, &stale) {
            Ok(()) => self.send_once(&build),
            Err(error) if error.code == LOGIN_EXPIRED => Ok(reply),
            Err(error) => Err(error),
        }
    }

    pub fn put_empty(&mut self, ctx: &Ctx, path: &str) -> Result<Reply, CliError> {
        let url = self.api.url(path);
        self.send(ctx, &|api, token| {
            api.client().put(&url).bearer_auth(token.expose())
        })
    }

    pub fn put_json(
        &mut self,
        ctx: &Ctx,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<Reply, CliError> {
        let url = self.api.url(path);
        self.send(ctx, &|api, token| {
            api.client()
                .put(&url)
                .bearer_auth(token.expose())
                .json(body)
        })
    }

    /// Rotate the pair under the lock of the place that keeps it (module docs).
    fn refresh(&mut self, ctx: &Ctx, stale: &Secret) -> Result<(), CliError> {
        let Some((current, keeper)) = self.stored.as_mut() else {
            return Err(CliError::login_required());
        };
        if current.form != Form::Session {
            return Err(CliError::login_required());
        }
        let _lock = keeper.lock(ctx)?;

        // The second look: someone may have rotated while we waited for the lock.
        let latest = keeper.load(ctx)?;
        if latest.access != *stale && !latest.access_is_stale(now_ms()) {
            self.token = latest.access.clone();
            *current = latest;
            return Ok(());
        }
        let refresh = latest.refresh.clone().ok_or_else(|| keeper.unusable())?;
        let endpoint = latest
            .token_endpoint
            .clone()
            .ok_or_else(|| keeper.unusable())?;
        if !self.api.same_origin(&endpoint) {
            return Err(CliError::failure(
                "token_endpoint_origin",
                format!(
                    "저장된 토큰 주소가 서버와 달라서 쓰지 않아요. {}",
                    keeper.again()
                ),
            ));
        }
        let response = self
            .api
            .client()
            .post(&endpoint)
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh.expose()),
                ("client_id", CLIENT_ID),
            ])
            .send()
            .map_err(|error| network_error(&error))?;
        let reply = read_reply(response)?;
        if reply.status == 400 || reply.status == 401 {
            let message = match keeper {
                Keeper::Login { .. } => {
                    "로그인이 끝났어요(오래 안 썼거나 다른 곳에서 끝났어요). `oort login`으로 다시 로그인해 주세요."
                }
                // The same answer comes while the person is out of the project, so nothing is forgotten (D36).
                Keeper::Row(_) => {
                    "이 폴더에 붙인 연결이 끝났거나 지금 이 프로젝트에 없어요. 프로젝트에 있는데도 그러면 `oort login --here`로 다시 붙여 주세요."
                }
            };
            return Err(CliError::new(Kind::LoginRequired, LOGIN_EXPIRED, message)
                .with_status(reply.status));
        }
        let response: TokenResponse = parse_json(&reply)?;
        let next = credential_from_response(
            &latest.server,
            &endpoint,
            response,
            Some(&latest.workspace_id),
        )?;
        // The server has rotated: the old refresh half is dead. If the new pair cannot be kept,
        // the only honest thing left is to say so.
        keeper.save(ctx, &next).map_err(|error| {
            CliError::failure(
                "refresh_not_saved",
                format!(
                    "새 토큰을 저장하지 못했어요({}). {}",
                    error.message,
                    keeper.again()
                ),
            )
        })?;
        self.token = next.access.clone();
        *current = next;
        Ok(())
    }
}
