//! Verified-clone single-probe schema history verification (#7605).
//!
//! When an isolated test runner clones a newly migrated template database, it
//! may pass a structured attestation in [`VERIFIED_CLONE_ENV`] binding the
//! exact clone database name, OID, PostgreSQL cluster `system_identifier`, and
//! SHA-256 digest of all migration/role inputs.
//!
//! Safety contract (fail-closed):
//! * If [`VERIFIED_CLONE_ENV`] is **unset**, callers take the normal
//!   `momo_db::migrate::run_migrations` path unchanged.
//! * If [`VERIFIED_CLONE_ENV`] is **set** (even if empty or malformed), this
//!   module never silently skips verification and never silently falls back:
//!   any parse error, URL/`PG*` mismatch, `psql` query error, cluster/OID/DB
//!   mismatch, input digest mismatch, or `schema_migrations` filename set
//!   difference returns `Err` (and the `ensure_*` entrypoints panic).
//! * Role SQL (`infra/rust/sql/bootstrap_roles.sql`) is always applied after
//!   the history check succeeds, preserving the exact argv/env contract of both
//!   `ensure_schema_and_roles` and `ensure_schema_and_roles_pg_env`.

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::Command;

use momo_db::migrate::{discover_migrations, run_migrations, SeedMode};
use momo_db::sqlx::postgres::PgConnectOptions;
use sha2::{Digest, Sha256};

use crate::{apply_sql_file_at, bootstrap_roles_path, resolve_psql};

/// Structured verified-clone attestation passed by the clone runner.
///
/// Format: `v1:db=<name>:oid=<u32>:cluster=<u64>:digest=<64-lower-hex>`
///
/// This is intentionally **not** a boolean skip flag: every field is validated
/// against the live database and local repository files before skipping
/// per-file `run_migrations` probes.
pub const VERIFIED_CLONE_ENV: &str = "MOMO_TEST_VERIFIED_CLONE";

/// Single SQL statement that reads both live database/cluster metadata and the
/// full `schema_migrations.version` set in one `psql` invocation.
///
/// Versions are hex-encoded UTF-8 bytes (`H|<lower-hex>`) so control characters
/// such as CR/LF/TAB in `schema_migrations.version` cannot collide with `psql`'s
/// line delimiter or be stripped by line splitting. Lowercase hex preserves the
/// exact `COLLATE "C"` byte order.
const PROBE_SQL: &str = "SELECT kind, val FROM (\
    SELECT 0 AS ord, 'M' AS kind, \
      current_database() || E'\\t' || \
      (SELECT oid::text FROM pg_database WHERE datname = current_database()) || E'\\t' || \
      (SELECT system_identifier::text FROM pg_control_system()) || E'\\t' || \
      current_setting('server_version_num') || E'\\t' || \
      COALESCE((SELECT default_version FROM pg_available_extensions WHERE name = 'vector'), '') AS val \
    UNION ALL \
    SELECT 1 AS ord, 'H' AS kind, encode(convert_to(version, 'UTF8'), 'hex') AS val \
    FROM schema_migrations\
  ) t \
  ORDER BY ord, val COLLATE \"C\";";

/// Connection parameters used by `ensure_schema_and_roles_pg_env`, keeping
/// `password` out of `psql`'s observable argv.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PgEnvParams {
    pub(crate) host: String,
    pub(crate) port: String,
    pub(crate) user: String,
    pub(crate) database: String,
    pub(crate) password: String,
}

/// Parsed, syntax-validated verified-clone attestation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VerifiedCloneAttestation {
    pub(crate) db: String,
    pub(crate) oid: u32,
    pub(crate) cluster: u64,
    pub(crate) digest: String,
}

impl VerifiedCloneAttestation {
    pub(crate) fn parse(raw: &str) -> Result<Self, String> {
        let rest = raw.strip_prefix("v1:").ok_or_else(|| {
            format!("{VERIFIED_CLONE_ENV} must start with 'v1:' (refusing to skip migration check)")
        })?;
        let parts: Vec<&str> = rest.split(':').collect();
        if parts.len() != 4 {
            return Err(format!(
                "{VERIFIED_CLONE_ENV} must contain exactly 4 fields (db, oid, cluster, digest)"
            ));
        }

        let db = parts[0]
            .strip_prefix("db=")
            .ok_or_else(|| format!("{VERIFIED_CLONE_ENV} field 1 must be db=<name>"))?;
        if db.is_empty()
            || db.len() > 63
            || !db
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(format!(
                "{VERIFIED_CLONE_ENV} contains an invalid database identifier"
            ));
        }

