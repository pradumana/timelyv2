/**
 * SyncBar — one slim status bar shown at the top of every screen.
 *
 * Mounted exactly once in the root layout (above the router stack), so every
 * page shows the same sync status. Tapping it triggers a drain through
 * SyncContext.
 */
import { useRef, useEffect } from 'react';
import { Animated, StyleSheet, Text, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useSyncStatus, type SyncState } from '../sync/SyncContext';
import { fs, ms, weight } from './theme';

const BAR_HEIGHT = ms(34);

function barVisuals(
  syncState: SyncState,
  pending: number,
  online: boolean,
  quarantined: number,
): { bg: string; label: string; icon: string | null } {
  if (!online) {
    return {
      bg: '#1f2937',
      label: pending > 0
        ? `${pending} mark${pending !== 1 ? 's' : ''} pending · will sync when online`
        : 'Offline — attendance saved locally',
      icon: 'cloud-offline-outline',
    };
  }
  if (syncState === 'syncing') return { bg: '#1e40af', label: 'Syncing…', icon: null };
  if (syncState === 'auth_error') {
    return { bg: '#7c3aed', label: 'Sign-in issue — records kept, will retry', icon: 'lock-closed-outline' };
  }
  if (syncState === 'failed') {
    return {
      bg: '#92400e',
      label: pending > 0
        ? `${pending} mark${pending !== 1 ? 's' : ''} pending · Retry`
        : 'Sync failed — will retry automatically',
      icon: 'alert-circle-outline',
    };
  }
  if (quarantined > 0) {
    return {
      bg: '#4c1d95',
      label: quarantined > 1
        ? `${quarantined} marks rejected by server · kept on device — tap to retry`
        : '1 mark rejected by server · kept on device — tap to retry',
      icon: 'alert-circle-outline',
    };
  }
  if (pending > 0) {
    return {
      bg: '#1e3a5f',
      label: `${pending} mark${pending !== 1 ? 's' : ''} pending · Retry`,
      icon: 'cloud-upload-outline',
    };
  }
  return { bg: '#065f46', label: 'Synced', icon: 'checkmark-circle-outline' };
}

export default function SyncBar() {
  const { pending, quarantined, syncState, lastMessage, online, triggerSync } = useSyncStatus();
  const insets = useSafeAreaInsets();
  const show = !online || syncState === 'syncing' || pending > 0 || quarantined > 0 || !!lastMessage;
  const heightAnim = useRef(new Animated.Value(0)).current;
  // BAR_HEIGHT = visible content height; total height adds the status-bar inset
  // so the bar never overlaps system status-bar text on any screen.
  const totalHeight = show ? BAR_HEIGHT + insets.top : 0;

  useEffect(() => {
    Animated.timing(heightAnim, {
      toValue: totalHeight,
      duration: 220,
      useNativeDriver: false,
    }).start();
  }, [totalHeight, heightAnim]);

  const visuals = barVisuals(syncState, pending, online, quarantined);
  const label = syncState === 'ok' && lastMessage ? lastMessage : visuals.label;

  return (
    <Animated.View style={[styles.bar, { backgroundColor: visuals.bg, height: heightAnim, overflow: 'hidden' }]}>
      {/* Content sits at the bottom of the bar, below the status-bar inset */}
      <TouchableOpacity
        style={[styles.inner, { marginTop: insets.top }]}
        onPress={() => { if (syncState !== 'syncing') void triggerSync(); }}
        activeOpacity={0.8}
      >
        {syncState === 'syncing'
          ? <ActivityIndicator size="small" color="#ffffff" style={styles.spinner} />
          : visuals.icon
            ? <Ionicons name={visuals.icon as never} size={ms(15)} color="#ffffff" style={styles.icon} />
            : null}
        <Text style={styles.txt} numberOfLines={1}>{label}</Text>
        {syncState !== 'syncing' && (
          <Ionicons name="sync" size={ms(13)} color="rgba(255,255,255,0.75)" style={styles.syncGlyph} />
        )}
      </TouchableOpacity>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  bar:       { width: '100%' },
  inner:     {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: ms(16),
  },
  spinner:   { marginRight: ms(8) },
  icon:      { marginRight: ms(8) },
  syncGlyph: { marginLeft: ms(8) },
  txt:       { color: '#ffffff', fontSize: fs(12), fontWeight: weight.label, flexShrink: 1 },
});
