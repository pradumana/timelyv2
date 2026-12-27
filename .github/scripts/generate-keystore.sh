#!/usr/bin/env bash
# generate-keystore.sh
#
# Run this ONCE locally to create a release keystore, then upload the
# base64-encoded result as the ANDROID_KEYSTORE_BASE64 GitHub secret.
#
# Usage:
#   chmod +x .github/scripts/generate-keystore.sh
#   .github/scripts/generate-keystore.sh
#
# It will print the four values you need to paste into GitHub Secrets.

set -euo pipefail

KEYSTORE_FILE="timely-release.keystore"
KEY_ALIAS="timely-key"
VALIDITY_DAYS=10000  # ~27 years

# ── Prompt for passwords ──────────────────────────────────────────────────────
read -rsp "Enter keystore password (min 6 chars): " KEYSTORE_PASSWORD; echo
read -rsp "Confirm keystore password: " KEYSTORE_PASSWORD_CONFIRM; echo
if [ "$KEYSTORE_PASSWORD" != "$KEYSTORE_PASSWORD_CONFIRM" ]; then
  echo "Passwords do not match."; exit 1
fi

read -rsp "Enter key password (can be same as keystore password): " KEY_PASSWORD; echo

# ── Generate keystore ─────────────────────────────────────────────────────────
keytool -genkeypair \
  -v \
  -keystore "$KEYSTORE_FILE" \
  -alias "$KEY_ALIAS" \
  -keyalg RSA \
  -keysize 2048 \
  -validity $VALIDITY_DAYS \
  -storepass "$KEYSTORE_PASSWORD" \
  -keypass "$KEY_PASSWORD" \
  -dname "CN=Timely Release, OU=Engineering, O=Anudip Foundation, L=Mumbai, ST=Maharashtra, C=IN"

echo ""
echo "✅ Keystore created: $KEYSTORE_FILE"
echo ""
echo "──────────────────────────────────────────────────────────────────"
echo "Copy the values below into GitHub → Settings → Secrets → Actions"
echo "──────────────────────────────────────────────────────────────────"
echo ""
echo "ANDROID_KEYSTORE_BASE64:"
base64 -i "$KEYSTORE_FILE"
echo ""
echo "ANDROID_KEY_ALIAS:          $KEY_ALIAS"
echo "ANDROID_KEYSTORE_PASSWORD:  $KEYSTORE_PASSWORD"
echo "ANDROID_KEY_PASSWORD:       $KEY_PASSWORD"
echo ""
echo "⚠️  Store $KEYSTORE_FILE somewhere safe (e.g. a password manager)."
echo "    If you lose it you cannot update the app on the Play Store."
echo ""

# Remove the local file — the base64 above is what matters.
# Comment this out if you want to keep it locally.
rm "$KEYSTORE_FILE"
echo "🗑  Local $KEYSTORE_FILE removed (base64 copy is above)."
