const { getSentryExpoConfig } = require('@sentry/react-native/metro');
const path = require('path');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '..');

const config = getSentryExpoConfig(projectRoot);

// Watch the workspace root for shared package changes
config.watchFolders = [workspaceRoot];

// Let Metro know where to resolve packages
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

// Hierarchical lookup is on (Expo's default; it was off until the Expo SDK 58 upgrade, work-4aso.1): a package's own
// nested node_modules wins over the hoisted copy. npm nests a package's dependency when the root slot holds another
// version (@sentry/browser's @sentry/core, below), and with lookup off Metro took the wrong copy or none. It also means
// `shared/` now gets the zod 4 it declares instead of the hoisted zod 3.25, and React Query its own query-core 5.99
// instead of the hoisted 5.87. No singleton (react, react-native, expo, reanimated) has a nested copy; reanimated is
// pinned below regardless.

// SVG transformer
config.transformer.babelTransformerPath = require.resolve('react-native-svg-transformer');
config.resolver.assetExts = config.resolver.assetExts.filter(ext => ext !== 'svg');
config.resolver.sourceExts = [...config.resolver.sourceExts, 'svg'];

// Path aliases for shared package
config.resolver.alias = {
  '@shared': path.resolve(workspaceRoot, 'shared/src'),
  '@shared/*': path.resolve(workspaceRoot, 'shared/src/*'),
};

// =============================================================================
// Custom module resolution
// =============================================================================
// Handles:
// 1. E2E Mode: Replace @clerk/clerk-expo with mock module
// 2. Web platform: Replace @sentry/react-native with no-op shim
// 3. Web platform: Replace @clerk/clerk-expo/token-cache (browser-incompatible)
// =============================================================================

const isE2EMode = process.env.EXPO_PUBLIC_E2E_MODE === 'true';

const expoPackageDir = path.dirname(require.resolve('expo/package.json', { paths: [projectRoot] }));

const sentryNodeModules = path.join(
  path.dirname(require.resolve('@sentry/react-native/package.json', { paths: [projectRoot] })),
  'node_modules',
);

// Save original resolver for fallback
const originalResolveRequest = config.resolver.resolveRequest;

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === 'react-native-reanimated' || moduleName.startsWith('react-native-reanimated/')) {
    return {
      filePath: require.resolve(moduleName, { paths: [projectRoot] }),
      type: 'sourceFile',
    };
  }

  if (moduleName === '@meet-without-fear/shared') {
    return {
      filePath: path.resolve(workspaceRoot, 'shared/src/index.ts'),
      type: 'sourceFile',
    };
  }

  // Expo's web HMR client expects the pretty-format@29 CJS export shape.
  // The monorepo also installs pretty-format@30 for testing-library and Jest 30,
  // and Metro can otherwise resolve that newer ESM shape into the runtime and
  // blank the web app before React mounts. Since SDK 58 the importer is
  // `expo/src/async-require/hmr.ts` (it was @expo/metro-runtime), so resolve
  // the copy that `expo` itself depends on.
  if (platform === 'web' && moduleName === 'pretty-format') {
    return {
      filePath: require.resolve('pretty-format', { paths: [expoPackageDir] }),
      type: 'sourceFile',
    };
  }

  // --- Web: shim @sentry/react-native ---
  if (platform === 'web' && moduleName === '@sentry/react-native') {
    return {
      filePath: path.resolve(projectRoot, 'src/shims/sentry-web.ts'),
      type: 'sourceFile',
    };
  }

  // Also shim the Sentry metro plugin import on web (only used at config time, but
  // prevents any accidental runtime import)
  if (platform === 'web' && moduleName === '@sentry/react-native/metro') {
    return {
      filePath: path.resolve(projectRoot, 'src/shims/sentry-web.ts'),
      type: 'sourceFile',
    };
  }

  // --- Web: shim Clerk Expo token-cache (uses expo-secure-store, browser-incompatible) ---
  if (platform === 'web' && moduleName === '@clerk/clerk-expo/token-cache') {
    return {
      filePath: path.resolve(projectRoot, 'src/shims/clerk-token-cache-web.ts'),
      type: 'sourceFile',
    };
  }

  // --- Web: shim expo-secure-store (no browser keystore) ---
  // Belt-and-braces against stray `expo-secure-store` imports on web
  // (e.g. the dead src/contexts/AuthContext.tsx imports it top-level).
  if (platform === 'web' && moduleName === 'expo-secure-store') {
    return {
      filePath: path.resolve(projectRoot, 'src/shims/secure-store-web.ts'),
      type: 'sourceFile',
    };
  }

  // --- E2E Mode: mock Clerk ---
  if (isE2EMode) {
    if (moduleName === '@clerk/clerk-expo') {
      return {
        filePath: path.resolve(projectRoot, 'src/mocks/clerk-expo.ts'),
        type: 'sourceFile',
      };
    }

    if (moduleName === '@clerk/clerk-expo/token-cache') {
      return {
        filePath: path.resolve(projectRoot, 'src/mocks/clerk-expo-token-cache.ts'),
        type: 'sourceFile',
      };
    }
  }

  // Sentry's packages each pin an exact @sentry/core. The backend's @sentry/node holds the hoisted slot at its own version, so
  // the mobile SDK's copy (from @sentry/react-native 8) is nested once under each @sentry/* package, and
  // hierarchical lookup would bundle all seven. Resolve @sentry/core from the mobile SDK's own copy first: one copy
  // in the bundle, the version the SDK was built against.
  const ctx =
    moduleName === '@sentry/core' || moduleName.startsWith('@sentry/core/')
      ? { ...context, disableHierarchicalLookup: true, nodeModulesPaths: [sentryNodeModules, ...context.nodeModulesPaths] }
      : context;

  // Fallback to original resolver
  if (originalResolveRequest) {
    return originalResolveRequest(ctx, moduleName, platform);
  }

  // Use context's default resolver as final fallback
  return ctx.resolveRequest(ctx, moduleName, platform);
};

if (isE2EMode) {
  console.log('[Metro] E2E Mode: @clerk/clerk-expo replaced with mock module');
}

module.exports = config;
