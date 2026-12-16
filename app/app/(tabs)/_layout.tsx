import { Tabs } from 'expo-router';
import { Text } from 'react-native';

function glyph(label: string) {
  return () => <Text style={{ textAlign: 'center' }}>{label}</Text>;
}

export default function TabsLayout() {
  return (
    <Tabs screenOptions={{ headerShown: true, tabBarActiveTintColor: '#2563eb' }}>
      <Tabs.Screen name="index" options={{ title: 'Home', tabBarIcon: glyph('🏠') }} />
      <Tabs.Screen name="calendar" options={{ title: 'Calendar', tabBarIcon: glyph('📅') }} />
      <Tabs.Screen name="profile" options={{ title: 'Profile', tabBarIcon: glyph('👤') }} />
    </Tabs>
  );
}
