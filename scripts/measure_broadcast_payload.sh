#!/usr/bin/env bash
# Read-only broadcast outbox payload measurement tool (#7336).
#
# Uses the same owner/superuser Postgres connection as `scripts/oort doctor`
# (`stack.outbox`): MIGRATE_DATABASE_URL (T2 / direct URL) or compose postgres
# superuser (T1). Never uses DATABASE_URL (momo_app, RLS).
#
# Guarantees:
#   * Read-only transaction (`PGOPTIONS=-c default_transaction_read_only=on` AND
#     `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`).
#   * Only counts `kind = 'broadcast'` rows (`agent_job` and other kinds excluded).
#   * Output contains only numbers, UTC dates, status literals, and allowlisted
#     broadcast event type names (everything else folded into `other`).
#   * Zero channel names, zero workspace UUIDs (ordinals 1..N only), zero message
#     bodies, zero message IDs, zero raw error text.
#   * Excludes the oldest day and today (incomplete UTC days) from complete-day
#     totals and displays them separately; prints "표본 없음" with no ratios on
#     an empty broadcast sample.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
if [ -z "${OORT_ROOT:-}" ] || [ ! -f "$OORT_ROOT/scripts/lib/oort_doctor.sh" ]; then
  OORT_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
fi
export OORT_ROOT

# shellcheck source=lib/oort_doctor.sh
# shellcheck disable=SC1091
. "$OORT_ROOT/scripts/lib/oort_doctor.sh"
# shellcheck source=lib/oort_common.sh
# shellcheck disable=SC1091
. "$OORT_ROOT/scripts/lib/oort_common.sh"

ENV_FILE=""
ENV_EXPLICIT=0
TIER_FLAG=""
TODAY_UTC=""
JSON_MODE=0

die() {
  printf '[measure-broadcast-payload] %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  scripts/measure_broadcast_payload.sh [--env FILE] [--tier t1|t2] [--today YYYY-MM-DD] [--json]

Measures stored `outbox` (`kind = 'broadcast'`) payload byte estimates in a
strictly read-only transaction using the same owner connection as
`scripts/oort doctor` (`stack.outbox`).

Connection resolution:
  * If `--env FILE` is given: uses T2 (`MIGRATE_DATABASE_URL`) or T1 compose
    postgres superuser (`docker compose exec -T postgres psql`) matching doctor.
  * Otherwise, if `MIGRATE_DATABASE_URL` is set in the environment: connects
    directly with `psql`. (`DATABASE_URL` is never used because `momo_app` is RLS.)
  * Otherwise, if `infra/rust/local.secrets.env` exists: loads it as `--env`.

Options:
  --env FILE           Self-host env file (default: infra/rust/local.secrets.env when present).
  --tier t1|t2         Explicit deployment tier when env file has no platform stamp.
  --today YYYY-MM-DD   Override UTC "today" boundary (default: Postgres UTC current date).
  --json               Emit machine-readable JSON only.
  -h, --help           Show this help.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --env)
      [ "$#" -ge 2 ] || die "--env 뒤에 파일 경로가 필요해요."
      ENV_FILE="$2"
      ENV_EXPLICIT=1
      shift 2
      ;;
    --tier)
      [ "$#" -ge 2 ] || die "--tier 뒤에 t1 또는 t2 가 필요해요."
      TIER_FLAG="$2"
      shift 2
      ;;
    --today)
      [ "$#" -ge 2 ] || die "--today 뒤에 YYYY-MM-DD 날짜가 필요해요."
      TODAY_UTC="$2"
      shift 2
      ;;
    --json)
      JSON_MODE=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "알 수 없는 인자예요: $1"
      ;;
  esac
done

command -v python3 >/dev/null 2>&1 || die "python3 가 필요해요."

if [ -n "$TODAY_UTC" ]; then
  python3 - "$TODAY_UTC" <<'PY' || die "--today 는 올바른 YYYY-MM-DD 날짜여야 해요: $TODAY_UTC"
import datetime, re, sys
s = sys.argv[1]
if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
    raise SystemExit(1)
datetime.date.fromisoformat(s)
PY
fi

if [ -n "$TIER_FLAG" ]; then
  oort_set_tier_override "$TIER_FLAG"
fi

