#!/usr/bin/env sh
# Reject duplicate numeric prefixes such as 037_one.sql + 037_two.sql before
# psql sees either file. Numeric normalization also catches 37 vs 037.
#
# Usage:
#   check_migration_numbers.sh [DIR]               duplicate check only (no git)
#   check_migration_numbers.sh --base REF [DIR]    duplicate check, then compare
#                                                  DIR on disk with REF
#   check_migration_numbers.sh --contiguous [--base REF] [DIR]
#                                                  also require every number
#                                                  from 001 to the largest,
#                                                  except the ones listed in
#                                                  DIR/skipped_numbers.txt
# Flags go before DIR; anything after DIR is rejected (exit 2).
#
# Where each form runs (#6835): a PR tree may hold a gap above the published
# floor (a lower number still open in another PR), so a PR is checked with
# --base REF only. A track or main tree is checked with --contiguous, and the
# integrator's landing gate checks the merged tree with --base REF --contiguous
# and closes a gap with scripts/migration_number.sh move before landing. The
# plain form stays duplicate-only because scripts/migrate.sh runs it on every
# tree it applies, PR trees included.
#
# skipped_numbers.txt (#8187): a landed migration is never renamed, so a gap that
# landed below it can no longer be closed. Such a number is listed there, one
# "NNN reason" per line. A listed number that has a file, repeats, has no
# reason or is not below the largest number is red, so the list cannot hide a
# file that was dropped later and cannot reserve numbers ahead.
#
# --base REF (#6810): every migration file REF has under the same path must
# still be on disk with the same name and the same bytes, and every file REF
# does not have must carry a number above REF's largest. The runner tracks the
# full filename (schema_migrations.version), so a rename re-applies and a
# deletion silently drops DDL a fresh database would have had; a late, smaller
# number would apply on fresh databases in a different order than on databases
# that already ran REF's files. REF is compared at its tip, not at a merge base,
# so the tree under DIR is expected to contain REF (merge REF first).
# A REF that cannot be resolved, a DIR outside a git work tree, or a REF with no
# migrations under that path fails: this mode never skips.
set -eu

BASE_REF=
CONTIGUOUS=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --base)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "[migration-numbers] FAIL: --base needs a git ref (e.g. --base origin/track/engine)" >&2
        exit 2
      fi
      BASE_REF=$2
      shift 2
      ;;
    --base=*)
      BASE_REF=${1#--base=}
      if [ -z "$BASE_REF" ]; then
        echo "[migration-numbers] FAIL: --base needs a git ref (e.g. --base origin/track/engine)" >&2
        exit 2
      fi
      shift
      ;;
    --contiguous)
      CONTIGUOUS=1
      shift
      ;;
    *)
      break
      ;;
  esac
done

MIGRATIONS_DIR=${1:-server/Migrations}
if [ "$#" -gt 1 ]; then
  echo "[migration-numbers] FAIL: unexpected argument after DIR: $2 (flags go before DIR)" >&2
  exit 2
fi
if [ ! -d "$MIGRATIONS_DIR" ]; then
  echo "[migration-numbers] migrations directory unavailable: $MIGRATIONS_DIR" >&2
  exit 1
fi

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/momo-migration-numbers.XXXXXX")
cleanup() { rm -rf "$TMP_ROOT"; }
trap cleanup EXIT INT TERM