        let oid_str = parts[1]
            .strip_prefix("oid=")
            .ok_or_else(|| format!("{VERIFIED_CLONE_ENV} field 2 must be oid=<u32>"))?;
        if oid_str.is_empty() || !oid_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("{VERIFIED_CLONE_ENV} oid must be decimal digits"));
        }
        let oid: u32 = oid_str
            .parse()
            .map_err(|_| format!("{VERIFIED_CLONE_ENV} oid out of u32 range"))?;
        if oid == 0 {
            return Err(format!("{VERIFIED_CLONE_ENV} oid must be non-zero"));
        }

        let cluster_str = parts[2]
            .strip_prefix("cluster=")
            .ok_or_else(|| format!("{VERIFIED_CLONE_ENV} field 3 must be cluster=<u64>"))?;
        if cluster_str.is_empty() || !cluster_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!(
                "{VERIFIED_CLONE_ENV} cluster must be decimal digits"
            ));
        }
        let cluster: u64 = cluster_str
            .parse()
            .map_err(|_| format!("{VERIFIED_CLONE_ENV} cluster out of u64 range"))?;
        if cluster == 0 {
            return Err(format!("{VERIFIED_CLONE_ENV} cluster must be non-zero"));
        }

        let digest = parts[3]
            .strip_prefix("digest=")
            .ok_or_else(|| format!("{VERIFIED_CLONE_ENV} field 4 must be digest=<sha256>"))?;
        if digest.len() != 64
            || !digest
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Err(format!(
                "{VERIFIED_CLONE_ENV} digest must be 64 lowercase hex characters"
            ));
        }

        Ok(Self {
            db: db.to_string(),
            oid,
            cluster,
            digest: digest.to_string(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProbeResult {
    db: String,
    oid: u32,
    cluster: u64,
    pg_version_num: String,
    vector_version: String,
    applied_versions: Vec<String>,
}

fn decode_lower_hex_utf8(hex: &str) -> Result<String, String> {
    if hex.is_empty() || !hex.len().is_multiple_of(2) {
        return Err("verified-clone probe returned invalid hex migration version".to_string());
    }
    let hex_nibble = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            _ => None,
        }
    };
    let mut bytes = Vec::with_capacity(hex.len() / 2);
    for pair in hex.as_bytes().chunks_exact(2) {
        let Some(hi) = hex_nibble(pair[0]) else {
            return Err("verified-clone probe returned non-hex migration version".to_string());
        };
        let Some(lo) = hex_nibble(pair[1]) else {
            return Err("verified-clone probe returned non-hex migration version".to_string());
        };
        bytes.push((hi << 4) | lo);
    }
    String::from_utf8(bytes)
        .map_err(|_| "verified-clone probe returned non-UTF-8 hex migration version".to_string())
}

fn parse_probe_output(stdout: &str) -> Result<ProbeResult, String> {
    if stdout.contains('\r') {
        return Err("verified-clone probe returned unexpected carriage return".to_string());
    }
    let body = stdout.strip_suffix('\n').unwrap_or(stdout);
    if body.is_empty() {
        return Err("verified-clone probe returned empty output".to_string());
    }
    let mut lines = body.split('\n');
    let first = lines
        .next()
        .ok_or_else(|| "verified-clone probe returned empty output".to_string())?;
    let meta = first
        .strip_prefix("M|")
        .ok_or_else(|| "verified-clone probe did not start with metadata row".to_string())?;
    let fields: Vec<&str> = meta.split('\t').collect();
    if fields.len() != 5 {
        return Err(format!(
            "verified-clone metadata row expected 5 fields, got {}",
            fields.len()
        ));
    }
    let db = fields[0].to_string();
    let oid: u32 = fields[1]
        .parse()
        .map_err(|_| "verified-clone metadata contained non-numeric db oid".to_string())?;
    let cluster: u64 = fields[2].parse().map_err(|_| {
        "verified-clone metadata contained non-numeric system_identifier".to_string()
    })?;
    let pg_version_num = fields[3].to_string();
    if pg_version_num.is_empty() || !pg_version_num.bytes().all(|b| b.is_ascii_digit()) {
        return Err("verified-clone metadata contained invalid server_version_num".to_string());
    }
    let vector_version = fields[4].to_string();
    if vector_version.is_empty() {
        return Err("verified-clone metadata reported missing pgvector extension".to_string());
    }

    let mut applied_versions = Vec::new();
    for line in lines {
        let Some(hex_version) = line.strip_prefix("H|") else {
            return Err("verified-clone probe returned malformed migration row".to_string());
        };
        if hex_version.is_empty() {
            return Err("verified-clone probe returned empty migration version".to_string());
        }
        applied_versions.push(decode_lower_hex_utf8(hex_version)?);
    }

    Ok(ProbeResult {
        db,
        oid,
        cluster,
        pg_version_num,
        vector_version,
        applied_versions,
    })
}

#[derive(Debug, Clone)]
pub(crate) struct VerificationInputs<'a> {
    pub(crate) psql: &'a Path,
    pub(crate) migrations_dir: &'a Path,
    pub(crate) bootstrap_roles: &'a Path,
}