# BEGIN measure-broadcast-payload-sql
oort_measure_broadcast_payload_sql() {
  cat <<'SQL'
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30s';

WITH
params AS (
  SELECT COALESCE(NULLIF(:'today_utc', '')::date, (now() AT TIME ZONE 'UTC')::date) AS today_utc
),
allowed_types(event_type) AS (
  VALUES
    ('agent.job'),
    ('agent.owner_notified'),
    ('agent.partial'),
    ('agent.status'),
    ('approval.auto_allowed'),
    ('approval.decided'),
    ('approval.requested'),
    ('expression.changed'),
    ('expression.changed.detail'),
    ('followed_unread.updated'),
    ('huddle_ended'),
    ('huddle_participants_changed'),
    ('huddle_started'),
    ('inbox.read_all'),
    ('inbox_item.read'),
    ('member.renamed'),
    ('message.deleted'),
    ('message.edited'),
    ('message.new'),
    ('message.pinned'),
    ('message.unfurl'),
    ('message.unfurl.removed'),
    ('message.unpinned'),
    ('presence'),
    ('reaction.added'),
    ('reaction.removed'),
    ('read_state'),
    ('scheduled_message.updated'),
    ('thread.updated'),
    ('work.control.acked'),
    ('work.control.dispatched'),
    ('work.session.control'),
    ('work.session.ended'),
    ('work.session.idle'),
    ('work.session.observation'),
    ('work.session.observer'),
    ('work.session.orphaned'),
    ('work.session.share_changed'),
    ('work.session.started'),
    ('work_host.registered'),
    ('work_host.revoked'),
    ('work_item.changed'),
    ('work_item.event'),
    ('work_item.handoff_notified')
),
ws_ordinals AS (
  SELECT
    workspace_id,
    DENSE_RANK() OVER (ORDER BY workspace_id)::int AS workspace_ordinal
  FROM (
    SELECT DISTINCT workspace_id
    FROM outbox
    WHERE kind = 'broadcast'
  ) w
),
broadcast_rows AS (
  SELECT
    o.id,
    wo.workspace_ordinal,
    (o.created_at AT TIME ZONE 'UTC')::date AS day_utc,
    CASE
      WHEN at.event_type IS NOT NULL THEN at.event_type
      ELSE 'other'
    END AS event_type,
    o.status::text AS status,
    octet_length(o.payload::text)::bigint AS payload_bytes,
    (o.status = 'done' AND o.last_error = 'no audience') AS is_done_no_publish,
    (o.status = 'done' AND o.attempts >= 2) AS is_done_retried,
    COALESCE(
      (o.payload -> 'data' ->> 'type') = 'message.edited'
      AND (o.payload -> 'data' -> 'payload' -> 'props' -> 'momo.stream' -> 'streaming') = 'true'::jsonb
      AND NULLIF(o.payload -> 'data' -> 'payload' ->> 'id', '') IS NOT NULL,
      false
    ) AS is_stream_edit,
    CASE
      WHEN (o.payload -> 'data' ->> 'type') = 'message.edited'
       AND (o.payload -> 'data' -> 'payload' -> 'props' -> 'momo.stream' -> 'streaming') = 'true'::jsonb
       AND NULLIF(o.payload -> 'data' -> 'payload' ->> 'id', '') IS NOT NULL
      THEN o.payload -> 'data' -> 'payload' ->> 'id'
      ELSE NULL
    END AS stream_message_key
  FROM outbox o
  JOIN ws_ordinals wo ON wo.workspace_id = o.workspace_id
  LEFT JOIN allowed_types at ON at.event_type = (o.payload -> 'data' ->> 'type')
  WHERE o.kind = 'broadcast'
),
bounds AS (
  SELECT
    (SELECT today_utc FROM params) AS today_utc,
    MIN(day_utc) AS oldest_day_utc,
    MAX(day_utc) AS newest_day_utc,
    COUNT(*)::bigint AS total_broadcast_rows,
    COALESCE(SUM(payload_bytes), 0)::bigint AS total_broadcast_bytes
  FROM broadcast_rows
),
classified_rows AS (
  SELECT
    br.*,
    CASE
      WHEN br.day_utc = b.oldest_day_utc AND br.day_utc >= b.today_utc THEN 'oldest_and_today'
      WHEN br.day_utc = b.oldest_day_utc THEN 'oldest'
      WHEN br.day_utc >= b.today_utc THEN 'today'
      ELSE 'complete'
    END AS day_kind
  FROM broadcast_rows br
  CROSS JOIN bounds b
),
complete_window AS (
  SELECT
    CASE
      WHEN b.oldest_day_utc IS NOT NULL AND b.today_utc > b.oldest_day_utc + 1
      THEN (b.oldest_day_utc + 1)::date
      ELSE NULL
    END AS start_utc,
    CASE
      WHEN b.oldest_day_utc IS NOT NULL AND b.today_utc > b.oldest_day_utc + 1
      THEN (b.today_utc - 1)::date
      ELSE NULL
    END AS end_utc,
    CASE
      WHEN b.oldest_day_utc IS NOT NULL AND b.today_utc > b.oldest_day_utc + 1
      THEN (b.today_utc - b.oldest_day_utc - 1)::int
      ELSE 0
    END AS consecutive_complete_days,
    (
      SELECT COUNT(DISTINCT day_utc)::int
      FROM classified_rows
      WHERE day_kind = 'complete'
    ) AS complete_days_with_rows
  FROM bounds b
),
daily_cells AS (
  SELECT
    day_utc,
    day_kind,
    event_type,
    status,
    COUNT(*)::bigint AS rows,
    COALESCE(SUM(payload_bytes), 0)::bigint AS payload_bytes,
    COUNT(*) FILTER (WHERE is_done_no_publish)::bigint AS done_no_publish_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE is_done_no_publish), 0)::bigint AS done_no_publish_bytes,
    COUNT(*) FILTER (WHERE is_done_retried)::bigint AS done_retried_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE is_done_retried), 0)::bigint AS done_retried_bytes
  FROM classified_rows
  GROUP BY day_utc, day_kind, event_type, status
),
complete_totals AS (
  SELECT
    COUNT(*)::bigint AS total_rows,
    COALESCE(SUM(payload_bytes), 0)::bigint AS total_bytes,
    COUNT(*) FILTER (WHERE status = 'done')::bigint AS done_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE status = 'done'), 0)::bigint AS done_bytes,
    COUNT(*) FILTER (WHERE status = 'failed')::bigint AS failed_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE status = 'failed'), 0)::bigint AS failed_bytes,
    COUNT(*) FILTER (WHERE status = 'pending')::bigint AS pending_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE status = 'pending'), 0)::bigint AS pending_bytes,
    COUNT(*) FILTER (WHERE status = 'processing')::bigint AS processing_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE status = 'processing'), 0)::bigint AS processing_bytes,
    COUNT(*) FILTER (WHERE is_done_no_publish)::bigint AS done_no_publish_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE is_done_no_publish), 0)::bigint AS done_no_publish_bytes,
    COUNT(*) FILTER (WHERE is_done_retried)::bigint AS done_retried_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE is_done_retried), 0)::bigint AS done_retried_bytes,
    COUNT(*) FILTER (WHERE event_type = 'message.edited')::bigint AS message_edited_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE event_type = 'message.edited'), 0)::bigint AS message_edited_bytes
  FROM classified_rows
  WHERE day_kind = 'complete'
),
complete_by_type AS (
  SELECT
    event_type,
    COUNT(*)::bigint AS rows,
    COALESCE(SUM(payload_bytes), 0)::bigint AS payload_bytes,
    COUNT(*) FILTER (WHERE is_done_no_publish)::bigint AS done_no_publish_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE is_done_no_publish), 0)::bigint AS done_no_publish_bytes,
    COUNT(*) FILTER (WHERE is_done_retried)::bigint AS done_retried_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE is_done_retried), 0)::bigint AS done_retried_bytes
  FROM classified_rows
  WHERE day_kind = 'complete'
  GROUP BY event_type
),
complete_stream_by_msg AS (
  SELECT
    stream_message_key,
    COUNT(*)::bigint AS frame_count,
    SUM(payload_bytes)::bigint AS bytes_sum
  FROM classified_rows
  WHERE day_kind = 'complete' AND is_stream_edit
  GROUP BY stream_message_key
),
complete_stream_agg AS (
  SELECT
    COUNT(*)::bigint AS messages,
    COALESCE(SUM(frame_count), 0)::bigint AS frames,
    COALESCE(SUM(bytes_sum), 0)::bigint AS bytes,
    COALESCE(MAX(frame_count), 0)::bigint AS max_frames_per_message,
    CASE WHEN COUNT(*) > 0 THEN ROUND(AVG(frame_count)::numeric, 2) ELSE NULL END AS avg_frames_per_message,
    CASE WHEN COUNT(*) > 0 THEN ROUND(AVG(bytes_sum)::numeric, 2) ELSE NULL END AS avg_bytes_per_message
  FROM complete_stream_by_msg
),
partial_day_stream_by_msg AS (
  SELECT
    day_utc,
    day_kind,
    stream_message_key,
    COUNT(*)::bigint AS frame_count,
    SUM(payload_bytes)::bigint AS bytes_sum
  FROM classified_rows
  WHERE day_kind <> 'complete' AND is_stream_edit
  GROUP BY day_utc, day_kind, stream_message_key
),
partial_day_stream_agg AS (
  SELECT
    day_utc,
    day_kind,
    COUNT(*)::bigint AS messages,
    COALESCE(SUM(frame_count), 0)::bigint AS frames,
    COALESCE(SUM(bytes_sum), 0)::bigint AS bytes
  FROM partial_day_stream_by_msg
  GROUP BY day_utc, day_kind
),
partial_days AS (
  SELECT
    cr.day_utc,
    cr.day_kind,
    COUNT(*)::bigint AS rows,
    COALESCE(SUM(cr.payload_bytes), 0)::bigint AS payload_bytes,
    COUNT(*) FILTER (WHERE cr.is_done_no_publish)::bigint AS done_no_publish_rows,
    COALESCE(SUM(cr.payload_bytes) FILTER (WHERE cr.is_done_no_publish), 0)::bigint AS done_no_publish_bytes,
    COUNT(*) FILTER (WHERE cr.is_done_retried)::bigint AS done_retried_rows,
    COALESCE(SUM(cr.payload_bytes) FILTER (WHERE cr.is_done_retried), 0)::bigint AS done_retried_bytes,
    COALESCE(ps.messages, 0)::bigint AS stream_messages,
    COALESCE(ps.frames, 0)::bigint AS stream_frames,
    COALESCE(ps.bytes, 0)::bigint AS stream_bytes
  FROM classified_rows cr
  LEFT JOIN partial_day_stream_agg ps
    ON ps.day_utc = cr.day_utc AND ps.day_kind = cr.day_kind
  WHERE cr.day_kind <> 'complete'
  GROUP BY cr.day_utc, cr.day_kind, ps.messages, ps.frames, ps.bytes
),
workspace_summary AS (
  SELECT
    workspace_ordinal,
    COUNT(*) FILTER (WHERE day_kind = 'complete')::bigint AS complete_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE day_kind = 'complete'), 0)::bigint AS complete_bytes,
    COUNT(*) FILTER (WHERE day_kind <> 'complete')::bigint AS partial_rows,
    COALESCE(SUM(payload_bytes) FILTER (WHERE day_kind <> 'complete'), 0)::bigint AS partial_bytes
  FROM classified_rows
  GROUP BY workspace_ordinal
),
registered_members AS (
  SELECT
    COUNT(*) FILTER (WHERE kind = 'human' AND status = 'active' AND deleted_at IS NULL)::bigint AS humans,
    COUNT(*) FILTER (WHERE kind = 'agent' AND status = 'active' AND deleted_at IS NULL)::bigint AS agents
  FROM member
),
window_members AS (
  SELECT
    COUNT(DISTINCT m.author_member_id) FILTER (WHERE mem.kind = 'human')::bigint AS humans,
    COUNT(DISTINCT m.author_member_id) FILTER (WHERE mem.kind = 'agent')::bigint AS agents
  FROM bounds b
  JOIN message m
    ON b.oldest_day_utc IS NOT NULL
   AND b.today_utc > b.oldest_day_utc + 1
   AND (m.created_at AT TIME ZONE 'UTC')::date > b.oldest_day_utc
   AND (m.created_at AT TIME ZONE 'UTC')::date < b.today_utc
  JOIN member mem ON mem.id = m.author_member_id
)
SELECT jsonb_build_object(
  'sample_status',
    CASE
      WHEN b.total_broadcast_rows = 0 THEN 'empty'
      WHEN ct.total_rows = 0 THEN 'partial_only'
      ELSE 'ok'
    END,
  'today_utc', to_char(b.today_utc, 'YYYY-MM-DD'),
  'oldest_day_utc', CASE WHEN b.oldest_day_utc IS NOT NULL THEN to_char(b.oldest_day_utc, 'YYYY-MM-DD') ELSE NULL END,
  'newest_day_utc', CASE WHEN b.newest_day_utc IS NOT NULL THEN to_char(b.newest_day_utc, 'YYYY-MM-DD') ELSE NULL END,
  'total_broadcast_rows', b.total_broadcast_rows,
  'total_broadcast_bytes', b.total_broadcast_bytes,
  'complete_window', jsonb_build_object(
    'start_utc', CASE WHEN cw.start_utc IS NOT NULL THEN to_char(cw.start_utc, 'YYYY-MM-DD') ELSE NULL END,
    'end_utc', CASE WHEN cw.end_utc IS NOT NULL THEN to_char(cw.end_utc, 'YYYY-MM-DD') ELSE NULL END,
    'consecutive_complete_days', cw.consecutive_complete_days,
    'complete_days_with_rows', cw.complete_days_with_rows,
    'meets_7d_minimum', (cw.consecutive_complete_days >= 7)
  ),
  'members', jsonb_build_object(
    'registered_active_humans', rm.humans,
    'registered_active_agents', rm.agents,
    'window_active_humans', wm.humans,
    'window_active_agents', wm.agents
  ),
  'complete_summary', jsonb_build_object(
    'total_rows', ct.total_rows,
    'total_bytes', ct.total_bytes,
    'by_status', jsonb_build_object(
      'done', jsonb_build_object('rows', ct.done_rows, 'payload_bytes', ct.done_bytes),
      'failed', jsonb_build_object('rows', ct.failed_rows, 'payload_bytes', ct.failed_bytes),
      'pending', jsonb_build_object('rows', ct.pending_rows, 'payload_bytes', ct.pending_bytes),
      'processing', jsonb_build_object('rows', ct.processing_rows, 'payload_bytes', ct.processing_bytes)
    ),
    'done_no_publish', jsonb_build_object(
      'rows', ct.done_no_publish_rows,
      'payload_bytes', ct.done_no_publish_bytes
    ),
    'done_retried', jsonb_build_object(
      'rows', ct.done_retried_rows,
      'payload_bytes', ct.done_retried_bytes
    ),
    'message_edited_total', jsonb_build_object(
      'rows', ct.message_edited_rows,
      'payload_bytes', ct.message_edited_bytes
    ),
    'streaming_edits', jsonb_build_object(
      'messages', cs.messages,
      'frames', cs.frames,
      'bytes', cs.bytes,
      'max_frames_per_message', cs.max_frames_per_message,
      'avg_frames_per_message', cs.avg_frames_per_message,
      'avg_bytes_per_message', cs.avg_bytes_per_message,
      'ratio_of_broadcast',
        CASE WHEN ct.total_bytes > 0 THEN ROUND(cs.bytes::numeric / ct.total_bytes::numeric, 6) ELSE NULL END,
      'pct_of_broadcast',
        CASE WHEN ct.total_bytes > 0 THEN ROUND(cs.bytes::numeric * 100.0 / ct.total_bytes::numeric, 2) ELSE NULL END,
      'ratio_of_message_edited',
        CASE WHEN ct.message_edited_bytes > 0 THEN ROUND(cs.bytes::numeric / ct.message_edited_bytes::numeric, 6) ELSE NULL END,
      'pct_of_message_edited',
        CASE WHEN ct.message_edited_bytes > 0 THEN ROUND(cs.bytes::numeric * 100.0 / ct.message_edited_bytes::numeric, 2) ELSE NULL END
    ),
    'by_event_type', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'event_type', event_type,
          'rows', rows,
          'payload_bytes', payload_bytes,
          'done_no_publish_rows', done_no_publish_rows,
          'done_no_publish_bytes', done_no_publish_bytes,
          'done_retried_rows', done_retried_rows,
          'done_retried_bytes', done_retried_bytes
        )
        ORDER BY event_type
      )
      FROM complete_by_type
    ), '[]'::jsonb)
  ),
  'partial_days', COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'day_utc', to_char(day_utc, 'YYYY-MM-DD'),
        'day_kind', day_kind,
        'rows', rows,
        'payload_bytes', payload_bytes,
        'done_no_publish_rows', done_no_publish_rows,
        'done_no_publish_bytes', done_no_publish_bytes,
        'done_retried_rows', done_retried_rows,
        'done_retried_bytes', done_retried_bytes,
        'stream_messages', stream_messages,
        'stream_frames', stream_frames,
        'stream_bytes', stream_bytes
      )
      ORDER BY day_utc
    )
    FROM partial_days
  ), '[]'::jsonb),
  'daily_cells', COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'day_utc', to_char(day_utc, 'YYYY-MM-DD'),
        'day_kind', day_kind,
        'event_type', event_type,
        'status', status,
        'rows', rows,
        'payload_bytes', payload_bytes,
        'done_no_publish_rows', done_no_publish_rows,
        'done_no_publish_bytes', done_no_publish_bytes,
        'done_retried_rows', done_retried_rows,
        'done_retried_bytes', done_retried_bytes
      )
      ORDER BY day_utc, event_type, status
    )
    FROM daily_cells
  ), '[]'::jsonb),
  'workspaces', COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'workspace_ordinal', workspace_ordinal,
        'complete_rows', complete_rows,
        'complete_bytes', complete_bytes,
        'partial_rows', partial_rows,
        'partial_bytes', partial_bytes
      )
      ORDER BY workspace_ordinal
    )
    FROM workspace_summary
  ), '[]'::jsonb)
)::text
FROM bounds b
CROSS JOIN complete_window cw
CROSS JOIN complete_totals ct
CROSS JOIN complete_stream_agg cs
CROSS JOIN registered_members rm
CROSS JOIN window_members wm;

