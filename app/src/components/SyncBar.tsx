/**
 * SyncBar — one slim status bar shown at the top of every screen.
 *
 * Mounted exactly once in the root layout, above the router stack, so every
 * page (tabs, session, profile) shows the same sync status — there is no
 * per-page sync button or per-page sync message anymore. Tapping the bar
 * triggers a drain through SyncContext; the resulting message is the single
 * app-wide sync notification.
 */
import { useRef, useEffect } from 'react';
import { Animated, StyleSheet, Text, TouchableOpacity, View, ActivityIndicator } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useSyncStatus, type SyncState } from '../sync/SyncContext';
import { weight } from './theme';

const BAR_HEIGHT = 34;

function barVisuals(
  syncState: SyncState,
  pending: number,
  online: boolean,
): { bg: string; label: string; icon: string | null } {
  if (!online) {
    return {
      bg: '#1f2937',
      label: 'Offline — attendance saved, will sync when connected',
      icon: 'cloud-offline-outline',
    };
  }
  if (syncState === 'syncing') return { bg: '#1e40af', label: 'Syncing…', icon: null };
  if (syncState === 'auth_error') {
    return { bg: '#7c3aed', label: 'Sign-in issue — records kept, will retry', icon: 'lock-closed-outline' };
  }
  if (syncState === 'failed') {
    return { bg: '#92400e', label: 'Sync failed — will retry automatically', icon: 'alert-circle-outline' };
  }
  if (pending > 0) {
    return {
      bg: '#1e3a5f',
      label: `${pending} record${pending !== 1 ? 's' : ''} pending — tap to sync`,
      icon: 'cloud-upload-outline',
    };
  }
  return { bg: '#065f46', label: 'All records synced', icon: 'checkmark-circle-outline' };
}

export default function SyncBar() {
  const { pending, syncState, lastMessage, online, triggerSync } = useSyncStatus();
  // Slide down when there's something to show.
  const show = !online || syncState === 'syncing' || pending > 0 || !!lastMessage;
  const heightAnim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(heightAnim, {
      toValue: show ? BAR_HEIGHT : 0,
      duration: 220,
      useNativeDriver: false,
    }).start();
  }, [show, heightAnim]);

  const visuals = barVisuals(syncState, pending, online);
  const label = syncState === 'ok' && lastMessage ? lastMessage : visuals.label;
  const bg    = visuals.bg;

  return (
    <Animated.View style={[styles.bar, { backgroundColor: bg, height: heightAnim, overflow: 'hidden' }]}>
      <TouchableOpacity
        style={styles.inner}
        onPress={() => { if (syncState !== 'syncing') void triggerSync(); }}
        activeOpacity={0.8}
      >
        {syncState === 'syncing'
          ? <ActivityIndicator size="small" color="#ffffff" style={styles.spinner} />
          : visuals.icon
            ? <Ionicons name={visuals.icon as never} size={15} color="#ffffff" style={styles.icon} />
            : null}
        <Text style={styles.txt} numberOfLines={1}>{label}</Text>
        {syncState !== 'syncing' && (
          <Ionicons name="sync" size={13} color="rgba(255,255,255,0.75)" style={styles.syncGlyph} />
        )}
      </TouchableOpacity>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  bar:   { width: '100%' },
  inner: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  spinner: { marginRight: 8 },
  icon:      { marginRight: 8 },
  syncGlyph: { marginLeft: 8 },
  txt: { color: '#ffffff', fontSize: 12, fontWeight: weight.label },
});
