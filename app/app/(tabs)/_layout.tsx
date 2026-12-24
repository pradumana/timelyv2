import { Tabs } from 'expo-router';
import { StyleSheet, Text, View } from 'react-native';
import { colors, weight } from '../../src/components/theme';

function icon(glyph: string) {
  return ({ color }: { color: string }) => (
    <View style={styles.iconWrap}>
      <Text style={[styles.icon, { color }]}>{glyph}</Text>
    </View>
  );
}

export default function TabsLayout() {
  return (
    <Tabs
      screenOptions={{
        headerShown: true,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: colors.neutral,
        tabBarStyle: styles.tabBar,
        tabBarLabelStyle: styles.tabLabel,
        sceneStyle: { backgroundColor: colors.bg },
      }}
    >
      <Tabs.Screen name="index"    options={{ title: 'Home',     tabBarIcon: icon('◉') }} />
      <Tabs.Screen name="calendar" options={{ title: 'Calendar', tabBarIcon: icon('▦') }} />
      <Tabs.Screen name="profile"  options={{ title: 'Profile',  tabBarIcon: icon('☺') }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  tabBar:    { backgroundColor: colors.card, borderTopColor: colors.border },
  tabLabel: { fontSize: 11, fontWeight: weight.label },
  iconWrap: { alignItems: 'center', justifyContent: 'center' },
  icon:     { fontSize: 20, fontWeight: weight.number },
});