COMMIT;
SQL
}
# END measure-broadcast-payload-sql

cleanup_env() {
  oort_release_env
}
trap cleanup_env EXIT INT TERM

run_readonly_sql_url() {
  local url="$1" bin sqlf errf out rc pgopts
  bin="$(momo_pg_client_bin psql)" || return 1
  pgopts="${PGOPTIONS:+${PGOPTIONS} }-c default_transaction_read_only=on"
  sqlf="$(mktemp "${TMPDIR:-/tmp}/oort-payload-sql.XXXXXX")"
  errf="$(mktemp "${TMPDIR:-/tmp}/oort-payload-measure.XXXXXX")"
  oort_measure_broadcast_payload_sql >"$sqlf"
  set +e
  out="$(PGOPTIONS="$pgopts" "$bin" "$url" -At -q --no-psqlrc -v ON_ERROR_STOP=1 -v "today_utc=$TODAY_UTC" -f - <"$sqlf" 2>"$errf")"
  rc=$?
  set -e
  rm -f "$sqlf"
  if [ -s "$errf" ]; then
    momo_pg_mask_url_text "$(cat "$errf")" >&2
    printf '\n' >&2
  fi
  rm -f "$errf"
  if [ "$rc" -ne 0 ]; then
    return "$rc"
  fi
  printf '%s\n' "$out" | tr -d '\r' | awk 'NF { line = $0 } END { if (line != "") print line }'
}

