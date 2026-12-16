#!/bin/zsh
# Full smoke: core + photos + push tokens + admin RBAC.
set -euo pipefail
BASE="${1:-http://127.0.0.1:5051}"
PY="python3"

pass() { echo "  ✓ $1"; }
fail() { echo "  ✗ $1"; exit 1; }

http_code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
json_post() { curl -sf "$BASE$1" -X POST -H 'Content-Type: application/json' -d "$2" "${@:3}"; }

echo "=== Timely v2 full smoke ==="

# ── health ──────────────────────────────────────────────────────────────────
curl -sf "$BASE/health" >/dev/null && pass "health" || fail "health"

# ── login ───────────────────────────────────────────────────────────────────
AUTH=$(json_post /v1/auth/login '{"employeeCode":"TRAINER01","password":"Trainer#123"}')
TOKEN=$($PY -c "import sys,json;print(json.load(sys.stdin)['accessToken'])" <<< "$AUTH")
REFRESH=$($PY -c "import sys,json;print(json.load(sys.stdin)['refreshToken'])" <<< "$AUTH")
pass "login"

AUTH_H="Authorization: Bearer $TOKEN"

# ── reference delta ─────────────────────────────────────────────────────────
REF=$(curl -sf "$BASE/v1/sync/reference" -H "$AUTH_H")
$PY -c "
import sys,json; d=json.load(sys.stdin)
assert len(d['centers'])==1, 'expected 1 center'
assert len(d['batches'])==1, 'expected 1 batch'
assert len(d['members'])==5, 'expected 5 members'
assert d['cursor'], 'cursor missing'
" <<< "$REF"
pass "reference delta (1 center, 1 batch, 5 members)"

# ── attendance ingestion ─────────────────────────────────────────────────────
EVENTS=$($PY - <<'EOF'
import json,uuid,datetime
def ev():
    eid=str(uuid.uuid4())
    return {"id":eid,"idempotencyKey":"evt_"+eid,"kind":"punch_in",
            "clientTimestamp":datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "memberId":None,"batchId":None,"centerId":None,
            "latitude":12.97,"longitude":77.59,"gpsAccuracyMeters":9.0,
            "photoObjectKey":None,"reason":"smoke","source":"app_foreground","attempt":1}
print(json.dumps({"events":[ev(),ev()]}))
EOF
)
R1=$(json_post /v1/attendance/events:batch "$EVENTS" -H "$AUTH_H")
$PY -c "import sys,json;d=json.load(sys.stdin)['results'];assert all(r['outcome']=='accepted' for r in d)" <<< "$R1"
pass "attendance ingestion (2 accepted)"

R2=$(json_post /v1/attendance/events:batch "$EVENTS" -H "$AUTH_H")
$PY -c "import sys,json;d=json.load(sys.stdin)['results'];assert all(r['outcome']=='duplicate' for r in d)" <<< "$R2"
pass "idempotency replay (2 duplicate)"

# ── rejected: bad kind ───────────────────────────────────────────────────────
BAD_EVENTS=$($PY - <<'EOF'
import json,uuid,datetime
eid=str(uuid.uuid4())
print(json.dumps({"events":[{"id":eid,"idempotencyKey":"evt_bad_"+eid,"kind":"teleport",
  "clientTimestamp":datetime.datetime.now(datetime.timezone.utc).isoformat(),
  "memberId":None,"batchId":None,"centerId":None,"latitude":None,"longitude":None,
  "gpsAccuracyMeters":None,"photoObjectKey":None,"reason":None,
  "source":"app_foreground","attempt":1}]}))
EOF
)
RB=$(json_post /v1/attendance/events:batch "$BAD_EVENTS" -H "$AUTH_H")
$PY -c "import sys,json;d=json.load(sys.stdin)['results'];assert d[0]['outcome']=='rejected'" <<< "$RB"
pass "bad kind → rejected"

# ── unauthenticated request blocked ─────────────────────────────────────────
CODE=$(http_code "$BASE/v1/attendance/events:batch" -X POST -H 'Content-Type: application/json' -d "$EVENTS")
[ "$CODE" = "401" ] && pass "unauthenticated → 401" || fail "expected 401 got $CODE"

# ── reconcile ───────────────────────────────────────────────────────────────
TODAY=$(date -u +%F)
RECON=$(curl -sf "$BASE/v1/attendance/reconcile?date=$TODAY" -H "$AUTH_H")
$PY -c "import sys,json;d=json.load(sys.stdin);assert 'rows' in d" <<< "$RECON"
pass "reconcile endpoint"

