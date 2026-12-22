use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use serde::{Deserialize, Serialize};

const LABEL_LIMIT: usize = 80;
const PATH_LIMIT: usize = 512;
static CONTROLS: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"[\p{Cc}\p{Cf}]").unwrap());

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SystemInfo {
    platform: String,
    os: String,
    desktop: String,
    session: String,
    home: String,
    shell: String,
    user: String,
    folders: Folders,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Folders {
    #[serde(skip_serializing_if = "Option::is_none")]
    desktop: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    documents: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    downloads: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    music: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pictures: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    videos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    public_share: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    templates: Option<String>,
}

fn label(value: &str) -> String {
    let clean = CONTROLS.replace_all(value, "");
    let mut units = 0;
    for (index, ch) in clean.char_indices() {
        units += ch.len_utf16();
        if units > LABEL_LIMIT {
            return clean[..index].to_owned();
        }
    }
    clean.into_owned()
}

fn wire_path(path: &Path, home: Option<&Path>) -> Option<String> {
    let value = match home.and_then(|home| path.strip_prefix(home).ok()) {
        Some(relative) if relative.as_os_str().is_empty() => return None,
        Some(relative) => format!("~/{}", relative.to_str()?),
        None => path.to_str()?.to_owned(),
    };
    (value.encode_utf16().count() <= PATH_LIMIT && !CONTROLS.is_match(&value)).then_some(value)
}

/// The person's XDG user folders as `dirs` resolves them; a folder set to home itself is left out.
fn user_folders(home: &Path) -> Folders {
    let folder = |path: Option<PathBuf>| path.and_then(|path| wire_path(&path, Some(home)));
    Folders {
        desktop: folder(dirs::desktop_dir()),
        documents: folder(dirs::document_dir()),
        downloads: folder(dirs::download_dir()),
        music: folder(dirs::audio_dir()),
        pictures: folder(dirs::picture_dir()),
        videos: folder(dirs::video_dir()),
        public_share: folder(dirs::public_dir()),
        templates: folder(dirs::template_dir()),
    }
}

pub(crate) fn collect() -> Option<SystemInfo> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let folders = home.as_deref().map(user_folders);
    let os_release = fs::read_to_string("/etc/os-release").unwrap_or_default();
    let os = os_release
        .lines()
        .find_map(|line| line.strip_prefix("PRETTY_NAME="))
        .map(|value| value.trim().trim_matches(['"', '\'']).to_owned());
    let shell = env::var("SHELL").ok();
    Some(SystemInfo {
        platform: "linux".into(),
        os: label(os.as_deref().unwrap_or("Linux")),
        desktop: label(&env::var("XDG_CURRENT_DESKTOP").unwrap_or_default()),
        session: match env::var("XDG_SESSION_TYPE").as_deref() {
            Ok("wayland") => "wayland",
            Ok("x11") => "x11",
            _ => "unknown",
        }
        .into(),
        home: home
            .as_deref()
            .and_then(|path| wire_path(path, None))
            .unwrap_or_default(),
        shell: label(
            shell
                .as_deref()
                .and_then(|path| Path::new(path).file_name()?.to_str())
                .unwrap_or_default(),
        ),
        user: label(
            &env::var("LOGNAME")
                .or_else(|_| env::var("USER"))
                .unwrap_or_default(),
        ),
        folders: folders.unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_under_home_use_a_tilde_and_home_itself_is_left_out() {
        let home = Path::new("/home/sample");
        assert_eq!(
            wire_path(&home.join("Téléchargements"), Some(home)).as_deref(),
            Some("~/Téléchargements")
        );
        assert_eq!(
            wire_path(Path::new("/media/sample/Music #1"), Some(home)).as_deref(),
            Some("/media/sample/Music #1")
        );
        assert_eq!(wire_path(home, Some(home)), None);
        assert_eq!(wire_path(&home.join("bad\u{7}name"), Some(home)), None);
    }

    #[test]
    fn labels_drop_control_characters_and_stay_short() {
        assert_eq!(label("KDE\u{1b}[31m"), "KDE[31m");
        assert_eq!(label(&"x".repeat(200)).len(), LABEL_LIMIT);
    }
}
