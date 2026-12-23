use std::{
    fs, io,
    path::{Path, PathBuf},
};

use tauri::{webview::DownloadEvent, AppHandle, Manager, Webview};
use tauri_plugin_dialog::DialogExt;

use crate::{origin, Desktop};

pub(crate) struct DownloadDir(PathBuf);

impl DownloadDir {
    pub fn new(app: &AppHandle) -> io::Result<Self> {
        let parent = app.path().app_cache_dir().map_err(io::Error::other)?;
        fs::create_dir_all(&parent)?;
        let root = parent.join(format!("downloads-{:016x}", rand::random::<u64>()));
        private_dir(&root)?;
        Ok(Self(root))
    }

    pub fn cleanup(&self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Drop for DownloadDir {
    fn drop(&mut self) {
        self.cleanup();
    }
}

fn private_dir(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

pub(crate) fn handle(view: Webview, event: DownloadEvent<'_>) -> bool {
    let app = view.app_handle();
    let root = &app.state::<Desktop>().downloads.0;
    match event {
        DownloadEvent::Requested { url, destination } => {
            let Some(endpoint) = app.state::<Desktop>().server() else {
                return false;
            };
            if !view
                .url()
                .is_ok_and(|current| origin::same_origin(&endpoint, &current))
                || endpoint.origin() != url.origin()
            {
                return false;
            }
            let folder = root.join(format!("{:016x}", rand::random::<u64>()));
            if private_dir(&folder).is_err() {
                return false;
            }
            let name = destination
                .file_name()
                .unwrap_or_else(|| std::ffi::OsStr::new("OwnBot download"));
            *destination = folder.join(name);
            true
        }
        DownloadEvent::Finished {
            path: Some(path),
            success: true,
            ..
        } => {
            let path = if path.starts_with(root) {
                path
            } else {
                // Older WebKitGTK versions report the destination as a file URI.
                let Some(path) = path
                    .to_str()
                    .and_then(|value| reqwest::Url::parse(value).ok())
                    .and_then(|url| url.to_file_path().ok())
                    .filter(|path| path.starts_with(root))
                else {
                    return false;
                };
                path
            };
            let Some(folder) = path
                .parent()
                .filter(|dir| dir.parent() == Some(root.as_path()))
                .map(Path::to_path_buf)
            else {
                return false;
            };
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            let app = app.clone();
            app.dialog()
                .file()
                .set_title("Save OwnBot download")
                .set_file_name(name)
                .save_file({
                    let app = app.clone();
                    move |destination| {
                        if let Some(target) = destination.and_then(|value| value.into_path().ok()) {
                            if save(&path, &target).is_err() {
                                app.dialog()
                                    .message("OwnBot could not save the download.")
                                    .show(|_| {});
                            }
                        }
                        let _ = fs::remove_dir_all(folder);
                    }
                });
            true
        }
        _ => true,
    }
}

fn save(source: &Path, target: &Path) -> io::Result<()> {
    let temp = target.with_file_name(format!(
        ".ownbot-download-{:016x}.tmp",
        rand::random::<u64>()
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let result = (|| {
        io::copy(&mut fs::File::open(source)?, &mut file)?;
        file.sync_all()?;
        fs::rename(&temp, target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}
