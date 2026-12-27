import { Tabs } from 'expo-router';
import { StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, fs, ms, weight } from '../../src/components/theme';

function tabIcon(name: keyof typeof Ionicons.glyphMap) {
  return ({ color, size }: { color: string; size: number }) => (
    <Ionicons name={name} size={size ?? ms(22)} color={color} />
  );
}

export default function TabsLayout() {
  const insets = useSafeAreaInsets();

  // paddingBottom = system gesture bar height (Android edge-to-edge) + 4 dp breathing room.
  // On devices with no gesture bar (physical buttons) insets.bottom is 0, so this
  // collapses to just 4 dp — the bar sits flush with the screen edge as expected.
  const tabBarPaddingBottom = insets.bottom + ms(4);
  const tabBarHeight = ms(48) + tabBarPaddingBottom;

  return (
    <Tabs
      screenOptions={{
        headerShown: true,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: colors.neutral,
        tabBarHideOnKeyboard: true,
        tabBarStyle: [
          styles.tabBar,
          {
            height: tabBarHeight,
            paddingBottom: tabBarPaddingBottom,
          },
        ],
        tabBarLabelStyle: styles.tabLabel,
        sceneStyle: { backgroundColor: colors.bg },
        headerStyle: styles.header,
        headerTitleStyle: styles.headerTitle,
        headerTitleAlign: 'left',
      }}
    >
      <Tabs.Screen
        name="index"
        options={{ title: 'Home', tabBarIcon: tabIcon('home-outline') }}
      />
      <Tabs.Screen
        name="calendar"
        options={{ title: 'Calendar', tabBarIcon: tabIcon('calendar-outline') }}
      />
      <Tabs.Screen
        name="profile"
        options={{ title: 'Profile', tabBarIcon: tabIcon('person-outline') }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  tabBar: {
    backgroundColor: colors.card,
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: ms(4),
  },
  tabLabel: { fontSize: fs(11), fontWeight: weight.label },
  header: {
    backgroundColor: colors.card,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  headerTitle: {
    fontSize: fs(17),
    fontWeight: weight.heading,
    color: colors.text,
    // Constrain to content width — prevents the title from stretching across
    // the full header on wide screens or when the OS renders it full-width.
    maxWidth: ms(160),
  },
});
