#!/bin/zsh
# End-to-end smoke for Timely v2 backend.
# Usage: scripts/smoke_api.sh [base_url]
set -euo pipefail
BASE="${1:-http://127.0.0.1:5050}"
PY="python3"

echo "== health =="
curl -sf "$BASE/health" >/dev/null && echo ok

echo "== login =="
LOGIN=$($PY - <<EOF
import json,urllib.request
req=urllib.request.Request("$BASE/v1/auth/login",data=json.dumps({"employeeCode":"TRAINER01","password":"Trainer#123"}).encode(),headers={"Content-Type":"application/json"})
print(urllib.request.urlopen(req).read().decode())
EOF
)
TOKEN=$(echo "$LOGIN" | $PY -c 'import sys,json;print(json.load(sys.stdin)["accessToken"])')
echo "access token acquired"

echo "== reference delta pull =="
curl -sf "$BASE/v1/sync/reference" -H "Authorization: Bearer $TOKEN" | $PY -c 'import sys,json;d=json.load(sys.stdin);print("centers",len(d["centers"]),"batches",len(d["batches"]),"members",len(d["members"]),"cursor",bool(d["cursor"]))'

EVENTS=$($PY - <<'EOF'
import json,datetime,uuid
def ev(i):
    eid=str(uuid.uuid4())
    return {"id":eid,"idempotencyKey":"evt_"+eid,"kind":"punch_in",
            "clientTimestamp":datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "memberId":None,"batchId":None,"centerId":None,
            "latitude":12.97,"longitude":77.59,"gpsAccuracyMeters":9.0,
            "photoObjectKey":None,"reason":"smoke","source":"app_foreground","attempt":1}
print(json.dumps({"events":[ev(0),ev(1)]}))
EOF
)

echo "== attendance ingestion (first pass) =="
curl -sf "$BASE/v1/attendance/events:batch" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d "$EVENTS" | $PY -c 'import sys,json;d=json.load(sys.stdin)["results"];print([(r["outcome"]) for r in d])'

echo "== replay identical chunk (idempotency) =="
curl -sf "$BASE/v1/attendance/events:batch" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d "$EVENTS" | $PY -c 'import sys,json;d=json.load(sys.stdin)["results"];print([(r["outcome"]) for r in d])'

echo "== unauthenticated ingestion is rejected =="
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/v1/attendance/events:batch" \
  -H 'Content-Type: application/json' -d "$EVENTS")
[ "$CODE" = "401" ] && echo "401 ok" || { echo "unexpected status $CODE"; exit 1; }

TODAY=$(date -u +%F)
echo "== reconcile for $TODAY =="
curl -sf "$BASE/v1/attendance/reconcile?date=$TODAY" -H "Authorization: Bearer $TOKEN" \
  | $PY -c 'import sys,json;d=json.load(sys.stdin);print("member rows with events:",len(d["rows"]))'

echo "== days (rollup worker, may lag up to 60s) =="
curl -sf "$BASE/v1/attendance/days" -H "Authorization: Bearer $TOKEN" \
  | $PY -c 'import sys,json;print("day rows:",len(json.load(sys.stdin)))'

echo "SMOKE OK"