#[derive(Debug, Clone, Copy)]
enum ProbeTarget<'a> {
    Url(&'a str),
    PgEnv(&'a PgEnvParams),
}

fn verify_url_and_pg_env_binding(
    database_url: &str,
    pg_env: Option<&PgEnvParams>,
    attestation: &VerifiedCloneAttestation,
) -> Result<(), String> {
    let options: PgConnectOptions = database_url
        .parse()
        .map_err(|_| "DATABASE_URL could not be parsed as a PostgreSQL URI".to_string())?;
    let url_db = options
        .get_database()
        .ok_or_else(|| "DATABASE_URL has no database name".to_string())?;
    if url_db != attestation.db {
        return Err(
            "verified-clone target mismatch: DATABASE_URL database does not match attested db"
                .to_string(),
        );
    }

    if let Some(env) = pg_env {
        if env.database != attestation.db || env.database != url_db {
            return Err(
                "verified-clone PGDATABASE mismatch: PGDATABASE does not match DATABASE_URL database"
                    .to_string(),
            );
        }
        if env.host != options.get_host() {
            return Err(
                "verified-clone PGHOST mismatch: PGHOST does not match DATABASE_URL host"
                    .to_string(),
            );
        }
        let env_port: u16 = env
            .port
            .parse()
            .map_err(|_| "verified-clone PGPORT is not a valid u16".to_string())?;
        if env_port != options.get_port() {
            return Err(
                "verified-clone PGPORT mismatch: PGPORT does not match DATABASE_URL port"
                    .to_string(),
            );
        }
        if env.user != options.get_username() {
            return Err(
                "verified-clone PGUSER mismatch: PGUSER does not match DATABASE_URL user"
                    .to_string(),
            );
        }
    }

    Ok(())
}

fn run_single_probe(psql: &Path, target: ProbeTarget<'_>) -> Result<ProbeResult, String> {
    let mut cmd = Command::new(psql);
    match target {
        ProbeTarget::Url(url) => {
            cmd.arg(url);
        }
        ProbeTarget::PgEnv(env) => {
            cmd.args(["-h", &env.host, "-p", &env.port, "-U", &env.user, "-d"])
                .arg(&env.database)
                .env("PGPASSWORD", &env.password);
        }
    }
    let output = cmd
        .args(["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", PROBE_SQL])
        .output()
        .map_err(|error| format!("failed to spawn psql for verified-clone probe: {error}"))?;

    if !output.status.success() {
        return Err(format!(
            "verified-clone schema_migrations probe failed with exit status {:?}",
            output.status.code()
        ));
    }

    let stdout = String::from_utf8(output.stdout)
        .map_err(|_| "verified-clone probe returned non-UTF-8 output".to_string())?;
    parse_probe_output(&stdout)
}

/// Compute the canonical `momo-pg-clone-v1` SHA-256 digest over server version,
/// extension version, seed/verify flags, `infra/rust/sql/bootstrap_roles.sql`,
/// and all sorted migration filenames + file bytes.
pub(crate) fn compute_inputs_digest(
    pg_version_num: &str,
    vector_version: &str,
    bootstrap_roles: &Path,
    sorted_migrations: &[(String, PathBuf)],
) -> Result<String, String> {
    let mut hasher = Sha256::new();
    hasher.update(b"momo-pg-clone-v1\0");
    hasher.update(b"server=");
    hasher.update(pg_version_num.as_bytes());
    hasher.update(b"|");
    hasher.update(vector_version.as_bytes());
    hasher.update(b"\0seed=none\0verify=1\0");

    let roles_bytes = std::fs::read(bootstrap_roles).map_err(|error| {
        format!(
            "failed to read role SQL {}: {error}",
            bootstrap_roles.display()
        )
    })?;
    hasher.update(b"bootstrap_roles.sql\0");
    hasher.update(&roles_bytes);
    hasher.update(b"\0");

    for (name, path) in sorted_migrations {
        let bytes = std::fs::read(path)
            .map_err(|error| format!("failed to read migration {}: {error}", path.display()))?;
        hasher.update(name.as_bytes());
        hasher.update(b"\0");
        hasher.update(&bytes);
        hasher.update(b"\0");
    }

    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(out)
}

fn load_expected_migrations(dir: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    let migrations = discover_migrations(dir)
        .map_err(|error| format!("discover migrations failed in {}: {error}", dir.display()))?;
    if migrations.is_empty() {
        return Err(format!("no migrations discovered in {}", dir.display()));
    }
    for pair in migrations.windows(2) {
        if pair[0].version == pair[1].version {
            return Err(format!(
                "duplicate migration number {}: {} and {}",
                pair[0].version, pair[0].name, pair[1].name
            ));
        }
    }
    let mut sorted: Vec<(String, PathBuf)> =
        migrations.into_iter().map(|m| (m.name, m.path)).collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    for pair in sorted.windows(2) {
        if pair[0].0 == pair[1].0 {
            return Err(format!("duplicate migration filename {}", pair[0].0));
        }
    }
    Ok(sorted)
}

fn diff_versions(expected: &[String], actual: &[String]) -> Option<String> {
    if expected == actual {
        return None;
    }
    let exp_set: BTreeSet<&str> = expected.iter().map(String::as_str).collect();
    let act_set: BTreeSet<&str> = actual.iter().map(String::as_str).collect();
    let missing: Vec<&str> = exp_set.difference(&act_set).copied().collect();
    let extra: Vec<&str> = act_set.difference(&exp_set).copied().collect();
    let duplicates = actual.len().saturating_sub(act_set.len());
    Some(format!(
        "schema_migrations mismatch (expected {} files, live {} rows; missing={}, extra={}, duplicates={}; sample_missing={:?}, sample_extra={:?})",
        expected.len(),
        actual.len(),
        missing.len(),
        extra.len(),
        duplicates,
        &missing[..missing.len().min(5)],
        &extra[..extra.len().min(5)],
    ))
}

/// Verify a cloned test database in one `psql` invocation against local
/// migrations and the runner attestation. Never falls back on failure.
pub(crate) fn verify_cloned_history(
    database_url: &str,
    pg_env: Option<&PgEnvParams>,
    raw_attestation: &str,
    inputs: &VerificationInputs<'_>,
) -> Result<(), String> {
    let attestation = VerifiedCloneAttestation::parse(raw_attestation)?;
    verify_url_and_pg_env_binding(database_url, pg_env, &attestation)?;

    let expected = load_expected_migrations(inputs.migrations_dir)?;
    let target = match pg_env {
        Some(env) => ProbeTarget::PgEnv(env),
        None => ProbeTarget::Url(database_url),
    };
    let probe = run_single_probe(inputs.psql, target)?;

    if probe.db != attestation.db {
        return Err(format!(
            "verified-clone live database '{}' != attested '{}'",
            probe.db, attestation.db
        ));
    }
    if probe.oid != attestation.oid {
        return Err(format!(
            "verified-clone live database OID {} != attested {}",
            probe.oid, attestation.oid
        ));
    }
    if probe.cluster != attestation.cluster {
        return Err(format!(
            "verified-clone live cluster {} != attested {}",
            probe.cluster, attestation.cluster
        ));
    }

    let expected_digest = compute_inputs_digest(
        &probe.pg_version_num,
        &probe.vector_version,
        inputs.bootstrap_roles,
        &expected,
    )?;
    if expected_digest != attestation.digest {
        return Err(format!(
            "verified-clone input digest mismatch: live/local '{expected_digest}' != attested '{}'",
            attestation.digest
        ));
    }

    let expected_names: Vec<String> = expected.into_iter().map(|(name, _)| name).collect();
    if let Some(detail) = diff_versions(&expected_names, &probe.applied_versions) {
        return Err(detail);
    }

    Ok(())
}

pub(crate) fn apply_bootstrap_roles_pg_env(psql: &Path, env: &PgEnvParams, roles_sql: &Path) {
    let status = Command::new(psql)
        .args(["-h", &env.host, "-p", &env.port, "-U", &env.user, "-d"])
        .arg(&env.database)
        .args(["-v", "ON_ERROR_STOP=1"])
        .arg("--no-psqlrc")
        .arg("--quiet")
        .arg("--single-transaction")
        .arg("-f")
        .arg(roles_sql)
        .env("PGPASSWORD", &env.password)
        .status()
        .expect("spawn psql for bootstrap_roles.sql");
    assert!(status.success(), "bootstrap_roles.sql failed to apply");
}

pub(crate) fn ensure_schema_and_roles_url_with(
    database_url: &str,
    verified_clone_env: Option<&str>,
    inputs: &VerificationInputs<'_>,
) {
    if let Some(raw_attestation) = verified_clone_env {
        if let Err(err) = verify_cloned_history(database_url, None, raw_attestation, inputs) {
            panic!("verified-clone check rejected database: {err}");
        }
        let status = Command::new(inputs.psql)
            .arg(database_url)
            .args(["-v", "ON_ERROR_STOP=1"])
            .arg("--no-psqlrc")
            .arg("--quiet")
            .arg("--single-transaction")
            .arg("-f")
            .arg(inputs.bootstrap_roles)
            .status()
            .unwrap_or_else(|error| {
                panic!(
                    "spawn psql for {}: {error}",
                    inputs.bootstrap_roles.display()
                )
            });
        assert!(
            status.success(),
            "{} failed to apply",
            inputs.bootstrap_roles.display()
        );
    } else {
        run_migrations(database_url, inputs.migrations_dir, SeedMode::None)
            .expect("apply all migrations");
        apply_sql_file_at(database_url, inputs.bootstrap_roles);
    }
}

/// URL-based `ensure_schema_and_roles` implementation.
pub(crate) fn ensure_schema_and_roles_url(
    database_url: &str,
    verified_clone_env: Option<&str>,
    migrations_dir: &Path,
) {
    let psql = resolve_psql();
    let roles = bootstrap_roles_path();
    let inputs = VerificationInputs {
        psql: &psql,
        migrations_dir,
        bootstrap_roles: &roles,
    };
    ensure_schema_and_roles_url_with(database_url, verified_clone_env, &inputs);
}

pub(crate) fn ensure_schema_and_roles_pg_env_with(
    database_url: &str,
    pg_env: &PgEnvParams,
    verified_clone_env: Option<&str>,
    inputs: &VerificationInputs<'_>,
) {
    if let Some(raw_attestation) = verified_clone_env {
        if let Err(err) = verify_cloned_history(database_url, Some(pg_env), raw_attestation, inputs)
        {
            panic!("verified-clone check rejected database: {err}");
        }
    } else {
        run_migrations(database_url, inputs.migrations_dir, SeedMode::None)
            .expect("apply every migration");
    }
    apply_bootstrap_roles_pg_env(inputs.psql, pg_env, inputs.bootstrap_roles);
}

/// `PG*`-env-based `ensure_schema_and_roles_pg_env` implementation.
pub(crate) fn ensure_schema_and_roles_with_pg_env(
    database_url: &str,
    pg_env: &PgEnvParams,
    verified_clone_env: Option<&str>,
    migrations_dir: &Path,
) {
    let psql = resolve_psql();
    let roles = bootstrap_roles_path();
    let inputs = VerificationInputs {
        psql: &psql,
        migrations_dir,
        bootstrap_roles: &roles,
    };
    ensure_schema_and_roles_pg_env_with(database_url, pg_env, verified_clone_env, &inputs);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "momo-test-support-vc-{tag}-{}-{n}-{nanos}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_exec(path: &Path, content: &str) {
        std::fs::write(path, content).expect("write script");
        let mut perms = std::fs::metadata(path).expect("stat").permissions();
        perms.set_mode(0o700);
        std::fs::set_permissions(path, perms).expect("chmod");
    }

    fn encode_hex_utf8(text: &str) -> String {
        let mut out = String::with_capacity(text.len() * 2);
        for byte in text.as_bytes() {
            let _ = write!(&mut out, "{byte:02x}");
        }
        out
    }

    fn probe_stdout(meta: &str, versions: &[&str]) -> String {
        let mut out = format!("M|{meta}\n");
        for version in versions {
            let _ = writeln!(&mut out, "H|{}", encode_hex_utf8(version));
        }
        out
    }

    struct Fixture {
        dir: TempDir,
        migrations_dir: PathBuf,
        bootstrap_roles: PathBuf,
        psql: PathBuf,
        log_path: PathBuf,
        digest: String,
    }

    impl Fixture {
        fn new(tag: &str, psql_stdout: &str, psql_exit: i32) -> Self {
            Self::new_with_expected_pw(tag, psql_stdout, psql_exit, None)
        }

        fn new_with_expected_pw(
            tag: &str,
            psql_stdout: &str,
            psql_exit: i32,
            expected_pw: Option<&str>,
        ) -> Self {
            let dir = TempDir::new(tag);
            let migrations_dir = dir.0.join("migrations");
            std::fs::create_dir_all(&migrations_dir).expect("mkdir migrations");
            std::fs::write(migrations_dir.join("001_init.sql"), "-- init\n").expect("001");
            std::fs::write(migrations_dir.join("002_seed.sql"), "-- seed\n").expect("002");

            let bootstrap_roles = dir.0.join("bootstrap_roles.sql");
            std::fs::write(&bootstrap_roles, "-- roles\n").expect("bootstrap_roles.sql");

            let expected = load_expected_migrations(&migrations_dir).expect("expected");
            let digest = compute_inputs_digest("180006", "0.8.0", &bootstrap_roles, &expected)
                .expect("digest");

            let log_path = dir.0.join("psql.log");
            let out_file = dir.0.join("psql.out");
            std::fs::write(&out_file, psql_stdout).expect("write out");

            let pw_check = match expected_pw {
                Some(want) => format!(
                    "want='{want}'\n\
                     case \"$*\" in\n\
                       *\"$want\"*) argv_has_pw=yes ;;\n\
                       *) argv_has_pw=no ;;\n\
                     esac\n\
                     if [ \"${{PGPASSWORD:-}}\" = \"$want\" ]; then\n\
                       pw_match=yes\n\
                     else\n\
                       pw_match=no\n\
                     fi\n"
                ),
                None => "argv_has_pw=na\npw_match=na\n".to_string(),
            };

            let psql = dir.0.join("psql");
            let script = format!(
                "#!/bin/sh\n\
                 set -eu\n\
                 case \"$*\" in\n\
                   *schema_migrations*) kind=probe ;;\n\
                   *bootstrap_roles.sql*) kind=roles ;;\n\
                   *) kind=other ;;\n\
                 esac\n\
                 {pw_check}\
                 printf 'kind=%s argv_has_pw=%s pw_match=%s\\n' \"$kind\" \"$argv_has_pw\" \"$pw_match\" >> \"{}\"\n\
                 cat \"{}\"\n\
                 exit {psql_exit}\n",
                log_path.display(),
                out_file.display()
            );
            write_exec(&psql, &script);

            Self {
                dir,
                migrations_dir,
                bootstrap_roles,
                psql,
                log_path,
                digest,
            }
        }

        fn inputs(&self) -> VerificationInputs<'_> {
            VerificationInputs {
                psql: &self.psql,
                migrations_dir: &self.migrations_dir,
                bootstrap_roles: &self.bootstrap_roles,
            }
        }

        fn valid_attestation(&self) -> String {
            format!(
                "v1:db=nt_clone_1:oid=16389:cluster=7400000000000000001:digest={}",
                self.digest
            )
        }
    }

    const VALID_META: &str = "nt_clone_1\t16389\t7400000000000000001\t180006\t0.8.0";

    fn valid_stdout() -> String {
        probe_stdout(VALID_META, &["001_init.sql", "002_seed.sql"])
    }

    #[test]
    fn ensure_paths_apply_roles_after_single_probe_and_fail_when_roles_fail() {
        let url = "postgres://momo:pw_url_only@127.0.0.1:5432/nt_clone_1";
        let fx = Fixture::new("ensure-url", &valid_stdout(), 0);
        ensure_schema_and_roles_url_with(url, Some(&fx.valid_attestation()), &fx.inputs());
        let log = std::fs::read_to_string(&fx.log_path).expect("read log");
        let lines: Vec<&str> = log.lines().collect();
        assert_eq!(lines.len(), 2, "1 probe + 1 bootstrap_roles.sql: {lines:?}");
        assert_eq!(lines[0], "kind=probe argv_has_pw=na pw_match=na");
        assert_eq!(lines[1], "kind=roles argv_has_pw=na pw_match=na");
        assert!(
            !log.contains("pw_url_only") && !log.contains("postgres://"),
            "mock psql log must never record raw argv or credentials"
        );

        let fx_env = Fixture::new_with_expected_pw(
            "ensure-pgenv",
            &valid_stdout(),
            0,
            Some("pw_env_secret_only"),
        );
        let pg_env = PgEnvParams {
            host: "127.0.0.1".into(),
            port: "5432".into(),
            user: "momo".into(),
            database: "nt_clone_1".into(),
            password: "pw_env_secret_only".into(),
        };
        ensure_schema_and_roles_pg_env_with(
            url,
            &pg_env,
            Some(&fx_env.valid_attestation()),
            &fx_env.inputs(),
        );
        let env_log = std::fs::read_to_string(&fx_env.log_path).expect("read env log");
        let env_lines: Vec<&str> = env_log.lines().collect();
        assert_eq!(
            env_lines.len(),
            2,
            "1 probe + 1 bootstrap_roles.sql: {env_lines:?}"
        );
        assert_eq!(env_lines[0], "kind=probe argv_has_pw=no pw_match=yes");
        assert_eq!(env_lines[1], "kind=roles argv_has_pw=no pw_match=yes");
        assert!(
            !env_log.contains("pw_env_secret_only") && !env_log.contains("pw_url_only"),
            "mock psql log must never record raw passwords"
        );
    }

    #[test]
    #[should_panic(expected = "failed to apply")]
    fn ensure_url_panics_when_bootstrap_roles_fails_on_verified_clone() {
        let dir = TempDir::new("roles-fail");
        let migrations_dir = dir.0.join("migrations");
        std::fs::create_dir_all(&migrations_dir).expect("mkdir");
        std::fs::write(migrations_dir.join("001_init.sql"), "-- init\n").expect("001");
        let bootstrap_roles = dir.0.join("bootstrap_roles.sql");
        std::fs::write(&bootstrap_roles, "-- roles\n").expect("roles");
        let expected = load_expected_migrations(&migrations_dir).expect("expected");
        let digest =
            compute_inputs_digest("180006", "0.8.0", &bootstrap_roles, &expected).expect("digest");
        let psql = dir.0.join("psql");
        let hex_001 = encode_hex_utf8("001_init.sql");
        write_exec(
            &psql,
            &format!(
                "#!/bin/sh\nset -eu\ncase \"$*\" in\n  *bootstrap_roles.sql*) exit 1 ;;\n  *) printf 'M|nt_clone_1\\t16389\\t7400000000000000001\\t180006\\t0.8.0\\nH|{hex_001}\\n' ;;\nesac\n"
            ),
        );
        let inputs = VerificationInputs {
            psql: &psql,
            migrations_dir: &migrations_dir,
            bootstrap_roles: &bootstrap_roles,
        };
        let att = format!("v1:db=nt_clone_1:oid=16389:cluster=7400000000000000001:digest={digest}");
        ensure_schema_and_roles_url_with(
            "postgres://momo:pw@127.0.0.1:5432/nt_clone_1",
            Some(&att),
            &inputs,
        );
    }

    #[test]
    fn attestation_parser_accepts_valid_and_rejects_malformed() {
        let good = format!(
            "v1:db=nt_12345_67:oid=42:cluster=999:digest={}",
            "a".repeat(64)
        );
        let parsed = VerifiedCloneAttestation::parse(&good).expect("valid attestation");
        assert_eq!(parsed.db, "nt_12345_67");
        assert_eq!(parsed.oid, 42);
        assert_eq!(parsed.cluster, 999);

        let bad_cases = [
            "",
            "1",
            "true",
            "v2:db=nt_1:oid=1:cluster=1:digest=0000000000000000000000000000000000000000000000000000000000000000",
            "v1:db=nt_1:oid=0:cluster=1:digest=0000000000000000000000000000000000000000000000000000000000000000",
            "v1:db=nt_1:oid=1:cluster=0:digest=0000000000000000000000000000000000000000000000000000000000000000",
            "v1:db=bad db:oid=1:cluster=1:digest=0000000000000000000000000000000000000000000000000000000000000000",
            "v1:db=nt_1:oid=1:cluster=1:digest=ABCDEF0000000000000000000000000000000000000000000000000000000000",
            "v1:db=nt_1:oid=1:cluster=1:digest=short",
            "v1:db=nt_1:oid=1:cluster=1:digest=0000000000000000000000000000000000000000000000000000000000000000:extra=1",
        ];
        for bad in bad_cases {
            assert!(
                VerifiedCloneAttestation::parse(bad).is_err(),
                "expected parse rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn verified_clone_passes_in_one_psql_call_url_and_pg_env() {
        let fx = Fixture::new("happy-url", &valid_stdout(), 0);
        let url = "postgres://momo:secret_pw@127.0.0.1:5432/nt_clone_1?sslmode=disable";
        verify_cloned_history(url, None, &fx.valid_attestation(), &fx.inputs())
            .expect("valid clone should pass");
        let log = std::fs::read_to_string(&fx.log_path).expect("read log");
        assert_eq!(log.lines().count(), 1, "must run exactly 1 psql probe");
        assert!(
            !log.contains("secret_pw"),
            "log must not contain URL password"
        );

        let fx_env = Fixture::new_with_expected_pw(
            "happy-pgenv",
            &valid_stdout(),
            0,
            Some("secret_pw_env_only"),
        );
        let pg_env = PgEnvParams {
            host: "127.0.0.1".to_string(),
            port: "5432".to_string(),
            user: "momo".to_string(),
            database: "nt_clone_1".to_string(),
            password: "secret_pw_env_only".to_string(),
        };
        verify_cloned_history(
            url,
            Some(&pg_env),
            &fx_env.valid_attestation(),
            &fx_env.inputs(),
        )
        .expect("valid pg_env clone should pass");
        let env_log = std::fs::read_to_string(&fx_env.log_path).expect("read env log");
        assert_eq!(env_log.lines().count(), 1, "must run exactly 1 psql probe");
        assert_eq!(env_log.trim(), "kind=probe argv_has_pw=no pw_match=yes");
        assert!(
            !env_log.contains("secret_pw_env_only") && !env_log.contains("secret_pw"),
            "mock log must never record raw passwords"
        );
    }

    #[test]
    fn verified_clone_rejects_url_and_pg_env_mismatches_before_spawning_psql() {
        let fx = Fixture::new("url-mismatch", &valid_stdout(), 0);
        let err = verify_cloned_history(
            "postgres://momo:pw@127.0.0.1:5432/other_db",
            None,
            &fx.valid_attestation(),
            &fx.inputs(),
        )
        .expect_err("wrong DATABASE_URL db must fail");
        assert!(err.contains("DATABASE_URL database"));
        assert!(
            !err.contains("other_db") && !err.contains("nt_clone_1"),
            "mismatch error must name fields only, not values: {err}"
        );
        assert!(!fx.log_path.exists(), "must fail before invoking psql");

        let bad_pg_cases = [
            (
                PgEnvParams {
                    host: "127.0.0.1".into(),
                    port: "5432".into(),
                    user: "momo".into(),
                    database: "wrong_db".into(),
                    password: "pw".into(),
                },
                "PGDATABASE",
                "wrong_db",
            ),
            (
                PgEnvParams {
                    host: "127.0.0.2".into(),
                    port: "5432".into(),
                    user: "momo".into(),
                    database: "nt_clone_1".into(),
                    password: "pw".into(),
                },
                "PGHOST",
                "127.0.0.2",
            ),
            (
                PgEnvParams {
                    host: "127.0.0.1".into(),
                    port: "5433".into(),
                    user: "momo".into(),
                    database: "nt_clone_1".into(),
                    password: "pw".into(),
                },
                "PGPORT",
                "5433",
            ),
            (
                PgEnvParams {
                    host: "127.0.0.1".into(),
                    port: "bad_port_canary".into(),
                    user: "momo".into(),
                    database: "nt_clone_1".into(),
                    password: "pw".into(),
                },
                "PGPORT",
                "bad_port_canary",
            ),
            (
                PgEnvParams {
                    host: "127.0.0.1".into(),
                    port: "5432".into(),
                    user: "other_user".into(),
                    database: "nt_clone_1".into(),
                    password: "pw".into(),
                },
                "PGUSER",
                "other_user",
            ),
        ];
        for (pg_env, field_name, leaked_val) in bad_pg_cases {
            let err = verify_cloned_history(
                "postgres://momo:pw@127.0.0.1:5432/nt_clone_1",
                Some(&pg_env),
                &fx.valid_attestation(),
                &fx.inputs(),
            )
            .expect_err("mismatched PG* env must fail");
            assert!(
                err.contains(field_name),
                "expected field name {field_name} in error: {err}"
            );
            assert!(
                !err.contains(leaked_val) && !err.contains("127.0.0.1") && !err.contains("5432"),
                "error must not include env/URL values ({leaked_val}): {err}"
            );
            assert!(!fx.log_path.exists(), "must fail before invoking psql");
        }
    }

    #[test]
    fn verified_clone_rejects_control_characters_and_malformed_hex_versions() {
        assert!(
            PROBE_SQL.contains("encode(convert_to(version, 'UTF8'), 'hex')"),
            "PROBE_SQL must hex-encode schema_migrations.version"
        );
        assert!(
            PROBE_SQL.contains("'H' AS kind"),
            "PROBE_SQL must tag hex-encoded rows with kind 'H'"
        );

        let url = "postgres://momo:pw@127.0.0.1:5432/nt_clone_1";

        // Positive control: exact hex-encoded filenames pass.
        let fx_ok = Fixture::new("ctrl-ok", &valid_stdout(), 0);
        verify_cloned_history(url, None, &fx_ok.valid_attestation(), &fx_ok.inputs())
            .expect("normal hex-encoded versions must pass");

        // Control-character variants must never collapse to normal filenames.
        let control_cases: &[(&str, Vec<&str>)] = &[
            ("trailing-cr", vec!["001_init.sql\r", "002_seed.sql"]),
            ("trailing-lf", vec!["001_init.sql\n", "002_seed.sql"]),
            ("trailing-crlf", vec!["001_init.sql\r\n", "002_seed.sql"]),
            ("embedded-lf-spoof", vec!["001_init.sql\n002_seed.sql"]),
            ("trailing-tab", vec!["001_init.sql\t", "002_seed.sql"]),
        ];
        for (label, versions) in control_cases {
            let fx = Fixture::new(label, &probe_stdout(VALID_META, versions), 0);
            let err = verify_cloned_history(url, None, &fx.valid_attestation(), &fx.inputs())
                .expect_err(&format!("control-char case {label} must fail"));
            assert!(
                err.contains("schema_migrations mismatch"),
                "control-char case {label} failed for unexpected reason: {err}"
            );
        }

        // Raw CR in stdout, legacy V| rows, odd/uppercase/non-UTF-8 hex must fail parsing.
        let bad_raw = [
            format!("M|{VALID_META}\r\nH|{}\n", encode_hex_utf8("001_init.sql")),
            format!("M|{VALID_META}\nV|001_init.sql\nV|002_seed.sql\n"),
            format!("M|{VALID_META}\nH|303\n"),
            format!(
                "M|{VALID_META}\nH|{}\n",
                encode_hex_utf8("001_init.sql").to_ascii_uppercase()
            ),
            format!("M|{VALID_META}\nH|ff\n"),
            format!("M|{VALID_META}\nH|\n"),
        ];
        for raw in &bad_raw {
            assert!(
                parse_probe_output(raw).is_err(),
                "malformed probe output must be rejected: {raw:?}"
            );
        }
    }

    #[test]
    fn verified_clone_rejects_query_error_missing_extra_renamed_and_digest_drift() {
        let url = "postgres://momo:pw@127.0.0.1:5432/nt_clone_1";

        // 1. psql query failure (e.g. missing schema_migrations table)
        let fx_err = Fixture::new("query-err", "", 3);
        let err = verify_cloned_history(url, None, &fx_err.valid_attestation(), &fx_err.inputs())
            .expect_err("query error must fail");
        assert!(err.contains("probe failed"));

        // 2. Missing migration row
        let fx_miss = Fixture::new("missing", &probe_stdout(VALID_META, &["001_init.sql"]), 0);
        let err = verify_cloned_history(url, None, &fx_miss.valid_attestation(), &fx_miss.inputs())
            .expect_err("missing migration must fail");
        assert!(err.contains("missing=1") && err.contains("002_seed.sql"));

        // 3. Extra migration row
        let fx_extra = Fixture::new(
            "extra",
            &probe_stdout(
                VALID_META,
                &["001_init.sql", "002_seed.sql", "999_extra.sql"],
            ),
            0,
        );
        let err =
            verify_cloned_history(url, None, &fx_extra.valid_attestation(), &fx_extra.inputs())
                .expect_err("extra migration must fail");
        assert!(err.contains("extra=1") && err.contains("999_extra.sql"));

        // 4. Renamed migration row (same count, different filename!)
        let fx_rename = Fixture::new(
            "rename",
            &probe_stdout(VALID_META, &["001_init.sql", "002_other.sql"]),
            0,
        );
        let err = verify_cloned_history(
            url,
            None,
            &fx_rename.valid_attestation(),
            &fx_rename.inputs(),
        )
        .expect_err("renamed migration must fail");
        assert!(err.contains("missing=1") && err.contains("extra=1"));

        // 5. Digest drift (a migration file changed after attestation)
        let fx_drift = Fixture::new("drift", &valid_stdout(), 0);
        let old_att = fx_drift.valid_attestation();
        std::fs::write(
            fx_drift.migrations_dir.join("002_seed.sql"),
            "-- modified!\n",
        )
        .expect("modify migration");
        let err = verify_cloned_history(url, None, &old_att, &fx_drift.inputs())
            .expect_err("modified migration bytes must fail digest check");
        assert!(err.contains("digest mismatch"));

        // 6. Live OID mismatch (dropped and recreated DB with same name)
        let fx_oid = Fixture::new(
            "oid",
            &probe_stdout(
                "nt_clone_1\t99999\t7400000000000000001\t180006\t0.8.0",
                &["001_init.sql", "002_seed.sql"],
            ),
            0,
        );
        let err = verify_cloned_history(url, None, &fx_oid.valid_attestation(), &fx_oid.inputs())
            .expect_err("live OID mismatch must fail");
        assert!(err.contains("live database OID 99999"));

        // 7. Live cluster mismatch
        let fx_cluster = Fixture::new(
            "cluster",
            &probe_stdout(
                "nt_clone_1\t16389\t7400000000000000002\t180006\t0.8.0",
                &["001_init.sql", "002_seed.sql"],
            ),
            0,
        );
        let err = verify_cloned_history(
            url,
            None,
            &fx_cluster.valid_attestation(),
            &fx_cluster.inputs(),
        )
        .expect_err("live cluster mismatch must fail");
        assert!(err.contains("live cluster 7400000000000000002"));

        // 8. Live database name mismatch
        let fx_live_db = Fixture::new(
            "livedb",
            &probe_stdout(
                "other_live_db\t16389\t7400000000000000001\t180006\t0.8.0",
                &["001_init.sql", "002_seed.sql"],
            ),
            0,
        );
        let err = verify_cloned_history(
            url,
            None,
            &fx_live_db.valid_attestation(),
            &fx_live_db.inputs(),
        )
        .expect_err("live database name mismatch must fail");
        assert!(err.contains("live database 'other_live_db'"));

        // 9. Keep temp dir alive until end
        let _ = &fx_drift.dir;
    }

    #[test]
    fn real_repo_migrations_digest_computes_cleanly() {
        let dir = momo_db::migrate::default_migrations_dir();
        let expected = load_expected_migrations(&dir).expect("load real repo migrations");
        assert!(expected.len() >= 200);
        let digest = compute_inputs_digest("180006", "0.8.0", &bootstrap_roles_path(), &expected)
            .expect("compute digest on real repo");
        assert_eq!(digest.len(), 64);
    }

    #[test]
    fn digest_matches_verified_clone_shell_helper_byte_for_byte() {
        let helper = PathBuf::from(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../infra/security-pack/verified-clone.sh"
        ));
        assert!(helper.is_file(), "missing helper at {}", helper.display());

        let tmp = TempDir::new("parity");
        let repo = tmp.0.join("repo");
        let mig_dir = repo.join("server/Migrations");
        let scripts_dir = repo.join("scripts");
        let roles_dir = repo.join("infra/rust/sql");
        let out_dir = tmp.0.join("out");
        std::fs::create_dir_all(&mig_dir).expect("mkdir mig");
        std::fs::create_dir_all(&scripts_dir).expect("mkdir scripts");
        std::fs::create_dir_all(&roles_dir).expect("mkdir roles");
        std::fs::create_dir_all(&out_dir).expect("mkdir out");

        std::fs::write(mig_dir.join("001_init.sql"), "-- init parity\n").expect("001");
        std::fs::write(mig_dir.join("002_seed.sql"), "-- seed parity\n").expect("002");
        let migrate_sh = scripts_dir.join("migrate.sh");
        let migrate_bytes = b"#!/bin/sh\necho parity\n";
        std::fs::write(&migrate_sh, migrate_bytes).expect("migrate.sh");
        let roles_sql = roles_dir.join("bootstrap_roles.sql");
        std::fs::write(&roles_sql, "-- roles parity\n").expect("roles");

        let expected = load_expected_migrations(&mig_dir).expect("load expected");
        let rust_digest =
            compute_inputs_digest("180006", "0.8.0", &roles_sql, &expected).expect("rust digest");
        let mut migrate_hasher = Sha256::new();
        migrate_hasher.update(migrate_bytes);
        let mut migrate_hash = String::with_capacity(64);
        for byte in migrate_hasher.finalize() {
            let _ = write!(&mut migrate_hash, "{byte:02x}");
        }

        let fake_psql = tmp.0.join("psql");
        let hex_001 = encode_hex_utf8("001_init.sql");
        let hex_002 = encode_hex_utf8("002_seed.sql");
        write_exec(
            &fake_psql,
            &format!(
                "#!/bin/sh\nprintf 'M|momo\\t16384\\t7400000000000000123\\t180006\\t0.8.0\\nH|{hex_001}\\nH|{hex_002}\\n'\n"
            ),
        );

        let status = Command::new(&helper)
            .args(["stamp"])
            .arg(&repo)
            .arg("postgres://momo:pw@127.0.0.1:5432/momo")
            .arg(&out_dir)
            .env("PSQL_BIN", &fake_psql)
            .env("MOMO_AGENT_SEED_MODE", "none")
            .env("MIGRATE_IDEMPOTENCY_CHECK", "1")
            .status()
            .expect("spawn verified-clone.sh");
        assert!(status.success(), "verified-clone.sh stamp failed");

        let stamp =
            std::fs::read_to_string(out_dir.join("verified-clone.stamp")).expect("read stamp");
        assert_eq!(
            stamp.trim(),
            format!("v1 7400000000000000123 16384 {rust_digest} {migrate_hash}"),
            "Rust and shell helper digests must match byte-for-byte"
        );
    }
}
