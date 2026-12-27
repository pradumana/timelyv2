// metro.config.js
// RN 0.81 / React 19 on some machines does not have a nested
// react-native/node_modules/scheduler. Metro tries that path and fails.
// Alias it to the top-level scheduler so Metro resolves correctly.
const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const config = getDefaultConfig(__dirname);

config.resolver.extraNodeModules = {
  ...config.resolver.extraNodeModules,
  // Redirect the nested path Metro constructs when it walks react-native deps
  scheduler: path.resolve(__dirname, 'node_modules/scheduler'),
};

module.exports = config;