run_readonly_sql_compose() {
  local project="$1" pg_user="$2" pg_db="$3" sqlf errf out rc
  command -v docker >/dev/null 2>&1 || die "T1 compose 실행에는 docker 가 필요해요."
  sqlf="$(mktemp "${TMPDIR:-/tmp}/oort-payload-sql-compose.XXXXXX")"
  errf="$(mktemp "${TMPDIR:-/tmp}/oort-payload-measure-compose.XXXXXX")"
  oort_measure_broadcast_payload_sql >"$sqlf"
  set +e
  out="$(docker compose -p "$project" exec -T \
    -e PGOPTIONS="-c default_transaction_read_only=on" \
    postgres psql -U "$pg_user" -d "$pg_db" -At -q --no-psqlrc -v ON_ERROR_STOP=1 -v "today_utc=$TODAY_UTC" -f - <"$sqlf" 2>"$errf")"
  rc=$?
  set -e
  rm -f "$sqlf"
  if [ -s "$errf" ]; then
    momo_pg_mask_url_text "$(cat "$errf")" >&2
    printf '\n' >&2
  fi
  rm -f "$errf"
  if [ "$rc" -ne 0 ]; then
    return "$rc"
  fi
  printf '%s\n' "$out" | tr -d '\r' | awk 'NF { line = $0 } END { if (line != "") print line }'
}

