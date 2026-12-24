//! Shows the OwnBot icon in the taskbar when the app runs without a system install.
//!
//! On Wayland the compositor finds a window's icon through the desktop entry named after the window's app ID. The
//! `.deb` package installs one; development builds and AppImages do not, so the app writes an entry and its icon
//! into the user's data directory. The entry shows in the app menu, so the launcher a user pins is the one the
//! running window matches.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

// GTK reports the binary name as the Wayland app ID because the app does not enable the GTK application ID.
const APP_ID: &str = "ownbot-desktop";
const ICON: &[u8] = include_bytes!("../icons/128x128.png");

/// The program to start from the entry: the AppImage file rather than its temporary mount.
pub(crate) fn executable() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok())
}

pub(crate) fn ensure(data_home: &Path, exe: &Path) -> io::Result<()> {
    if exe.starts_with("/usr") {
        return Ok(());
    }
    let icons = data_home.join("icons/hicolor/128x128/apps");
    fs::create_dir_all(&icons)?;
    write_if_changed(&icons.join(format!("{APP_ID}.png")), ICON)?;
    let apps = data_home.join("applications");
    fs::create_dir_all(&apps)?;
    write_if_changed(
        &apps.join(format!("{APP_ID}.desktop")),
        entry(exe).as_bytes(),
    )
}

fn write_if_changed(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if fs::read(path).is_ok_and(|current| current == bytes) {
        return Ok(());
    }
    fs::write(path, bytes)
}

fn entry(exe: &Path) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=OwnBot\n\
         Comment=Chat with your OwnBot bots and let them use this computer\nIcon={APP_ID}\nExec={} %u\n\
         Terminal=false\nCategories=Network;Chat;\nStartupWMClass={APP_ID}\n",
        quote(&exe.to_string_lossy())
    )
}

/// Quotes an Exec argument as the Desktop Entry Specification requires.
fn quote(value: &str) -> String {
    let mut quoted = String::from("\"");
    for c in value.chars() {
        match c {
            '"' | '`' | '$' | '\\' => {
                quoted.push('\\');
                quoted.push(c);
            }
            '%' => quoted.push_str("%%"),
            '\n' | '\r' => quoted.push(' '),
            _ => quoted.push(c),
        }
    }
    quoted.push('"');
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ownbot-entry-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn writes_the_entry_and_icon_for_an_uninstalled_build() {
        let home = scratch("write");
        ensure(&home, Path::new("/opt/My Apps/ownbot")).unwrap();
        let entry = fs::read_to_string(home.join("applications/ownbot-desktop.desktop")).unwrap();
        assert!(entry.contains("Icon=ownbot-desktop\n"));
        assert!(entry.contains("Exec=\"/opt/My Apps/ownbot\" %u\n"));
        assert!(entry.contains("StartupWMClass=ownbot-desktop\n"));
        // The menu entry a user pins must be the one the window matches, or the taskbar shows two OwnBot icons.
        assert!(!entry.contains("NoDisplay"));
        assert!(entry.contains("Categories=Network;Chat;\n"));
        let icon = fs::read(home.join("icons/hicolor/128x128/apps/ownbot-desktop.png")).unwrap();
        assert_eq!(icon, ICON);
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn leaves_system_installs_alone() {
        let home = scratch("system");
        ensure(&home, Path::new("/usr/bin/ownbot-desktop")).unwrap();
        assert!(!home.exists());
    }

    #[test]
    fn escapes_exec_arguments() {
        assert_eq!(quote(r#"/a "b"/$c`d\e%f"#), r#""/a \"b\"/\$c\`d\\e%%f""#);
    }
}
