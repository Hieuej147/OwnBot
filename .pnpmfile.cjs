// generative-ui lists react-native as an optional peer. With the mobile app in this workspace, pnpm
// would fill that peer for the web app too and install React Native in web and production builds.
// Mobile does not need it: apps/mobile/metro.config.js resolves react-native to the app's own copy.
module.exports = {
  hooks: {
    readPackage(manifest) {
      if (manifest.name === "@assistant-ui/generative-ui") {
        delete manifest.peerDependencies?.["react-native"];
        delete manifest.peerDependenciesMeta?.["react-native"];
      }
      return manifest;
    },
  },
};
