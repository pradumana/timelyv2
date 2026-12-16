#!/usr/bin/env zsh
# =============================================================================
# Timely v2 — provisioning deploy (Supabase-driven), CLI-only.
#
# Verified against: Supabase CLI 3.6.0
#
# Usage:
#   ./scripts/deploy.sh            # provision Supabase + build + save secrets
#   ./scripts/deploy.sh --check    # preflight: verify tools + login only
#   HOST_URL=https://<host> ./scripts/deploy.sh
#                                  # additionally health-check a live API host
#                                  # and write app/.env pointing at it
#
# Hosting note — why there is no deploy step for a specific host:
#   The API is ASP.NET Core with two long-running BackgroundService workers
#   (DayRollupWorker, PushWorker). It ships as a Docker image via
#   infra/api.Dockerfile (build context = repo root) and runs on any
#   Docker-capable host. Run this script to provision the database and
#   secrets, then point your chosen host at backend/src/Timely.Api/.env.
# =============================================================================

set -euo pipefail

STEP="preflight"
trap 'echo "\033[0;31m✖ deploy.sh failed during: ${STEP}\033[0m"; echo "Re-run with: bash -x scripts/deploy.sh"' ERR

SCRIPT_DIR="${0:a:h}"
ROOT_DIR="${SCRIPT_DIR}/.."
BACKEND_DIR="${ROOT_DIR}/backend"
API_DIR="${BACKEND_DIR}/src/Timely.Api"
SCHEMA_FILE="${BACKEND_DIR}/db/schema.sql"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; RESET='\033[0m'
info()    { echo "${CYAN}▶ $*${RESET}"; }
success() { echo "${GREEN}✔ $*${RESET}"; }
warn()    { echo "${YELLOW}⚠ $*${RESET}"; }
die()     { echo "${RED}✖ $*${RESET}"; exit 1; }
ask()     { echo -n "${BOLD}? $1: ${RESET}"; }
hr()      { echo "${CYAN}────────────────────────────────────────────────────────${RESET}"; }

# ── 0. Preflight ─────────────────────────────────────────────────────────────
hr; info "STEP 0 — Preflight"

command -v jq      >/dev/null 2>&1 || die "jq missing: brew install jq"
command -v supabase >/dev/null 2>&1 || die "supabase CLI missing: brew install supabase/tap/supabase"
command -v dotnet  >/dev/null 2>&1 || die ".NET SDK missing: https://dotnet.microsoft.com/download"
[[ -f "$SCHEMA_FILE" ]] || die "schema not found: $SCHEMA_FILE"
[[ -f "${ROOT_DIR}/infra/api.Dockerfile" ]] || die "Dockerfile missing: infra/api.Dockerfile"
success "All tools present"

SUPA_LOGGED_IN=0
supabase whoami >/dev/null 2>&1 && SUPA_LOGGED_IN=1 || true
(( SUPA_LOGGED_IN )) && success "Supabase: logged in" || warn "Supabase: LOGGED OUT"

if [[ "${1:-}" == "--check" ]]; then
  (( SUPA_LOGGED_IN )) || printf '\nRun: supabase login\nThen re-run ./scripts/deploy.sh\n'
  exit 0
fi

if (( ! SUPA_LOGGED_IN )); then
  info "Supabase login (opens browser)…"
  supabase login
fi

# ── 1. Supabase project ─────────────────────────────────────────────────────
hr; info "STEP 1 — Supabase project (create or link)"
STEP="supabase project"

echo "Your organizations:"
supabase orgs list

# An empty org list makes `projects create` fail; create one on the spot.
if [[ -z "$(supabase orgs list 2>/dev/null | sed -n '4,$p' | grep -E '[a-z0-9]{8,}' || true)" ]]; then
  warn "No organizations exist on this Supabase account yet."
  ask "Create one now — enter an organization name (e.g. timely)"; read -r NEW_ORG_NAME
  supabase orgs create "$NEW_ORG_NAME"
  supabase orgs list
fi

ask "Organization ID (copy from above)"; read -r SUPA_ORG_ID
echo "Existing projects in this org may exist; creating a fresh one is fine."
ask "Action — 1) create new project  2) link existing"; read -r SUPA_CHOICE

