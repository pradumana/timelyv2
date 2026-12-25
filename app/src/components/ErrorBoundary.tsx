/**
 * Global error boundary — catches any unhandled JS render error and shows a
 * clear, user-friendly screen instead of the red Fabric crash box.
 *
 * Usage: wrap the root layout with <ErrorBoundary>.
 */

import { Component, type ReactNode } from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, fs, ms, radius, shadow, weight } from './theme';

interface Props { children: ReactNode }
interface State { error: Error | null; info: string | null }

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, info: null };

  static getDerivedStateFromError(error: Error): State {
    return { error, info: null };
  }

  componentDidCatch(error: Error, info: { componentStack: string }) {
    this.setState({ error, info: info.componentStack ?? null });
    // In production you'd send this to Sentry / Crashlytics here.
    console.error('[ErrorBoundary]', error.message, info.componentStack);
  }

  retry = () => this.setState({ error: null, info: null });

  render() {
    const { error, info } = this.state;
    if (!error) return this.props.children;

    return (
      <View style={styles.root}>
        <ScrollView
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
        >
          {/* Icon */}
          <View style={styles.iconWrap}>
            <Ionicons name="warning-outline" size={ms(40)} color={colors.warning} />
          </View>

          {/* Headline */}
          <Text style={styles.title}>Something went wrong</Text>
          <Text style={styles.subtitle}>
            The app ran into an unexpected error. Your attendance data is safe — it
            is saved locally and will sync when you reopen the app.
          </Text>

          {/* Retry */}
          <TouchableOpacity style={styles.retryBtn} onPress={this.retry}>
            <Ionicons name="refresh" size={ms(18)} color="#ffffff" />
            <Text style={styles.retryTxt}>Try again</Text>
          </TouchableOpacity>

          {/* Technical detail — collapsed, helps support */}
          <View style={styles.detailBox}>
            <Text style={styles.detailLabel}>Error detail (share with support)</Text>
            <Text style={styles.detailTxt} selectable>
              {error.message}
              {info ? `\n\nComponent stack:${info.slice(0, 600)}` : ''}
            </Text>
          </View>
        </ScrollView>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  root:       { flex: 1, backgroundColor: colors.bg },
  content:    {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: ms(24),
  },
  iconWrap:   {
    width: ms(72), height: ms(72), borderRadius: ms(36),
    backgroundColor: colors.warningSoft,
    alignItems: 'center', justifyContent: 'center',
    marginBottom: ms(20),
  },
  title:      {
    fontSize: fs(22), fontWeight: weight.heading,
    color: colors.text, textAlign: 'center', marginBottom: ms(12),
  },
  subtitle:   {
    fontSize: fs(14), color: colors.textMuted,
    textAlign: 'center', lineHeight: fs(22),
    marginBottom: ms(28),
  },
  retryBtn:   {
    flexDirection: 'row', alignItems: 'center', gap: ms(8),
    backgroundColor: colors.primary, borderRadius: radius.button,
    paddingVertical: ms(14), paddingHorizontal: ms(32),
    marginBottom: ms(28),
    ...shadow.card,
  },
  retryTxt:   { color: '#ffffff', fontWeight: weight.heading, fontSize: fs(15) },
  detailBox:  {
    width: '100%',
    backgroundColor: '#1f2937',
    borderRadius: radius.card,
    padding: ms(14),
  },
  detailLabel:{ fontSize: fs(11), color: '#9ca3af', fontWeight: weight.label, marginBottom: ms(6) },
  detailTxt:  { fontSize: fs(11), color: '#d1d5db', fontFamily: 'monospace', lineHeight: fs(17) },
});