RAW_JSON=""
if [ "$ENV_EXPLICIT" -eq 1 ]; then
  oort_prepare_env "$ENV_FILE"
  TIER="$(oort_tier)"
  if [ "$TIER" = "t2" ]; then
    URL="$(oort_migrate_database_url)"
    RAW_JSON="$(run_readonly_sql_url "$URL")" || die "MIGRATE_DATABASE_URL 읽기 전용 질의가 실패했어요."
  else
    PROJECT="$(oort_project_name)"
    PG_USER="$(oort_doctor_get POSTGRES_USER)"
    PG_DB="$(oort_doctor_get POSTGRES_DB)"
    [ -n "$PG_USER" ] || PG_USER=momo
    [ -n "$PG_DB" ] || PG_DB=momo
    RAW_JSON="$(run_readonly_sql_compose "$PROJECT" "$PG_USER" "$PG_DB")" || die "compose postgres 읽기 전용 질의가 실패했어요."
  fi
elif [ -n "${MIGRATE_DATABASE_URL:-}" ] && [ "${TIER_FLAG:-}" != "t1" ]; then
  RAW_JSON="$(run_readonly_sql_url "$MIGRATE_DATABASE_URL")" || die "MIGRATE_DATABASE_URL 읽기 전용 질의가 실패했어요."
