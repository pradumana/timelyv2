/**
 * Server profile manager — lets trainers connect to different deployments.
 * Profiles are stored in Keychain/Keystore via expo-secure-store.
 *
 * Data model:
 *   Profile  = { id, label, url, createdAt }
 *   Active   = id of the currently-selected profile
 *
 * On first load, if no profiles exist, one is seeded from the compile-time
 * EXPO_PUBLIC_API_BASE_URL env var (or localhost).
 */

import * as SecureStore from 'expo-secure-store';

const PROFILES_KEY   = 'timely.v2.server.profiles';
const ACTIVE_ID_KEY  = 'timely.v2.server.active';
const FALLBACK_URL   = process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://localhost:5000';

export interface ServerProfile {
  id: string;
  label: string;
  url: string;       // must include scheme, e.g. "https://api.timely.anudip.org"
  createdAt: string; // ISO 8601
}

// ─── Storage helpers ──────────────────────────────────────────────────────────

export async function loadProfiles(): Promise<ServerProfile[]> {
  const raw = await SecureStore.getItemAsync(PROFILES_KEY);
  if (!raw) {
    // First launch — seed a default profile
    const def = makeProfile('Default', FALLBACK_URL);
    await saveProfiles([def]);
    return [def];
  }
  try {
    const list = JSON.parse(raw) as ServerProfile[];
    if (list.length === 0) {
      const def = makeProfile('Default', FALLBACK_URL);
      await saveProfiles([def]);
      return [def];
    }
    return list;
  } catch {
    return [];
  }
}

export async function saveProfiles(profiles: ServerProfile[]): Promise<void> {
  await SecureStore.setItemAsync(PROFILES_KEY, JSON.stringify(profiles));
}

export async function getActiveProfileId(): Promise<string | null> {
  return SecureStore.getItemAsync(ACTIVE_ID_KEY);
}

export async function setActiveProfileId(id: string): Promise<void> {
  await SecureStore.setItemAsync(ACTIVE_ID_KEY, id);
}

// ─── URL resolution ───────────────────────────────────────────────────────────

/**
 * Returns the URL of the active profile.
 * Falls back to EXPO_PUBLIC_API_BASE_URL → localhost if no profile exists.
 */
export async function getActiveUrl(): Promise<string> {
  const [profiles, activeId] = await Promise.all([loadProfiles(), getActiveProfileId()]);
  if (!activeId) {
    // No active set — use first profile and persist it
    const first = profiles[0];
    if (first) { await setActiveProfileId(first.id); return normalise(first.url); }
    return FALLBACK_URL;
  }
  const found = profiles.find((p) => p.id === activeId);
  return found ? normalise(found.url) : FALLBACK_URL;
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────

export async function addProfile(label: string, url: string): Promise<ServerProfile> {
  const profiles = await loadProfiles();
  const p = makeProfile(label.trim(), normalise(url.trim()));
  await saveProfiles([...profiles, p]);
  return p;
}

export async function removeProfile(id: string): Promise<void> {
  const [profiles, activeId] = await Promise.all([loadProfiles(), getActiveProfileId()]);
  const updated = profiles.filter((p) => p.id !== id);
  await saveProfiles(updated);
  // If we deleted the active one, switch to the first remaining
  if (activeId === id && updated.length > 0) {
    await setActiveProfileId(updated[0]!.id);
  }
}

export async function updateProfile(id: string, label: string, url: string): Promise<void> {
  const profiles = await loadProfiles();
  await saveProfiles(
    profiles.map((p) => p.id === id ? { ...p, label: label.trim(), url: normalise(url.trim()) } : p),
  );
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeProfile(label: string, url: string): ServerProfile {
  return { id: nanoid(), label, url, createdAt: new Date().toISOString() };
}

/** Ensure URL has a scheme and no trailing slash. */
function normalise(url: string): string {
  let u = url.trim();
  if (u && !u.startsWith('http://') && !u.startsWith('https://')) u = `https://${u}`;
  return u.replace(/\/+$/, '');
}

/** Tiny unique ID — no external dep. */
function nanoid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}