if [[ "$SUPA_CHOICE" == "1" ]]; then
  ask "New project name (e.g. timely-prod)"; read -r SUPA_PROJECT_NAME
  ask "DB region — ap-south-1 / ap-southeast-1 / us-east-1 …"; read -r SUPA_REGION
  ask "DB password (min 12 chars — SAVE IT)"; read -rs SUPA_DB_PASS; echo ""

  info "Creating project (takes ~30s)…"
  CREATE_OUT=$(supabase projects create "$SUPA_PROJECT_NAME" \
      --org-id "$SUPA_ORG_ID" \
      --db-password "$SUPA_DB_PASS" \
      --region "$SUPA_REGION" 2>&1 || true)

  # Parse the ref reliably: `projects list --output json` is machine-readable;
  # fall back to listing + manual paste only if that fails.
  sleep 3   # project registration can lag the create response
  SUPA_PROJECT_REF=$(supabase projects list --output json 2>/dev/null \
    | jq -r --arg n "$SUPA_PROJECT_NAME" 'map(select(.name == $n)) | .[0] | (.ref // .id // empty)' 2>/dev/null || true)
  if [[ -z "$SUPA_PROJECT_REF" ]]; then
    SUPA_PROJECT_REF=$(echo "$CREATE_OUT" | grep -Eo '[a-z]{20}' | head -1 || true)
  fi
  if [[ -z "$SUPA_PROJECT_REF" ]]; then
    echo "$CREATE_OUT"
    warn "Could not parse project ref automatically."
    supabase projects list
    ask "Paste the project ref (20-char id)"; read -r SUPA_PROJECT_REF
  fi
  success "Project ref: ${SUPA_PROJECT_REF}"
else
  supabase projects list
  ask "Project ref (20-char id) to link"; read -r SUPA_PROJECT_REF
  ask "DB password for this project"; read -rs SUPA_DB_PASS; echo ""
fi

# `supabase link` takes the ref as a positional argument (3.6.0).
cd "$BACKEND_DIR"
supabase link "$SUPA_PROJECT_REF"
success "Linked Supabase project ${SUPA_PROJECT_REF} (state in backend/supabase/)"

# Session pooler host — cannot be derived; copy from Dashboard → Connect.
echo ""
warn "Pooler host: Dashboard → Project → Connect → Session pooler."
warn "  https://supabase.com/dashboard/project/${SUPA_PROJECT_REF}/settings/database"
warn "  Host looks like: aws-0-ap-south-1.pooler.supabase.com"
ask "Paste Session Pooler HOST"; read -r SUPA_POOLER_HOST
[[ "$SUPA_POOLER_HOST" == *.pooler.supabase.com ]] \
  || die "Host must look like aws-0-<region>.pooler.supabase.com (you pasted: ${SUPA_POOLER_HOST})"

SUPA_CONN="Host=${SUPA_POOLER_HOST};Port=5432;Database=postgres;Username=postgres.${SUPA_PROJECT_REF};Password=${SUPA_DB_PASS};SSL Mode=Require"

# ── 2. Apply schema ──────────────────────────────────────────────────────────
hr; info "STEP 2 — Applying schema.sql to the remote database"
STEP="schema apply"

# `supabase db query --remote -f <file>` executes SQL against the linked project.
supabase db query --remote --file "$SCHEMA_FILE" --yes
success "Schema applied (tables, indexes, RLS + policies)"

# ── 3. Storage bucket ───────────────────────────────────────────────────────
hr; info "STEP 3 — Creating Storage bucket 'timely-photos' (idempotent SQL)"
STEP="storage bucket"

BUCKET_SQL=$(mktemp /tmp/timely-bucket.XXXXXX.sql)
cat > "$BUCKET_SQL" <<'SQL'
INSERT INTO storage.buckets (id, name, public)
VALUES ('timely-photos', 'timely-photos', false)
ON CONFLICT (id) DO NOTHING;
SQL
supabase db query --remote --file "$BUCKET_SQL" --yes \
  || warn "Bucket insert failed (likely storage-schema privileges) — create it in Dashboard → Storage → New bucket → name 'timely-photos', private. Continuing."
rm -f "$BUCKET_SQL"
success "Bucket step done (verify in Dashboard → Storage)"

echo ""
warn "S3-compatible credentials for photo upload must come from the dashboard:"
warn "  Storage → S3 Connection → Generate new access key"
ask "Supabase S3 endpoint [default: https://${SUPA_PROJECT_REF}.supabase.co/storage/v1/s3]"; read -r SUPA_S3_ENDPOINT
SUPA_S3_ENDPOINT="${SUPA_S3_ENDPOINT:-https://${SUPA_PROJECT_REF}.supabase.co/storage/v1/s3}"
ask "S3 Access Key ID";   read -r SUPA_S3_ACCESS_KEY
ask "S3 Secret Access Key"; read -rs SUPA_S3_SECRET_KEY; echo ""

