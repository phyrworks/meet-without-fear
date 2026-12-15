const { withPlugins, withAndroidManifest, withGradleProperties, withPodfile } = require('@expo/config-plugins');

const isE2EMode = process.env.EXPO_PUBLIC_E2E_MODE === 'true';

// Native E2E builds (e2e/mobile/, work-4aso) talk to the local test API over plain http.
// Android release builds refuse cleartext traffic unless the manifest allows it.
const withE2ECleartextTraffic = (config) =>
  withAndroidManifest(config, (cfg) => {
    cfg.modResults.manifest.application[0].$['android:usesCleartextTraffic'] = 'true';
    return cfg;
  });

// The template's Gradle heap (-Xmx2048m -XX:MaxMetaspaceSize=512m) runs out of Metaspace in a release build
// (:expo-updates:kspReleaseKotlin, lintVital), found by the native E2E spike (work-4aso). E2E builds only: the
// EAS builders' limits were not measured, so their settings stay the template's.
const E2E_GRADLE_JVMARGS = '-Xmx4g -XX:MaxMetaspaceSize=1536m';
const withE2EGradleMemory = (config) =>
  withGradleProperties(config, (cfg) => {
    const props = cfg.modResults.filter((p) => !(p.type === 'property' && p.key === 'org.gradle.jvmargs'));
    props.push({ type: 'property', key: 'org.gradle.jvmargs', value: E2E_GRADLE_JVMARGS });
    cfg.modResults = props;
    return cfg;
  });

// Xcode 27 refuses a pod target whose deployment target is below iOS 15 (Sentry, Mixpanel, RNSVG and
// others still declare 11-13.4), so a local build fails before compiling anything. Raise those pods to
// the app's own minimum after `pod install`. Found by the native E2E spike (work-4aso).
const POD_MIN_IOS = '15.1';
const withPodDeploymentTargetFloor = (config) =>
  withPodfile(config, (cfg) => {
    const marker = '# pod deployment target floor (app.config.js)';
    if (!cfg.modResults.contents.includes(marker)) {
      cfg.modResults.contents = cfg.modResults.contents.replace(
        /post_install do \|installer\|\n/,
        (m) =>
          m +
          `    ${marker}\n` +
          `    installer.pods_project.targets.each do |t|\n` +
          `      t.build_configurations.each do |bc|\n` +
          `        dt = bc.build_settings['IPHONEOS_DEPLOYMENT_TARGET']\n` +
          `        bc.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${POD_MIN_IOS}' if dt && Gem::Version.new(dt) < Gem::Version.new('${POD_MIN_IOS}')\n` +
          `      end\n` +
          `    end\n`,
      );
    }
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
    withPodDeploymentTargetFloor,
    ...(isE2EMode ? [withE2ECleartextTraffic, withE2EGradleMemory] : []),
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