elif [ -f "$OORT_ROOT/infra/rust/local.secrets.env" ]; then
  oort_prepare_env "$OORT_ROOT/infra/rust/local.secrets.env"
  TIER="$(oort_tier)"
  if [ "$TIER" = "t2" ]; then
    URL="$(oort_migrate_database_url)"
    RAW_JSON="$(run_readonly_sql_url "$URL")" || die "MIGRATE_DATABASE_URL 읽기 전용 질의가 실패했어요."
  else
    PROJECT="$(oort_project_name)"
    PG_USER="$(oort_doctor_get POSTGRES_USER)"
    PG_DB="$(oort_doctor_get POSTGRES_DB)"
    [ -n "$PG_USER" ] || PG_USER=momo
    [ -n "$PG_DB" ] || PG_DB=momo
    RAW_JSON="$(run_readonly_sql_compose "$PROJECT" "$PG_USER" "$PG_DB")" || die "compose postgres 읽기 전용 질의가 실패했어요."
  fi
else
  if [ -n "${DATABASE_URL:-}" ]; then
    die "MIGRATE_DATABASE_URL (소유자 연결)이 필요해요. DATABASE_URL(momo_app, RLS)로 조회하지 않아요."
  fi
  die "MIGRATE_DATABASE_URL 또는 --env FILE (doctor의 stack.outbox와 같은 소유자 연결)이 필요해요."