# ── 4. Remaining secrets ─────────────────────────────────────────────────────
hr; info "STEP 4 — Remaining secrets"
STEP="secrets"

JWT_SIGNING_KEY=$(openssl rand -base64 48)
success "Generated JWT signing key"
ask "Seed trainer password (min 8 chars — SAVE IT)"; read -rs SEED_TRAINER_PASS; echo ""

FCM_CRED=""
info "Firebase FCM (optional — Enter to skip; backend then uses NoOpPushService)"
ask "Path to firebase service-account.json"; read -r FCM_JSON_PATH
if [[ -n "$FCM_JSON_PATH" ]] && [[ -f "$FCM_JSON_PATH" ]]; then
  FCM_CRED=$(jq -c . < "$FCM_JSON_PATH")
  success "FCM credentials flattened to one line"
else
  warn "Skipping FCM"
fi

# ── 5. Backend build ─────────────────────────────────────────────────────────
hr; info "STEP 5 — Building backend (Release)"
STEP="dotnet build"

cd "$API_DIR"
dotnet restore
dotnet build -c Release --no-restore
success "Backend built"

# ── 6. Persist env + hand off hosting ────────────────────────────────────────
hr; info "STEP 6 — Saving environment + hosting handoff"
STEP="save env"

# Write the canonical env file consumed by any host that runs the Docker image
# (infra/api.Dockerfile): Fly.io, Render, Railway, ECS, or a plain VPS.
ENV_FILE="${API_DIR}/.env"
cat > "$ENV_FILE" <<ENVEOF
# Auto-generated by scripts/deploy.sh — DO NOT COMMIT
Database__Provider=npgsql
ConnectionStrings__Default=${SUPA_CONN}
Auth__SigningKey=${JWT_SIGNING_KEY}
Auth__Issuer=timely-api
Auth__Audience=timely-clients
Auth__AccessTokenMinutes=15
Auth__RefreshTokenDays=14
Photos__Provider=s3
Photos__S3__Bucket=timely-photos
Photos__S3__ServiceUrl=${SUPA_S3_ENDPOINT}
Photos__S3__ForcePathStyle=true
Photos__S3__Region=ap-south-1
Photos__S3__AccessKey=${SUPA_S3_ACCESS_KEY}
Photos__S3__SecretKey=${SUPA_S3_SECRET_KEY}
Seed__Enabled=true
Seed__TrainerPassword=${SEED_TRAINER_PASS}
Push__Fcm__CredentialJson=${FCM_CRED}
ASPNETCORE_ENVIRONMENT=Production
ENVEOF
chmod 600 "$ENV_FILE"
success "Saved ${ENV_FILE} (600)"

# ── 7. Optional: health-check an already-running host ────────────────────────
hr; info "STEP 7 — Optional health check"
STEP="health check"

if [[ -n "${HOST_URL:-}" ]]; then
  HEALTH=000
  for i in {1..12}; do
    HEALTH=$(curl -s -o /dev/null -w '%{http_code}' "${HOST_URL}/health" || true)
    [[ "$HEALTH" == "200" ]] && break
    sleep 5
  done
  [[ "$HEALTH" == "200" ]] && success "Health OK: ${HOST_URL}/health" \
                            || warn "Health returned ${HEALTH} — check host logs"
  printf 'EXPO_PUBLIC_API_BASE_URL=%s\n' "$HOST_URL" > "${ROOT_DIR}/app/.env"
  success "Saved app/.env pointing at ${HOST_URL}"
else
  warn "HOST_URL not set — skipping health check and app/.env write."
fi

hr
echo ""
echo "${GREEN}${BOLD}Provisioning complete${RESET}"
echo "  Supabase ref : ${SUPA_PROJECT_REF}"
echo "  Secrets file : backend/src/Timely.Api/.env  (keep private)"
echo ""
echo "  Host the API on any Docker-capable platform using infra/api.Dockerfile"
echo "  (build context = repository root). Vercel cannot run this backend:"
echo "  it has no .NET runtime, and the two BackgroundService workers"
echo "  (DayRollupWorker, PushWorker) require a persistent process."
echo ""
echo "  After your host is live:"
echo "    HOST_URL=https://<your-host> ./scripts/deploy.sh   # health check + app/.env"
echo "    Then set Seed__Enabled=false in the host env once TRAINER01 logs in."
echo ""
echo "  Mobile app:"
echo "    cd app && npm install && npx expo start"
echo ""

