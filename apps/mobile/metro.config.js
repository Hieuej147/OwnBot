const { realpathSync } = require("node:fs");
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");

const config = getDefaultConfig(__dirname);
const upstream = config.resolver.resolveRequest;
const appEntry = path.join(__dirname, "index.ts");
const chatUiEntry = path.join(realpathSync(path.join(__dirname, "node_modules/@assistant-ui/react-native")), "package.json");

config.resolver.resolveRequest = (context, name, platform) => {
  const resolve = upstream ?? context.resolveRequest;
  // client-core installs the chat packages against web's React. Load mobile's copies so each package runs once.
  if (/^@assistant-ui\/core(\/|$)/.test(name)) {
    return resolve({ ...context, originModulePath: chatUiEntry }, name, platform);
  }
  if (/^(react|react-native|@ag-ui\/client|@assistant-ui\/react-ag-ui)(\/|$)/.test(name)) {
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

module.exports = withUniwindConfig(config, { cssEntryFile: "./global.css", dtsFile: "./uniwind-types.d.ts" });