fi

[ -n "$RAW_JSON" ] || die "읽기 전용 질의 결과가 비어 있어요."

python3 - "$JSON_MODE" <<'PY' "$RAW_JSON"
import json
import sys

json_mode = sys.argv[1] == "1"
raw_json = sys.argv[2]

ALLOWED_EVENT_TYPES = {
    "agent.job",
    "agent.owner_notified",
    "agent.partial",
    "agent.status",
    "approval.auto_allowed",
    "approval.decided",
    "approval.requested",
    "expression.changed",
    "expression.changed.detail",
    "followed_unread.updated",
    "huddle_ended",
    "huddle_participants_changed",
    "huddle_started",
    "inbox.read_all",
    "inbox_item.read",
    "member.renamed",
    "message.deleted",
    "message.edited",
    "message.new",
    "message.pinned",
    "message.unfurl",
    "message.unfurl.removed",
    "message.unpinned",
    "presence",
    "reaction.added",
    "reaction.removed",
    "read_state",
    "scheduled_message.updated",
    "thread.updated",
    "work.control.acked",
    "work.control.dispatched",
    "work.session.control",
    "work.session.ended",
    "work.session.idle",
    "work.session.observation",
    "work.session.observer",
    "work.session.orphaned",
    "work.session.share_changed",
    "work.session.started",
    "work_host.registered",
    "work_host.revoked",
    "work_item.changed",
    "work_item.event",
    "work_item.handoff_notified",
    "other",
}
ALLOWED_STATUSES = {"done", "failed", "pending", "processing"}
ALLOWED_DAY_KINDS = {"complete", "oldest", "today", "oldest_and_today"}
ALLOWED_SAMPLE_STATUSES = {"empty", "partial_only", "ok"}

data = json.loads(raw_json)

# Defense-in-depth allowlist guard before printing anything.
if data.get("sample_status") not in ALLOWED_SAMPLE_STATUSES:
    raise SystemExit("unexpected sample_status")
for row in data.get("daily_cells") or []:
    if row.get("event_type") not in ALLOWED_EVENT_TYPES:
        row["event_type"] = "other"
    if row.get("status") not in ALLOWED_STATUSES:
        raise SystemExit("unexpected outbox status")
    if row.get("day_kind") not in ALLOWED_DAY_KINDS:
        raise SystemExit("unexpected day_kind")
for row in (data.get("complete_summary") or {}).get("by_event_type") or []:
    if row.get("event_type") not in ALLOWED_EVENT_TYPES:
        row["event_type"] = "other"
for row in data.get("partial_days") or []:
    if row.get("day_kind") not in ALLOWED_DAY_KINDS:
        raise SystemExit("unexpected partial day_kind")

if json_mode:
    print(json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True))
    raise SystemExit(0)

status = data["sample_status"]
cw = data["complete_window"]
members = data["members"]
cs = data["complete_summary"]
se = cs["streaming_edits"]

print("== 저장된 방송 payload 추정량 (outbox kind='broadcast', 읽기 전용) ==")
print(f"기준일(UTC 오늘): {data['today_utc']}")
if status == "empty":
    print("표본 상태: 표본 없음 (kind='broadcast' 행 0건 — 비율 미계산)")
    print(
        f"등록 활성 멤버: 사람={members['registered_active_humans']}명, "
        f"에이전트={members['registered_active_agents']}명"
    )
    raise SystemExit(0)

