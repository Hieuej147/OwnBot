const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
const upstream = config.resolver.resolveRequest;
const appEntry = path.join(__dirname, "index.ts");

config.resolver.resolveRequest = (context, name, platform) => {
  const resolve = upstream ?? context.resolveRequest;
  if (/^(react|react-native)(\/|$)/.test(name)) {
    // Keep Metro's native conditions and subpath resolution while selecting mobile's copy.
    return resolve({ ...context, originModulePath: appEntry }, name, platform);
  }
  if (/\.[cm]?tsx?$/.test(context.originModulePath) && /^\..*\.js$/.test(name)) {
    try {
      return resolve(context, name.slice(0, -3), platform);
    } catch (error) {
      if (error.name !== "FailedToResolvePathError") throw error;
    }
  }
  return resolve(context, name, platform);
};

module.exports = config;
