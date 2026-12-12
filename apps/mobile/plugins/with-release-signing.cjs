const { withAppBuildGradle } = require("expo/config-plugins");

const start = "// @generated begin ownbot-release-signing";
const end = "// @generated end ownbot-release-signing";
const block = `${start}
def ownbotSigningEnv = [
    'OWNBOT_ANDROID_KEYSTORE', 'OWNBOT_ANDROID_STORE_PASSWORD',
    'OWNBOT_ANDROID_KEY_ALIAS', 'OWNBOT_ANDROID_KEY_PASSWORD'
]
def ownbotMissingSigningEnv = ownbotSigningEnv.findAll { !System.getenv(it) }
def ownbotSigning = android.signingConfigs.maybeCreate('ownbotRelease')
if (ownbotMissingSigningEnv.isEmpty()) {
    ownbotSigning.storeFile = rootProject.file(System.getenv('OWNBOT_ANDROID_KEYSTORE'))
    ownbotSigning.storePassword = System.getenv('OWNBOT_ANDROID_STORE_PASSWORD')
    ownbotSigning.keyAlias = System.getenv('OWNBOT_ANDROID_KEY_ALIAS')
    ownbotSigning.keyPassword = System.getenv('OWNBOT_ANDROID_KEY_PASSWORD')
}
android.buildTypes.getByName('release').signingConfig = ownbotSigning
tasks.configureEach { task ->
    if (task.name in ['preReleaseBuild', 'validateSigningRelease']) {
        task.doFirst {
            if (!ownbotMissingSigningEnv.isEmpty()) {
                throw new GradleException('Release signing requires: ' + ownbotMissingSigningEnv.join(', '))
            }
            if (!ownbotSigning.storeFile.isFile()) {
                throw new GradleException('OWNBOT_ANDROID_KEYSTORE must point to a keystore file')
            }
        }
    }
}
${end}`;

module.exports = (config) => withAppBuildGradle(config, (mod) => {
  if (mod.modResults.language !== "groovy") throw new Error("OwnBot release signing requires a Groovy app build file");
  const source = mod.modResults.contents;
  const from = source.indexOf(start);
  const to = source.indexOf(end);
  if ((from < 0) !== (to < 0) || (from >= 0 && to < from)) throw new Error("OwnBot release signing block is incomplete");
  const contents = from < 0 ? source : source.slice(0, from) + source.slice(to + end.length);
  mod.modResults.contents = `${contents.trimEnd()}\n\n${block}\n`;
  return mod;
});
