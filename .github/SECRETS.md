# GitHub Actions Secrets Setup

Go to **GitHub → your repo → Settings → Secrets and variables → Actions → New repository secret** for each item below.

---

## Shared (both platforms)

| Secret name | Value |
|---|---|
| `API_BASE_URL` | Your production API URL, e.g. `https://timelyv2.onrender.com` |
| `EXPO_TOKEN` | Expo personal access token — see below |

### Getting your EXPO_TOKEN
1. Go to [expo.dev/settings/access-tokens](https://expo.dev/settings/access-tokens)
2. Click **Create token** → name it `github-actions` → copy it
3. Add it as `EXPO_TOKEN` in **GitHub → Settings → Secrets and variables → Actions**

This token lets the `ota` job in `android.yml` push OTA updates via `eas update` on every push to `main` — no reinstall needed on devices.
| `API_BASE_URL` | Your production API URL, e.g. `https://timelyv2.onrender.com` |

---

## Android

Run `.github/scripts/generate-keystore.sh` once locally. It prints all four values.

| Secret name | Where it comes from |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | `base64 -i timely-release.keystore` output |
| `ANDROID_KEY_ALIAS` | The alias you chose (default: `timely-key`) |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password you set |
| `ANDROID_KEY_PASSWORD` | Key password you set |

> **Keep the keystore.** If you lose it you cannot publish updates to the same Play Store listing. Store it in a password manager or encrypted vault.

---

## iOS

You need an active Apple Developer account ($99/year).

| Secret name | Where it comes from |
|---|---|
| `APPLE_DISTRIBUTION_CERT_P12_BASE64` | See step 1 below |
| `APPLE_DISTRIBUTION_CERT_PASSWORD` | Password you set when exporting the .p12 |
| `APPLE_PROVISIONING_PROFILE_BASE64` | See step 2 below |
| `APPLE_TEAM_ID` | 10-character ID from developer.apple.com/account |
| `KEYCHAIN_PASSWORD` | Any random strong password (used for the CI temp keychain only) |

### Step 1 — Export the distribution certificate

1. Open **Xcode → Settings → Accounts → Manage Certificates**.
2. If you don't have an "Apple Distribution" certificate, click **+** to create one.
3. Right-click the certificate → **Export Certificate** → save as `.p12` with a password.
4. Run: `base64 -i Certificates.p12 | pbcopy` (macOS) and paste as `APPLE_DISTRIBUTION_CERT_P12_BASE64`.

### Step 2 — Download the provisioning profile

1. Go to [developer.apple.com/account/resources/profiles](https://developer.apple.com/account/resources/profiles).
2. Create an **App Store Distribution** profile for bundle ID `org.anudip.timely.v2`.
3. Download the `.mobileprovision` file.
4. Run: `base64 -i Timely_AppStore.mobileprovision | pbcopy` and paste as `APPLE_PROVISIONING_PROFILE_BASE64`.

---

## Triggering builds

| Workflow | Trigger |
|---|---|
| `android.yml` | Push to `main` or `develop`, or any PR to `main` |
| `ios.yml` | Push to `main` or `develop`, or any PR to `main` |
| `release.yml` | Push a version tag: `git tag v2.0.1 && git push origin v2.0.1` |

The release workflow builds both platforms in parallel and creates a single GitHub Release with both artifacts attached.

---

## Switching to Ad Hoc / Enterprise (internal distribution)

In `ios.yml` and `release.yml`, change the `<string>app-store</string>` line in the ExportOptions.plist step to `<string>ad-hoc</string>` or `<string>enterprise</string>`, and update the provisioning profile to match.
