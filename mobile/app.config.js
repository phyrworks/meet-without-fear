const { withPlugins, withAndroidManifest } = require('@expo/config-plugins');

const isE2EMode = process.env.EXPO_PUBLIC_E2E_MODE === 'true';

// Native E2E builds (e2e/mobile/, work-4aso) talk to the local test API over plain http.
// Android release builds refuse cleartext traffic unless the manifest allows it.
const withE2ECleartextTraffic = (config) =>
  withAndroidManifest(config, (cfg) => {
    cfg.modResults.manifest.application[0].$['android:usesCleartextTraffic'] = 'true';
    return cfg;
  });

module.exports = ({ config }) => {
  // Set default API URL if not provided (production URL)
  if (!process.env.EXPO_PUBLIC_API_URL) {
    process.env.EXPO_PUBLIC_API_URL = 'https://api.meetwithoutfear.com';
  }

  // Override bundle identifier for development builds
  if (process.env.EXPO_PUBLIC_BUNDLE_ID) {
    config.ios.bundleIdentifier = process.env.EXPO_PUBLIC_BUNDLE_ID;
    config.android.package = process.env.EXPO_PUBLIC_BUNDLE_ID;
  }

  if (config.android?.package === 'com.meetwithoutfear.app') {
    config.android = {
      ...config.android,
      googleServicesFile: process.env.GOOGLE_SERVICES_JSON || './google-services.json',
    };
  }

  // Add apiUrl and websiteUrl to extra for access via Constants.expoConfig
  // websiteUrl is only set if explicitly provided via EXPO_PUBLIC_WEBSITE_URL
  // Otherwise, the runtime code will use __DEV__ to determine the URL
  config.extra = {
    ...config.extra,
    apiUrl: process.env.EXPO_PUBLIC_API_URL,
    ...(process.env.EXPO_PUBLIC_WEBSITE_URL && {
      websiteUrl: process.env.EXPO_PUBLIC_WEBSITE_URL,
    }),
  };

  if (isE2EMode) {
    // An E2E build runs its embedded bundle only: never fetch (or apply) an OTA update from u.expo.dev.
    config.updates = { ...config.updates, enabled: false };
  }

  return withPlugins(config, [
    ...(isE2EMode ? [withE2ECleartextTraffic] : []),
    'expo-secure-store',
    'expo-audio',
    [
      '@sentry/react-native/expo',
      {
        organization: 'meet-without-fear',
        project: 'mwf-mobile',
      },
    ],
  ]);
};