found=0
for file in "$MIGRATIONS_DIR"/*.sql; do
  [ -e "$file" ] || continue
  found=1
  name=$(basename "$file")
  prefix=${name%%_*}
  case "$name" in
    [0-9]*_*.sql) ;;
    *)
      echo "[migration-numbers] invalid migration filename (expected NNN_name.sql): $name" >&2
      exit 1
      ;;
  esac
  case "$prefix" in
    ''|*[!0-9]*)
      echo "[migration-numbers] invalid numeric prefix: $name" >&2
      exit 1
      ;;
  esac
  normalized=$(awk -v value="$prefix" 'BEGIN { printf "%.0f", value + 0 }')
  printf '%s\t%s\n' "$normalized" "$name" >>"$TMP_ROOT/numbers"
done

if [ "$found" -eq 0 ]; then
  echo "[migration-numbers] no .sql migrations found in $MIGRATIONS_DIR" >&2
  exit 1
fi

cut -f1 "$TMP_ROOT/numbers" | LANG=C sort | uniq -d >"$TMP_ROOT/duplicates"
if [ -s "$TMP_ROOT/duplicates" ]; then
  echo "[migration-numbers] FAIL: duplicate migration number prefix:" >&2
  while IFS= read -r duplicate; do
    awk -F '\t' -v number="$duplicate" '$1 == number { print "  - " $2 }' "$TMP_ROOT/numbers" >&2
  done <"$TMP_ROOT/duplicates"
  exit 1
fi

count=$(wc -l <"$TMP_ROOT/numbers" | tr -d '[:space:]')
echo "[migration-numbers] PASS: $count migration files have unique numeric prefixes"

if [ "$CONTIGUOUS" -eq 1 ]; then
  # Numbers are unique here, so 001..max with no gap means exactly max files.
  cut -f1 "$TMP_ROOT/numbers" | LANG=C sort -n >"$TMP_ROOT/sorted_numbers"
  max_number=$(tail -n 1 "$TMP_ROOT/sorted_numbers")
  missing=$(awk 'BEGIN { expected = 1 }
    $1 < 1 { next }
    { while (expected < $1) { printf "%03d ", expected; expected++ } expected = $1 + 1 }' \
    "$TMP_ROOT/sorted_numbers")
  below=$(awk '$1 < 1 { printf "%03d ", $1 }' "$TMP_ROOT/sorted_numbers")
  skipped=
  skip_file="$MIGRATIONS_DIR/skipped_numbers.txt"
  if [ -f "$skip_file" ]; then
    skip_problems=$(awk -v max="$max_number" '
      NR == FNR { on_disk[$1 + 0] = 1; next }
      /^[[:space:]]*(#|$)/ { next }
      $1 !~ /^[0-9][0-9][0-9]$/ || NF < 2 { print "malformed line (expected NNN reason): " $0; next }
      seen[$1 + 0]++ { print "listed twice: " $1; next }
      ($1 + 0) in on_disk { print "listed but has a file: " $1; next }
      ($1 + 0) >= max + 0 { print "listed above the largest migration: " $1 }
    ' "$TMP_ROOT/sorted_numbers" "$skip_file")
    if [ -n "$skip_problems" ]; then
      echo "[migration-numbers] FAIL: skipped_numbers.txt:" >&2
      printf '%s\n' "$skip_problems" | sed 's/^/  - /' >&2
      exit 1
    fi
    awk '/^[[:space:]]*(#|$)/ { next } { print $1 }' "$skip_file" >"$TMP_ROOT/skipped"
    skipped=$(tr '\n' ' ' <"$TMP_ROOT/skipped")
    kept=
    for number in $missing; do
      grep -Fxq -- "$number" "$TMP_ROOT/skipped" || kept="$kept$number "
    done
    missing=$kept
  fi
  if [ -n "$missing" ] || [ -n "$below" ]; then
    max_label=$(printf '%03d' "$max_number")
    echo "[migration-numbers] FAIL: not contiguous from 001 to $max_label:" >&2
    [ -z "$missing" ] || echo "  - missing: ${missing% }" >&2
    [ -z "$below" ] || echo "  - below 001: ${below% }" >&2
    echo "  hint: close the gap before landing: scripts/migration_number.sh move <higher> <missing>" >&2
    exit 1
  fi
  echo "[migration-numbers] PASS: contiguous from 001 to $(printf '%03d' "$max_number")"
  [ -z "$skipped" ] || echo "[migration-numbers] skipped on record: ${skipped% }"
fi

if [ -z "$BASE_REF" ]; then
  exit 0
fi

# ---- --base REF ------------------------------------------------------------
if ! command -v git >/dev/null 2>&1; then
  echo "[migration-numbers] FAIL: --base needs git on PATH" >&2
  exit 1
fi
if ! top=$(git -C "$MIGRATIONS_DIR" rev-parse --show-toplevel 2>/dev/null) || [ -z "$top" ]; then
  echo "[migration-numbers] FAIL: --base: $MIGRATIONS_DIR is not inside a git work tree" >&2
  exit 1
fi
rel=$(git -C "$MIGRATIONS_DIR" rev-parse --show-prefix)
if ! base_commit=$(git -C "$MIGRATIONS_DIR" rev-parse --verify --quiet "$BASE_REF^{commit}"); then
  echo "[migration-numbers] FAIL: base ref not found: $BASE_REF (fetch it first; --base never skips)" >&2
  exit 1
fi
if ! git -C "$top" -c core.quotePath=false ls-tree "$base_commit:$rel" >"$TMP_ROOT/base_tree" 2>/dev/null; then
  echo "[migration-numbers] FAIL: base ref $BASE_REF has no directory $rel" >&2
  exit 1
fi

# "<mode> <type> <oid>\t<name>" -> "<oid>\t<name>" for .sql blobs only.
awk -F '\t' '{ split($1, meta, " "); if (meta[2] == "blob") print meta[3] "\t" $2 }' \
  "$TMP_ROOT/base_tree" | awk -F '\t' '$2 ~ /\.sql"?$/' >"$TMP_ROOT/base_blobs"
if [ ! -s "$TMP_ROOT/base_blobs" ]; then
  echo "[migration-numbers] FAIL: base ref $BASE_REF has no .sql migrations under $rel" >&2
  exit 1
fi

: >"$TMP_ROOT/problems"
: >"$TMP_ROOT/base_names"
: >"$TMP_ROOT/base_numbers"
base_max=-1
base_count=0
while IFS="$(printf '\t')" read -r base_oid base_name; do
  case "$base_name" in
    [0-9]*_*.sql) ;;
    *)
      echo "[migration-numbers] FAIL: base ref $BASE_REF holds an unexpected migration filename: $base_name" >&2
      exit 1
      ;;
  esac
  base_prefix=${base_name%%_*}
  case "$base_prefix" in
    ''|*[!0-9]*)
      echo "[migration-numbers] FAIL: base ref $BASE_REF holds an invalid numeric prefix: $base_name" >&2
      exit 1
      ;;
  esac
  base_number=$(awk -v value="$base_prefix" 'BEGIN { printf "%.0f", value + 0 }')
  printf '%s\n' "$base_name" >>"$TMP_ROOT/base_names"
  printf '%s\n' "$base_number" >>"$TMP_ROOT/base_numbers"
  base_count=$((base_count + 1))
  if [ "$base_number" -gt "$base_max" ]; then
    base_max=$base_number
  fi

  if [ ! -f "$MIGRATIONS_DIR/$base_name" ]; then
    successor=$(awk -F '\t' -v number="$base_number" '$1 == number { print $2 }' "$TMP_ROOT/numbers")
    if [ -n "$successor" ]; then
      printf 'base migration renamed: %s -> %s\n' "$base_name" "$successor" >>"$TMP_ROOT/problems"
    else
      printf 'base migration deleted: %s\n' "$base_name" >>"$TMP_ROOT/problems"
    fi
    continue
  fi
  disk_oid=$(git -C "$MIGRATIONS_DIR" hash-object -- "$base_name")
  if [ "$disk_oid" != "$base_oid" ]; then
    printf 'base migration content changed: %s\n' "$base_name" >>"$TMP_ROOT/problems"
  fi
done <"$TMP_ROOT/base_blobs"

new_count=0
while IFS="$(printf '\t')" read -r disk_number disk_name; do
  if grep -Fxq -- "$disk_name" "$TMP_ROOT/base_names"; then
    continue
  fi
  new_count=$((new_count + 1))
  if grep -Fxq -- "$disk_number" "$TMP_ROOT/base_numbers"; then
    # Same number as a base file under another name: reported as a rename above.
    continue
  fi
  if [ "$disk_number" -le "$base_max" ]; then
    printf 'new migration number not above base max %s: %s\n' "$base_max" "$disk_name" >>"$TMP_ROOT/problems"
  fi
done <"$TMP_ROOT/numbers"

base_short=$(printf '%.12s' "$base_commit")
if [ -s "$TMP_ROOT/problems" ]; then
  echo "[migration-numbers] FAIL: migrations differ from base $BASE_REF ($base_short):" >&2
  while IFS= read -r problem; do
    echo "  - $problem" >&2
  done <"$TMP_ROOT/problems"
  if ! git -C "$MIGRATIONS_DIR" merge-base --is-ancestor "$base_commit" HEAD 2>/dev/null; then
    echo "  hint: $BASE_REF is not an ancestor of HEAD; a file that landed on $BASE_REF after this branch forked reads as deleted or renamed here — merge $BASE_REF first, then renumber" >&2
  fi
  exit 1
fi
echo "[migration-numbers] PASS: base $BASE_REF ($base_short): $base_count base files unchanged, $new_count new file(s) above $base_max"
