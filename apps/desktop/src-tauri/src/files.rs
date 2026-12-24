use std::{
    collections::VecDeque,
    io,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::mpsc,
};

use crate::computer::{Frame, Request};

pub(crate) const CHUNK: usize = 256 * 1024;
const MAX_ENTRIES: usize = 256;
const SAFE_INTEGER: u64 = (1 << 53) - 1;
const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FileError {
    Offline,
    SharingOff,
    UpdateDesktop,
    Timeout,
    Denied,
    NotFound,
    Ambiguous,
    NoChange,
    ChangedOnDisk,
    NotEmpty,
    PermissionDenied,
    IsDirectory,
    NotAFile,
    Exists,
    DiskFull,
    IoError,
    BinaryFile,
    InvalidData,
    ChecksumMismatch,
    UserTookOver,
    PortalDenied,
    PortalUnavailable,
    WindowsUnsupported,
    WindowNotFound,
    WindowsFailed,
    UiTreeOff,
    UiUnavailable,
    UiStale,
    UiActionFailed,
    PasswordEntry,
}

impl From<io::Error> for FileError {
    fn from(error: io::Error) -> Self {
        match error.raw_os_error() {
            Some(19) => Self::NotAFile,
            Some(39) => Self::NotEmpty,
            Some(21) => Self::IsDirectory,
            Some(28 | 122) => Self::DiskFull,
            _ => match error.kind() {
                io::ErrorKind::NotFound => Self::NotFound,
                io::ErrorKind::PermissionDenied => Self::PermissionDenied,
                io::ErrorKind::AlreadyExists => Self::Exists,
                io::ErrorKind::IsADirectory => Self::IsDirectory,
                io::ErrorKind::StorageFull => Self::DiskFull,
                io::ErrorKind::WouldBlock => Self::ChangedOnDisk,
                _ => Self::IoError,
            },
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Mode {
    Create,
    Overwrite,
    Append,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Encoding {
    Text,
    Base64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    File,
    Directory,
    Other,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Entry {
    pub name: String,
    kind: Kind,
    size: u64,
    modified_at: Option<u64>,
}

fn entry(name: String, metadata: &std::fs::Metadata) -> Entry {
    Entry {
        name,
        kind: if metadata.is_file() {
            Kind::File
        } else if metadata.is_dir() {
            Kind::Directory
        } else {
            Kind::Other
        },
        size: metadata.len().min(SAFE_INTEGER),
        modified_at: metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .and_then(|age| u64::try_from(age.as_millis()).ok())
            .filter(|value| *value <= SAFE_INTEGER),
    }
}

pub(crate) fn expand(path: &str, home: Option<PathBuf>) -> Result<PathBuf, FileError> {
    if path == "~" || path.starts_with("~/") {
        let mut home = home.ok_or(FileError::NotFound)?;
        if path.len() > 2 {
            home.push(path[2..].trim_start_matches('/'));
        }
        return Ok(home);
    }
    if path.is_empty() || path.contains('\0') {
        return Err(FileError::InvalidData);
    }
    Ok(PathBuf::from(path))
}

pub(crate) fn regular(metadata: &std::fs::Metadata) -> Result<(), FileError> {
    if metadata.is_file() {
        return Ok(());
    }
    Err(if metadata.is_dir() {
        FileError::IsDirectory
    } else {
        FileError::NotAFile
    })
}

async fn open_file(path: &Path) -> Result<fs::File, FileError> {
    regular(&fs::metadata(path).await?)?;
    // Linux O_NONBLOCK prevents a concurrent replacement by a FIFO from blocking open.
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(0o4000)
        .open(path)
        .await?;
    regular(&file.metadata().await?)?;
    Ok(file)
}

async fn list(path: &Path, depth: u8, hidden: bool) -> Result<Frame, FileError> {
    if !(1..=3).contains(&depth) {
        return Err(FileError::InvalidData);
    }
    let root = fs::canonicalize(path).await?;
    let mut directories = VecDeque::from([(path.to_owned(), 1, vec![root])]);
    let mut entries = Vec::new();
    let mut count = 0;
    let mut json_bytes = 0;
    let mut truncated = false;
    while let Some((directory, level, ancestors)) = directories.pop_front() {
        let mut children = fs::read_dir(&directory).await?;
        while let Some(child) = children.next_entry().await? {
            if !hidden && child.file_name().as_encoded_bytes().starts_with(b".") {
                continue;
            }
            count += 1;
            if truncated || entries.len() >= MAX_ENTRIES {
                truncated = true;
                continue;
            }
            let child = child.path();
            let name = child
                .strip_prefix(path)
                .unwrap_or(&child)
                .to_string_lossy()
                .into_owned();
            let item = match fs::metadata(&child).await {
                Ok(metadata) => entry(name, &metadata),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    match fs::symlink_metadata(&child).await {
                        Ok(metadata) => entry(name, &metadata),
                        Err(error) if error.kind() == io::ErrorKind::NotFound => {
                            count -= 1;
                            continue;
                        }
                        Err(error) => return Err(error.into()),
                    }
                }
                Err(error) => return Err(error.into()),
            };
            json_bytes += serde_json::to_vec(&item)
                .map_err(|_| FileError::IoError)?
                .len()
                + 1;
            if json_bytes > CHUNK {
                truncated = true;
                continue;
            }
            if matches!(item.kind, Kind::Directory) && level < depth {
                let canonical = fs::canonicalize(&child).await?;
                if !ancestors.contains(&canonical) {
                    let mut branch = ancestors.clone();
                    branch.push(canonical);
                    directories.push_back((child, level + 1, branch));
                }
            }
            entries.push(item);
        }
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(Frame::List {
        entries,
        count,
        truncated,
    })
}

pub(crate) fn checksum(hash: Sha256) -> String {
    use std::fmt::Write;
    let mut result = String::with_capacity(64);
    for byte in hash.finalize().iter() {
        write!(result, "{byte:02x}").expect("formatting a string");
    }
    result
}

pub(crate) fn encode(bytes: &[u8]) -> String {
    let mut result = String::with_capacity(4 * bytes.len().div_ceil(3));
    for part in bytes.chunks(3) {
        let a = part[0] as usize;
        let b = *part.get(1).unwrap_or(&0) as usize;
        let c = *part.get(2).unwrap_or(&0) as usize;
        result.push(BASE64[a >> 2] as char);
        result.push(BASE64[((a & 3) << 4) | (b >> 4)] as char);
        result.push(if part.len() > 1 {
            BASE64[((b & 15) << 2) | (c >> 6)] as char
        } else {
            '='
        });
        result.push(if part.len() > 2 {
            BASE64[c & 63] as char
        } else {
            '='
        });
    }
    result
}

fn decode(value: &str) -> Result<Vec<u8>, FileError> {
    fn digit(value: u8) -> Result<u8, FileError> {
        Ok(match value {
            b'A'..=b'Z' => value - b'A',
            b'a'..=b'z' => value - b'a' + 26,
            b'0'..=b'9' => value - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err(FileError::InvalidData),
        })
    }
    if !value.len().is_multiple_of(4) || value.len() > 4 * CHUNK.div_ceil(3) {
        return Err(FileError::InvalidData);
    }
    let mut bytes = Vec::with_capacity(value.len() / 4 * 3);
    let (parts, _) = value.as_bytes().as_chunks::<4>();
    for (index, part) in parts.iter().enumerate() {
        let a = digit(part[0])?;
        let b = digit(part[1])?;
        bytes.push(a << 2 | b >> 4);
        if part[2] == b'=' && part[3] == b'=' && b & 15 == 0 && (index + 1) * 4 == value.len() {
            break;
        }
        let c = digit(part[2])?;
        bytes.push(b << 4 | c >> 2);
        if part[3] == b'=' && c & 3 == 0 && (index + 1) * 4 == value.len() {
            break;
        }
        bytes.push(c << 6 | digit(part[3])?);
    }
    if bytes.len() > CHUNK {
        return Err(FileError::InvalidData);
    }
    Ok(bytes)
}

async fn read(
    path: &Path,
    offset: u64,
    length: usize,
    encoding: Encoding,
) -> Result<Frame, FileError> {
    if length > CHUNK || offset > SAFE_INTEGER {
        return Err(FileError::InvalidData);
    }
    let mut file = open_file(path).await?;
    if offset != 0 {
        file.seek(io::SeekFrom::Start(offset)).await?;
    }
    let mut bytes = Vec::with_capacity(length + 1);
    file.take((length + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    let physical_eof = bytes.len() <= length;
    bytes.truncate(length);
    let (data, used) = match encoding {
        Encoding::Base64 => (encode(&bytes), bytes.len()),
        Encoding::Text => {
            let text = match std::str::from_utf8(&bytes) {
                Ok(text) => text,
                Err(error)
                    if error.error_len().is_none() && error.valid_up_to() != 0 && !physical_eof =>
                {
                    std::str::from_utf8(&bytes[..error.valid_up_to()])
                        .map_err(|_| FileError::BinaryFile)?
                }
                Err(_) => return Err(FileError::BinaryFile),
            };
            if text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            {
                return Err(FileError::BinaryFile);
            }
            let mut end = text.len();
            if serde_json::to_vec(text)
                .map_err(|_| FileError::IoError)?
                .len()
                > CHUNK
            {
                end = CHUNK / 2;
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
            }
            (text[..end].to_string(), end)
        }
    };
    Ok(Frame::Read {
        data,
        bytes: used,
        eof: physical_eof && used == bytes.len(),
        sha256: None,
        next_line: None,
        total_lines: None,
    })
}

pub(crate) struct Temp(pub(crate) PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn destination(
    path: &Path,
    mode: Mode,
    create_parents: bool,
) -> Result<(PathBuf, Option<std::fs::Metadata>), FileError> {
    let mut target = path.to_owned();
    for _ in 0..40 {
        match fs::symlink_metadata(&target).await {
            Ok(metadata) if metadata.is_symlink() => {
                if mode == Mode::Create {
                    return Err(FileError::Exists);
                }
                let link = fs::read_link(&target).await?;
                target = target.parent().ok_or(FileError::IoError)?.join(link);
            }
            Ok(metadata) => {
                regular(&metadata)?;
                if mode == Mode::Create {
                    return Err(FileError::Exists);
                }
                return Ok((target, Some(metadata)));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if create_parents {
                    if let Some(parent) = target
                        .parent()
                        .filter(|parent| !parent.as_os_str().is_empty())
                    {
                        fs::create_dir_all(parent).await?;
                    }
                }
                return Ok((target, None));
            }
            Err(error) => return Err(error.into()),
        }
    }
    Err(FileError::IoError)
}

pub(crate) enum Input {
    Ack(u64),
    Data(u64, String),
    End,
}

pub(crate) async fn run(
    request: Request,
    rx: &mut mpsc::Receiver<Input>,
    tx: &mpsc::Sender<Frame>,
    commit: impl Fn(&dyn Fn() -> io::Result<()>) -> Result<(), FileError>,
) -> Result<Frame, FileError> {
    let path = |path: &str| expand(path, std::env::var_os("HOME").map(PathBuf::from));
    match request {
        Request::Ping => {
            let at = std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            Ok(Frame::Ping { ok: true, at })
        }
        // The connection routes these to the command, file tool and screen handlers before this point.
        Request::Command(_)
        | Request::CommandOutput(_)
        | Request::CommandStop(_)
        | Request::Edit(_)
        | Request::Patch(_)
        | Request::Find(_)
        | Request::Search(_)
        | Request::Delete(_)
        | Request::Move(_)
        | Request::ScreenCapture { .. }
        | Request::ScreenInput(_)
        | Request::UiTree(_)
        | Request::WindowsList(_)
        | Request::WindowsActivate(_)
        | Request::ScreenWatch { .. }
        | Request::ScreenEnd { .. } => Err(FileError::InvalidData),
        Request::List {
            path: input,
            depth,
            include_hidden,
        } => {
            list(
                &path(&input)?,
                depth.unwrap_or(1),
                include_hidden.unwrap_or(false),
            )
            .await
        }
        Request::Stat { path: input } => {
            let path = path(&input)?;
            let name = path
                .file_name()
                .unwrap_or(path.as_os_str())
                .to_string_lossy()
                .into_owned();
            Ok(Frame::Stat(entry(name, &fs::metadata(path).await?)))
        }
        Request::Read {
            path: input,
            offset,
            length,
            encoding,
            ..
        } => {
            read(
                &path(&input)?,
                offset.unwrap_or(0),
                length.unwrap_or(CHUNK),
                encoding.unwrap_or(Encoding::Text),
            )
            .await
        }
        Request::Upload { path: input } => {
            let mut file = open_file(&path(&input)?).await?;
            let mut bytes = vec![0; CHUNK];
            let mut sent = 0;
            let mut seq = 0;
            let mut hash = Sha256::new();
            loop {
                let size = file.read(&mut bytes).await?;
                if size == 0 {
                    break;
                }
                hash.update(&bytes[..size]);
                sent += size as u64;
                tx.send(Frame::Data {
                    seq,
                    chunk: encode(&bytes[..size]),
                })
                .await
                .map_err(|_| FileError::Offline)?;
                if !matches!(rx.recv().await, Some(Input::Ack(value)) if value == seq) {
                    return Err(FileError::InvalidData);
                }
                seq += 1;
            }
            Ok(Frame::Done {
                bytes: sent,
                sha256: checksum(hash),
            })
        }
        Request::Write {
            path: input,
            mode,
            encoding,
            data,
            create_parents,
        } => {
            let data = match encoding {
                Encoding::Text => data.into_bytes(),
                Encoding::Base64 => decode(&data)?,
            };
            if data.len() > CHUNK {
                return Err(FileError::InvalidData);
            }
            let destination = path(&input)?;
            match Output::open(&destination, mode, create_parents.unwrap_or(false)).await {
                Ok(mut output) => {
                    output.file.write_all(&data).await?;
                    output.finish(commit).await?;
                }
                // A writable existing file can sit in a directory the account cannot write,
                // or allow appends without allowing reads. Only small inline writes can use it.
                Err(FileError::PermissionDenied) if mode != Mode::Create => {
                    regular(&fs::metadata(&destination).await?)?;
                    commit(&|| inline_write(&destination, mode, &data))?;
                }
                Err(error) => return Err(error),
            }
            Ok(Frame::Write {
                bytes: data.len() as u64,
            })
        }
        Request::Download {
            path: input,
            mode,
            create_parents,
            bytes,
            sha256,
        } => {
            let mut output =
                Output::open(&path(&input)?, mode, create_parents.unwrap_or(false)).await?;
            tx.send(Frame::Ready)
                .await
                .map_err(|_| FileError::Offline)?;
            let mut received = 0;
            let mut seq = 0;
            let mut hash = Sha256::new();
            loop {
                match rx.recv().await {
                    Some(Input::Data(index, chunk)) if index == seq => {
                        let decoded = decode(&chunk)?;
                        received += decoded.len() as u64;
                        if decoded.is_empty() || received > bytes {
                            return Err(FileError::ChecksumMismatch);
                        }
                        hash.update(&decoded);
                        output.file.write_all(&decoded).await?;
                        tx.send(Frame::Ack { seq })
                            .await
                            .map_err(|_| FileError::Offline)?;
                        seq += 1;
                    }
                    Some(Input::End) => break,
                    _ => return Err(FileError::InvalidData),
                }
            }
            if received != bytes || checksum(hash) != sha256 {
                return Err(FileError::ChecksumMismatch);
            }
            output.finish(commit).await?;
            Ok(Frame::Done { bytes, sha256 })
        }
    }
}

fn inline_write(path: &Path, mode: Mode, data: &[u8]) -> io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .append(mode == Mode::Append)
        .custom_flags(0o4000)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(if metadata.is_dir() {
            io::Error::from_raw_os_error(21)
        } else {
            io::Error::from_raw_os_error(19)
        });
    }
    if mode == Mode::Overwrite {
        file.set_len(0)?;
    }
    file.write_all(data)
}

struct Output {
    temp: Temp,
    target: PathBuf,
    file: fs::File,
    mode: Mode,
    original: Option<std::fs::Metadata>,
}

impl Output {
    async fn open(path: &Path, mode: Mode, parents: bool) -> Result<Self, FileError> {
        let (target, prior) = destination(path, mode, parents).await?;
        let parent = target
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let target = fs::canonicalize(parent)
            .await?
            .join(target.file_name().ok_or(FileError::IoError)?);
        let name = format!(".ownbot-{:032x}.part", rand::random::<u128>());
        let partial = target.with_file_name(name);
        // Open synchronously so cancellation cannot leave a created file without its cleanup guard.
        use std::os::unix::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&partial)?;
        let temp = Temp(partial);
        let mut file = fs::File::from_std(file);
        if let Some(prior) = &prior {
            // Respect write access on existing files even when the parent allows renames.
            let writable = fs::OpenOptions::new()
                .write(true)
                .custom_flags(0o4000)
                .open(&target)
                .await?;
            regular(&writable.metadata().await?)?;
            if mode == Mode::Append {
                tokio::io::copy(&mut open_file(&target).await?, &mut file).await?;
            }
            file.set_permissions(prior.permissions()).await?;
        }
        Ok(Self {
            temp,
            target,
            file,
            mode,
            original: prior,
        })
    }

    async fn finish(
        mut self,
        commit: impl Fn(&dyn Fn() -> io::Result<()>) -> Result<(), FileError>,
    ) -> Result<(), FileError> {
        self.file.flush().await?;
        self.file.sync_all().await?;
        commit(&|| {
            if self.mode == Mode::Create {
                std::fs::hard_link(&self.temp.0, &self.target)
            } else {
                // Reject replacements and concurrent edits while the temporary copy was in flight.
                use std::os::unix::fs::MetadataExt;
                let same = match (&self.original, std::fs::symlink_metadata(&self.target)) {
                    (None, Err(error)) if error.kind() == io::ErrorKind::NotFound => {
                        return std::fs::hard_link(&self.temp.0, &self.target);
                    }
                    (Some(previous), Ok(current)) => {
                        current.is_file()
                            && previous.dev() == current.dev()
                            && previous.ino() == current.ino()
                            && previous.ctime() == current.ctime()
                            && previous.ctime_nsec() == current.ctime_nsec()
                    }
                    _ => false,
                };
                if !same {
                    return Err(io::Error::other("The destination changed during the write"));
                }
                std::fs::rename(&self.temp.0, &self.target)
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::{fs::symlink, net::UnixListener};

    struct Folder(PathBuf);
    impl Folder {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("ownbot-files-test-{:032x}", rand::random::<u128>()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn commit(operation: &dyn Fn() -> io::Result<()>) -> Result<(), FileError> {
        operation().map_err(Into::into)
    }

    fn path(file: &Path) -> String {
        file.to_str().unwrap().into()
    }

    #[tokio::test]
    async fn lists_and_stats_files_and_symlinks_and_filters_hidden_entries() {
        let folder = Folder::new();
        let file = folder.0.join("note.txt");
        fs::write(&file, "sample").await.unwrap();
        fs::write(folder.0.join(".hidden"), "hidden").await.unwrap();
        symlink(&file, folder.0.join("link")).unwrap();
        fs::create_dir(folder.0.join("sub")).await.unwrap();
        fs::write(folder.0.join("sub/item"), "hello").await.unwrap();
        let Frame::List {
            entries,
            count,
            truncated,
        } = list(&folder.0, 2, false).await.unwrap()
        else {
            panic!("expected list")
        };
        assert!(!truncated);
        assert_eq!(count, 4);
        assert_eq!(
            entries
                .iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            ["link", "note.txt", "sub", "sub/item"]
        );
        assert!(entries[0].modified_at.is_some());
        let (_, mut rx) = mpsc::channel(1);
        let (tx, _) = mpsc::channel(1);
        let stat = run(
            Request::Stat {
                path: path(&folder.0.join("link")),
            },
            &mut rx,
            &tx,
            commit,
        )
        .await
        .unwrap();
        assert!(matches!(
            stat,
            Frame::Stat(Entry {
                size: 6,
                kind: Kind::File,
                ..
            })
        ));
        for index in 0..MAX_ENTRIES {
            fs::write(folder.0.join(format!("file-{index}")), [])
                .await
                .unwrap();
        }
        assert!(
            matches!(list(&folder.0, 1, true).await.unwrap(), Frame::List { truncated: true, count, .. } if count == MAX_ENTRIES as u64 + 4)
        );
    }

    #[tokio::test]
    async fn reads_text_ranges_and_binary() {
        let folder = Folder::new();
        let file = folder.0.join("file");
        fs::write(&file, "one résumé").await.unwrap();
        assert!(
            matches!(read(&file, 4, 4, Encoding::Text).await.unwrap(), Frame::Read { data, bytes: 4, eof: false, .. } if data == "rés")
        );
        assert!(
            matches!(read(&file, 4, 2, Encoding::Text).await.unwrap(), Frame::Read { data, bytes: 1, eof: false, .. } if data == "r")
        );
        fs::write(&file, [0, 255, 10]).await.unwrap();
        assert!(matches!(
            read(&file, 0, 3, Encoding::Text).await,
            Err(FileError::BinaryFile)
        ));
        assert!(
            matches!(read(&file, 1, 2, Encoding::Base64).await.unwrap(), Frame::Read { data, bytes: 2, eof: true, .. } if data == "/wo=")
        );
        assert!(matches!(
            read(&file, 0, CHUNK + 1, Encoding::Base64).await,
            Err(FileError::InvalidData)
        ));
    }

    #[tokio::test]
    async fn creates_overwrites_appends_and_detects_existing_or_changed_destinations() {
        let folder = Folder::new();
        let file = folder.0.join("parent/file");
        for (mode, text, expected) in [
            (Mode::Create, "start", "start"),
            (Mode::Append, " more", "start more"),
            (Mode::Overwrite, "end", "end"),
        ] {
            let mut output = Output::open(&file, mode, true).await.unwrap();
            output.file.write_all(text.as_bytes()).await.unwrap();
            output.finish(commit).await.unwrap();
            assert_eq!(fs::read_to_string(&file).await.unwrap(), expected);
        }
        assert!(matches!(
            Output::open(&file, Mode::Create, false).await,
            Err(FileError::Exists)
        ));
        let output = Output::open(&file, Mode::Append, false).await.unwrap();
        fs::write(&file, "concurrent edit").await.unwrap();
        assert!(matches!(
            output.finish(commit).await,
            Err(FileError::IoError)
        ));
        assert_eq!(fs::read_to_string(&file).await.unwrap(), "concurrent edit");
        assert_eq!(
            FileError::from(io::Error::from_raw_os_error(13)),
            FileError::PermissionDenied
        );
        assert_eq!(
            FileError::from(io::Error::from_raw_os_error(28)),
            FileError::DiskFull
        );
    }

    #[tokio::test]
    async fn refuses_special_files_and_expands_the_home_directory() {
        let folder = Folder::new();
        let socket = folder.0.join("socket");
        let _listener = UnixListener::bind(&socket).unwrap();
        assert!(matches!(open_file(&socket).await, Err(FileError::NotAFile)));
        assert!(matches!(
            Output::open(&socket, Mode::Overwrite, false).await,
            Err(FileError::NotAFile)
        ));
        assert!(matches!(
            open_file(&folder.0).await,
            Err(FileError::IsDirectory)
        ));
        assert_eq!(
            expand("~/note", Some(folder.0.clone())).unwrap(),
            folder.0.join("note")
        );
        assert_eq!(expand("~", Some(folder.0.clone())).unwrap(), folder.0);
        assert_eq!(
            expand("~other/note", None).unwrap(),
            Path::new("~other/note")
        );
    }

    #[tokio::test]
    async fn download_publishes_only_after_verification_and_cleans_up_on_mismatch_or_cancel() {
        let folder = Folder::new();
        let file = folder.0.join("destination");
        let checksum = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        fs::write(&file, "previous").await.unwrap();
        for digest in ["wrong", "cancel", checksum] {
            let (input, mut rx) = mpsc::channel(1);
            let (output, mut frames) = mpsc::channel(1);
            let request = Request::Download {
                path: path(&file),
                mode: Mode::Overwrite,
                create_parents: None,
                bytes: 5,
                sha256: digest.into(),
            };
            let job = tokio::spawn(async move { run(request, &mut rx, &output, commit).await });
            assert!(matches!(frames.recv().await, Some(Frame::Ready)));
            let mut directory = fs::read_dir(&folder.0).await.unwrap();
            let temporary = loop {
                let entry = directory.next_entry().await.unwrap().unwrap().path();
                if entry != file {
                    break entry;
                }
            };
            assert!(temporary.to_string_lossy().ends_with(".part"));
            assert_eq!(fs::read_to_string(&file).await.unwrap(), "previous");
            input
                .send(Input::Data(0, encode(b"hello")))
                .await
                .ok()
                .unwrap();
            assert!(matches!(frames.recv().await, Some(Frame::Ack { seq: 0 })));
            assert_eq!(fs::read_to_string(&file).await.unwrap(), "previous");
            if digest == "cancel" {
                job.abort();
                assert!(matches!(job.await, Err(error) if error.is_cancelled()));
            } else {
                input.send(Input::End).await.ok().unwrap();
                let frame = job.await.unwrap();
                if digest == "wrong" {
                    assert!(matches!(frame, Err(FileError::ChecksumMismatch)));
                    assert_eq!(fs::read_to_string(&file).await.unwrap(), "previous");
                } else {
                    assert!(matches!(frame, Ok(Frame::Done { bytes: 5, .. })));
                    assert_eq!(fs::read_to_string(&file).await.unwrap(), "hello");
                }
            }
            assert!(!temporary.exists());
        }
    }
}