# ── token refresh and rotation ───────────────────────────────────────────────
NEW_AUTH=$(json_post /v1/auth/refresh "{\"refreshToken\":\"$REFRESH\"}")
NEW_TOKEN=$($PY -c "import sys,json;print(json.load(sys.stdin)['accessToken'])" <<< "$NEW_AUTH")
NEW_REFRESH=$($PY -c "import sys,json;print(json.load(sys.stdin)['refreshToken'])" <<< "$NEW_AUTH")
[ -n "$NEW_TOKEN" ] && pass "token refresh (rotation)" || fail "token refresh"
# Old refresh token must be invalidated (rotation).
OLD_CODE=$(http_code "$BASE/v1/auth/refresh" -X POST -H 'Content-Type: application/json' -d "{\"refreshToken\":\"$REFRESH\"}")
[ "$OLD_CODE" = "401" ] && pass "old refresh token revoked after rotation" || fail "expected old token to be revoked"

# ── photo presign ────────────────────────────────────────────────────────────
EVENT_ID=$($PY -c "import uuid; print(str(uuid.uuid4()))")
PRESIGN=$(json_post /v1/photos/presign "{\"eventId\":\"$EVENT_ID\",\"contentType\":\"image/jpeg\"}" -H "Authorization: Bearer $NEW_TOKEN")
OBJECT_KEY=$($PY -c "import sys,json;print(json.load(sys.stdin)['objectKey'])" <<< "$PRESIGN")
UPLOAD_URL=$($PY -c "import sys,json;print(json.load(sys.stdin)['uploadUrl'])" <<< "$PRESIGN")
[ -n "$OBJECT_KEY" ] && pass "photo presign (objectKey: ${OBJECT_KEY:0:40}...)" || fail "photo presign"

# ── local photo upload ────────────────────────────────────────────────────────
# Use the uploadUrl directly — it already contains the correct path.
HTTP_UPLOAD=$(http_code "$UPLOAD_URL" -X PUT \
  -H "Content-Type: image/jpeg" --data-binary $'\xff\xd8\xff\xe0FAKEIMG')
[ "$HTTP_UPLOAD" = "200" ] && pass "local photo upload" || fail "local upload HTTP $HTTP_UPLOAD"

# ── photo view ───────────────────────────────────────────────────────────────
VIEW_URL="$BASE/v1/photos/local-view/$OBJECT_KEY"
VIEW=$(curl -sf "$VIEW_URL" -o /dev/null -w '%{http_code}')
[ "$VIEW" = "200" ] && pass "local photo view" || fail "photo view HTTP $VIEW"

NEW_EVENT_ID=$($PY -c "import uuid; print(str(uuid.uuid4()))")
BAD_CT_CODE=$(http_code "$BASE/v1/photos/presign" -X POST -H "Authorization: Bearer $NEW_TOKEN" \
  -H 'Content-Type: application/json' -d "{\"eventId\":\"$NEW_EVENT_ID\",\"contentType\":\"application/exe\"}")
[ "$BAD_CT_CODE" = "400" ] && pass "invalid content-type → 400" || fail "expected 400, got $BAD_CT_CODE"

# ── push token registration ──────────────────────────────────────────────────
REG=$(json_post /v1/push/register '{"deviceToken":"fcm-test-token-123","platform":"android"}' \
  -H "Authorization: Bearer $NEW_TOKEN")
$PY -c "import sys,json;d=json.load(sys.stdin);assert d['registered']==True" <<< "$REG"
pass "push token registration"

# ── push token: bad platform rejected ────────────────────────────────────────
BAD_PLAT=$(http_code "$BASE/v1/push/register" -X POST -H "Authorization: Bearer $NEW_TOKEN" \
  -H 'Content-Type: application/json' -d '{"deviceToken":"x","platform":"windows"}')
[ "$BAD_PLAT" = "400" ] && pass "bad platform → 400" || fail "expected 400, got $BAD_PLAT"

# ── push token: idempotent re-registration ───────────────────────────────────
REG2=$(json_post /v1/push/register '{"deviceToken":"fcm-test-token-123","platform":"android"}' \
  -H "Authorization: Bearer $NEW_TOKEN")
$PY -c "import sys,json;d=json.load(sys.stdin);assert d['registered']==True" <<< "$REG2"
pass "push token idempotent re-registration"

# ── admin RBAC: trainer role blocked from admin routes ─────────────────────
ADMIN_CODE=$(http_code "$BASE/v1/admin/users" -H "Authorization: Bearer $NEW_TOKEN")
[ "$ADMIN_CODE" = "403" ] && pass "trainer → admin → 403" || fail "expected 403, got $ADMIN_CODE"

# ── logout revokes token ─────────────────────────────────────────────────────
# logout takes refreshToken as a query parameter
curl -sf "$BASE/v1/auth/logout?refreshToken=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$NEW_REFRESH")" \
  -X POST -H "Authorization: Bearer $NEW_TOKEN" -o /dev/null
# After logout, the used refresh token must not work.
LOGOUT_CODE=$(http_code "$BASE/v1/auth/refresh" -X POST \
  -H 'Content-Type: application/json' -d "{\"refreshToken\":\"$NEW_REFRESH\"}")
[ "$LOGOUT_CODE" = "401" ] && pass "logout revokes refresh token" || fail "expected 401 after logout, got $LOGOUT_CODE"

echo ""
echo "=== ALL SMOKE CHECKS PASSED ==="