print(
    f"관측 전체 범위(UTC): {data['oldest_day_utc']} .. {data['newest_day_utc']} "
    f"(방송 총 {data['total_broadcast_rows']}건, {data['total_broadcast_bytes']} bytes)"
)
if cw["consecutive_complete_days"] > 0:
    qual = "충족(>=7일)" if cw["meets_7d_minimum"] else "부족(<7일)"
    print(
        f"온전한 날 구간(UTC, 가장 오래된 날·오늘 제외): {cw['start_utc']} .. {cw['end_utc']} "
        f"(연속 {cw['consecutive_complete_days']}일, 행 있는 날 {cw['complete_days_with_rows']}일, 7일 기준 {qual})"
    )
else:
    print("온전한 날 구간(UTC, 가장 오래된 날·오늘 제외): 0일 (불완전한 날만 존재 — 온전한 날 비율 미계산)")

print(
    f"활성 멤버: 등록 활성 사람={members['registered_active_humans']} / 에이전트={members['registered_active_agents']}, "
    f"온전한 날 발신 사람={members['window_active_humans']} / 에이전트={members['window_active_agents']}"
)

print("")
print("-- 온전한 날 합계 (불완전한 날 제외) --")
if status == "partial_only":
    print("표본 없음 (온전한 날 행 0건 — 비율 미계산)")
else:
    by_s = cs["by_status"]
    print(f"방송 합계: rows={cs['total_rows']} bytes={cs['total_bytes']}")
    for st in ("done", "failed", "pending", "processing"):
        print(f"  status={st}: rows={by_s[st]['rows']} bytes={by_s[st]['payload_bytes']}")
    print(
        f"  done_no_publish(last_error='no audience'): "
        f"rows={cs['done_no_publish']['rows']} bytes={cs['done_no_publish']['payload_bytes']}"
    )
    print(
        f"  done_retried(attempts>=2): "
        f"rows={cs['done_retried']['rows']} bytes={cs['done_retried']['payload_bytes']}"
    )
    pct_all = f"{se['pct_of_broadcast']}%" if se["pct_of_broadcast"] is not None else "n/a"
    pct_ed = f"{se['pct_of_message_edited']}%" if se["pct_of_message_edited"] is not None else "n/a"
    print(
        f"스트리밍 수정(message.edited + momo.stream.streaming=true): "
        f"messages={se['messages']} frames={se['frames']} bytes={se['bytes']} "
        f"broadcast_share={pct_all} edited_share={pct_ed}"
    )
    print("이벤트 종류별(온전한 날):")
    for row in cs["by_event_type"]:
        print(
            f"  {row['event_type']}\trows={row['rows']}\tbytes={row['payload_bytes']}"
            f"\tdone_no_publish={row['done_no_publish_rows']}/{row['done_no_publish_bytes']}B"
            f"\tdone_retried={row['done_retried_rows']}/{row['done_retried_bytes']}B"
        )

print("")
print("-- 불완전한 날 (가장 오래된 날 · 오늘, 온전한 날 합계에서 제외) --")
if not data["partial_days"]:
    print("  (없음)")
else:
    for row in data["partial_days"]:
        print(
            f"  {row['day_utc']} ({row['day_kind']}): rows={row['rows']} bytes={row['payload_bytes']} "
            f"done_no_publish={row['done_no_publish_rows']}/{row['done_no_publish_bytes']}B "
            f"done_retried={row['done_retried_rows']}/{row['done_retried_bytes']}B "
            f"stream_edits={row['stream_messages']}msg/{row['stream_frames']}f/{row['stream_bytes']}B"
        )

print("")
print("-- 워크스페이스별 순번 요약 (UUID 미출력) --")
for ws in data["workspaces"]:
    print(
        f"  ws-{ws['workspace_ordinal']}: complete={ws['complete_rows']}/{ws['complete_bytes']}B "
        f"partial={ws['partial_rows']}/{ws['partial_bytes']}B"
    )

print("")
print("-- 날짜 × 이벤트 종류 × 상태 상세 --")
for row in data["daily_cells"]:
    print(
        f"  {row['day_utc']}\t{row['day_kind']}\t{row['event_type']}\t{row['status']}"
        f"\trows={row['rows']}\tbytes={row['payload_bytes']}"
        f"\tdone_no_publish={row['done_no_publish_rows']}/{row['done_no_publish_bytes']}B"
        f"\tdone_retried={row['done_retried_rows']}/{row['done_retried_bytes']}B"
    )
PY
