use std::{
    ffi::CString,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use globset::{Glob, GlobMatcher};
use ignore::WalkBuilder;
use regex::bytes::RegexBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    computer::{Frame, Request},
    files::{self, Encoding, FileError, Temp},
    patch,
};

pub(crate) const PAGE_BYTES: usize = 44 * 1024;
const SAFE_INTEGER: u64 = (1 << 53) - 1;
pub(crate) type Commit<'a> = dyn Fn(&dyn Fn() -> io::Result<()>) -> Result<(), FileError> + 'a;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ErrorReason {
    ExactText,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EditRequest {
    pub(crate) path: String,
    edits: Vec<Edit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_sha256: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    old_string: String,
    new_string: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    replace_all: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FindRequest {
    pattern: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_ignored: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_results: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor: Option<usize>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SearchRequest {
    pattern: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    glob: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    case_insensitive: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    multiline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_mode: Option<SearchMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_before: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_after: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_ignored: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_results: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_binary: Option<bool>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum SearchMode {
    Content,
    Files,
    Count,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeleteRequest {
    pub(crate) path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    recursive: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MoveRequest {
    pub(crate) path: String,
    pub(crate) target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    overwrite: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    create_parents: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Found {
    path: String,
    modified_at: Option<u64>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Hit {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    after: Option<Vec<String>>,
}

pub(crate) fn path(input: &str) -> Result<PathBuf, FileError> {
    if !valid_text(input, 4096) {
        return Err(FileError::InvalidData);
    }
    files::expand(input, std::env::var_os("HOME").map(PathBuf::from))
}

fn valid_text(text: &str, limit: usize) -> bool {
    !text.is_empty() && text.encode_utf16().count() <= limit && !text.contains('\0')
}

pub(crate) fn handles(request: &Request) -> bool {
    match request {
        Request::Read {
            start_line,
            line_count,
            encoding,
            offset,
            length,
            ..
        } => {
            start_line.is_some()
                || line_count.is_some()
                || (encoding.is_none() && offset.is_none() && length.is_none())
        }
        Request::Edit(_)
        | Request::Patch(_)
        | Request::Find(_)
        | Request::Search(_)
        | Request::Delete(_)
        | Request::Move(_) => true,
        _ => false,
    }
}

pub(crate) fn run(
    request: Request,
    commit: impl Fn(&dyn Fn() -> io::Result<()>) -> Result<(), FileError>,
) -> Result<Frame, FileError> {
    let check = || commit(&|| Ok(()));
    match request {
        Request::Read {
            path: input,
            offset: None,
            length: None,
            encoding: None | Some(Encoding::Text),
            start_line,
            line_count,
        } => read_lines(
            &path(&input)?,
            start_line.unwrap_or(1),
            line_count.unwrap_or(2000),
            check,
        ),
        Request::Edit(request) => edit(request, &commit),
        Request::Patch(request) => patch::apply(request, &commit),
        Request::Find(request) => find(request, check),
        Request::Search(request) => search(request, check),
        Request::Delete(request) => delete(request, &commit),
        Request::Move(request) => move_path(request, &commit),
        _ => Err(FileError::InvalidData),
    }
}

pub(crate) fn open(path: &Path, write: bool) -> Result<File, FileError> {
    files::regular(&fs::metadata(path)?)?;
    let file = OpenOptions::new()
        .read(true)
        .write(write)
        .custom_flags(0o4000)
        .open(path)?;
    files::regular(&file.metadata()?)?;
    Ok(file)
}

fn json_bytes(value: &impl Serialize) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |bytes| bytes.len())
}

fn preview(text: &str, chars: usize) -> String {
    match text.char_indices().nth(chars) {
        Some((end, _)) => format!("{}… [line truncated]", &text[..end]),
        None => text.into(),
    }
}

fn read_lines(
    path: &Path,
    start: u64,
    count: u64,
    check: impl Fn() -> Result<(), FileError>,
) -> Result<Frame, FileError> {
    if !(1..=SAFE_INTEGER).contains(&start) || !(1..=2000).contains(&count) {
        return Err(FileError::InvalidData);
    }
    let mut reader = BufReader::new(open(path, false)?);
    let mut hash = Sha256::new();
    let mut data = String::new();
    let (mut line, mut line_bytes, mut budget) = (0, 0, 0);
    let mut prefix = Vec::new();
    let mut next_line = None;
    loop {
        check()?;
        let buf = reader.fill_buf()?;
        if buf.is_empty() && line_bytes == 0 {
            break;
        }
        let newline = buf.iter().position(|&byte| byte == b'\n');
        let len = newline.map_or(buf.len(), |end| end + 1);
        let chunk = &buf[..len];
        hash.update(chunk);
        line_bytes += len;
        if line + 1 >= start && next_line.is_none() {
            prefix.extend_from_slice(&chunk[..len.min(8004 - prefix.len())]);
        }
        reader.consume(len);
        if newline.is_none() && len != 0 {
            continue;
        }
        line += 1;
        if line >= start && next_line.is_none() {
            // The retained prefix has room for 2001 UTF-8 scalars. It may end mid-scalar.
            let text = match std::str::from_utf8(&prefix) {
                Ok(text) => text,
                Err(error) if error.error_len().is_none() && prefix.len() < line_bytes => {
                    std::str::from_utf8(&prefix[..error.valid_up_to()])
                        .map_err(|_| FileError::BinaryFile)?
                }
                Err(_) => return Err(FileError::BinaryFile),
            };
            if text.contains('\0') {
                return Err(FileError::BinaryFile);
            }
            let rendered = format!(
                "{line:6}\t{}\n",
                preview(text.trim_end_matches(['\r', '\n']), 2000)
            );
            let size = json_bytes(&rendered);
            if line - start >= count || budget + size > PAGE_BYTES {
                next_line = Some(line);
            } else {
                budget += size;
                data.push_str(&rendered);
            }
        }
        line_bytes = 0;
        prefix.clear();
    }
    Ok(Frame::Read {
        bytes: data.len(),
        data,
        eof: next_line.is_none(),
        sha256: Some(files::checksum(hash)),
        total_lines: Some(line),
        next_line,
    })
}

pub(crate) fn unchanged(path: &Path, original: &Metadata) -> io::Result<()> {
    let same = fs::symlink_metadata(path).is_ok_and(|now| {
        now.dev() == original.dev()
            && now.ino() == original.ino()
            && now.ctime() == original.ctime()
            && now.ctime_nsec() == original.ctime_nsec()
    });
    if same {
        Ok(())
    } else {
        Err(io::ErrorKind::WouldBlock.into())
    }
}

pub(crate) fn stage(
    path: &Path,
    data: &[u8],
    metadata: Option<&Metadata>,
) -> Result<Temp, FileError> {
    let temp = path.with_file_name(format!(".ownbot-{:032x}.part", rand::random::<u128>()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(if metadata.is_some() { 0o600 } else { 0o666 })
        .open(&temp)?;
    let guard = Temp(temp);
    file.write_all(data)?;
    if let Some(metadata) = metadata {
        file.set_permissions(metadata.permissions())?;
    }
    file.sync_all()?;
    Ok(guard)
}

fn edit(request: EditRequest, commit: &Commit<'_>) -> Result<Frame, FileError> {
    let encoded = json_bytes(&request);
    if request.edits.is_empty()
        || request.edits.len() > 100
        || encoded > 48 * 1024
        || request.expected_sha256.as_ref().is_some_and(|hash| {
            hash.len() != 64
                || !hash
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        })
    {
        return Err(FileError::InvalidData);
    }
    let destination = fs::canonicalize(path(&request.path)?)?;
    let mut file = open(&destination, true)?;
    let metadata = file.metadata()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    if request
        .expected_sha256
        .is_some_and(|expect| expect != files::checksum(Sha256::new().chain_update(&bytes)))
    {
        return Err(FileError::ChangedOnDisk);
    }
    let original = String::from_utf8(bytes).map_err(|_| FileError::BinaryFile)?;
    let mut updated = original.clone();
    for edit in request.edits {
        commit(&|| Ok(()))?;
        if edit.old_string.is_empty() {
            return Err(FileError::InvalidData);
        }
        let Some((first, _)) = updated.match_indices(&edit.old_string).next() else {
            return Ok(Frame::Error {
                code: FileError::NotFound,
                matches: None,
                lines: None,
                reason: Some(ErrorReason::ExactText),
            });
        };
        if !edit.replace_all.unwrap_or(false) {
            let mut matches = 0;
            let mut lines = Vec::new();
            let (mut previous, mut line) = (0, 1);
            for (index, _) in updated.match_indices(&edit.old_string) {
                matches += 1;
                if lines.len() < 5 {
                    line += updated.as_bytes()[previous..index]
                        .iter()
                        .filter(|&&b| b == b'\n')
                        .count() as u64;
                    lines.push(line);
                    previous = index;
                }
            }
            if matches > 1 {
                return Ok(Frame::Error {
                    code: FileError::Ambiguous,
                    matches: Some(matches),
                    lines: Some(lines),
                    reason: None,
                });
            }
        }
        if edit.old_string == edit.new_string {
            return Err(FileError::NoChange);
        }
        if edit.replace_all.unwrap_or(false) {
            updated = updated.replace(&edit.old_string, &edit.new_string);
        } else {
            updated.replace_range(first..first + edit.old_string.len(), &edit.new_string);
        }
    }
    if updated == original {
        return Err(FileError::NoChange);
    }
    let output = stage(&destination, updated.as_bytes(), Some(&metadata))?;
    let diff = patch::diff(&request.path, &request.path, &original, &updated);
    let sha256 = files::checksum(Sha256::new().chain_update(updated.as_bytes()));
    commit(&|| {
        unchanged(&destination, &metadata)?;
        fs::rename(&output.0, &destination)
    })?;
    Ok(Frame::Edit {
        bytes: updated.len(),
        sha256,
        diff,
    })
}

fn delete(request: DeleteRequest, commit: &Commit<'_>) -> Result<Frame, FileError> {
    let path = path(&request.path)?;
    let staged = path.with_file_name(format!(".ownbot-{:032x}.delete", rand::random::<u128>()));
    let cleanup = std::cell::Cell::new(false);
    let bytes = std::cell::Cell::new(0);
    commit(&|| {
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.is_file() {
            bytes.set(metadata.len().min(SAFE_INTEGER));
        }
        if metadata.is_dir() {
            if request.recursive.unwrap_or(false) {
                rename_new(&path, &staged)?;
                cleanup.set(true);
                Ok(())
            } else {
                fs::remove_dir(&path)
            }
        } else {
            fs::remove_file(&path)
        }
    })?;
    if cleanup.get() {
        if let Err(error) = fs::remove_dir_all(&staged) {
            // Restore the remaining tree if a child could not be removed.
            rename_new(&staged, &path)?;
            return Err(error.into());
        }
    }
    Ok(Frame::Delete { bytes: bytes.get() })
}

unsafe extern "C" {
    fn renameat2(
        old_fd: i32,
        old: *const std::ffi::c_char,
        new_fd: i32,
        new: *const std::ffi::c_char,
        flags: u32,
    ) -> i32;
}

pub(crate) fn rename_new(source: &Path, target: &Path) -> io::Result<()> {
    let source =
        CString::new(source.as_os_str().as_bytes()).map_err(|_| io::ErrorKind::InvalidInput)?;
    let target =
        CString::new(target.as_os_str().as_bytes()).map_err(|_| io::ErrorKind::InvalidInput)?;
    // Linux AT_FDCWD and RENAME_NOREPLACE make the existence check atomic.
    if unsafe { renameat2(-100, source.as_ptr(), -100, target.as_ptr(), 1) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn move_path(request: MoveRequest, commit: &Commit<'_>) -> Result<Frame, FileError> {
    let source = path(&request.path)?;
    let target = path(&request.target)?;
    let overwrite = request.overwrite.unwrap_or(false);
    let cross = std::cell::Cell::new(false);
    let bytes = std::cell::Cell::new(0);
    commit(&|| {
        let metadata = fs::symlink_metadata(&source)?;
        if metadata.is_file() {
            bytes.set(metadata.len().min(SAFE_INTEGER));
        }
        if request.create_parents.unwrap_or(false) {
            if let Some(parent) = target.parent().filter(|path| !path.as_os_str().is_empty()) {
                fs::create_dir_all(parent)?;
            }
        }
        match rename(&source, &target, overwrite) {
            Err(error) if error.raw_os_error() == Some(18) => {
                cross.set(true);
                Ok(())
            }
            result => result,
        }
    })?;
    if cross.get() {
        move_across_devices(&source, &target, overwrite, commit)?;
    }
    Ok(Frame::Move { bytes: bytes.get() })
}

fn rename(source: &Path, target: &Path, overwrite: bool) -> io::Result<()> {
    if overwrite {
        fs::rename(source, target)
    } else {
        rename_new(source, target)
    }
}

struct MoveStage(PathBuf);
impl Drop for MoveStage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn copy_tree(
    source: &Path,
    target: &Path,
    commit: &Commit<'_>,
    originals: &mut Vec<(PathBuf, Metadata)>,
) -> Result<(), FileError> {
    commit(&|| Ok(()))?;
    let metadata = fs::symlink_metadata(source)?;
    if metadata.is_symlink() {
        std::os::unix::fs::symlink(fs::read_link(source)?, target)?;
    } else if metadata.is_dir() {
        fs::create_dir(target)?;
        for child in fs::read_dir(source)? {
            let child = child?;
            copy_tree(
                &child.path(),
                &target.join(child.file_name()),
                commit,
                originals,
            )?;
        }
        fs::set_permissions(target, metadata.permissions())?;
    } else {
        let mut input = open(source, false)?;
        unchanged(source, &input.metadata()?)?;
        let mut output = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(target)?;
        let mut buffer = vec![0; 64 * 1024];
        loop {
            commit(&|| Ok(()))?;
            let size = input.read(&mut buffer)?;
            if size == 0 {
                break;
            }
            output.write_all(&buffer[..size])?;
        }
        output.set_permissions(metadata.permissions())?;
        output.sync_all()?;
    }
    originals.push((source.to_owned(), metadata));
    Ok(())
}

fn move_across_devices(
    source: &Path,
    target: &Path,
    overwrite: bool,
    commit: &Commit<'_>,
) -> Result<(), FileError> {
    let parent = target
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    if fs::symlink_metadata(source)?.is_dir()
        && fs::canonicalize(parent)?.starts_with(fs::canonicalize(source)?)
    {
        return Err(FileError::InvalidData);
    }
    let temporary = target.with_file_name(format!(".ownbot-{:032x}.move", rand::random::<u128>()));
    fs::DirBuilder::new().mode(0o700).create(&temporary)?;
    let temporary = MoveStage(temporary);
    let staged = temporary.0.join("file");
    let backup = source.with_file_name(format!(".ownbot-{:032x}.move", rand::random::<u128>()));
    let mut originals = Vec::new();
    copy_tree(source, &staged, commit, &mut originals)?;
    commit(&|| {
        for (path, metadata) in &originals {
            unchanged(path, metadata)?;
        }
        rename_new(source, &backup)?;
        if let Err(error) = rename(&staged, target, overwrite) {
            rename_new(&backup, source)?;
            return Err(error);
        }
        Ok(())
    })?;
    if originals
        .last()
        .is_some_and(|(_, metadata)| metadata.is_dir())
    {
        fs::remove_dir_all(&backup)?;
    } else {
        fs::remove_file(&backup)?;
    }
    Ok(())
}

fn walk(root: &Path, hidden: bool, ignored: bool) -> ignore::Walk {
    WalkBuilder::new(root)
        .hidden(!hidden)
        .ignore(!ignored)
        .git_ignore(!ignored)
        .require_git(false)
        .git_global(!ignored)
        .git_exclude(!ignored)
        .sort_by_file_path(|left, right| left.cmp(right))
        .build()
}

fn matcher(pattern: &str) -> Result<GlobMatcher, FileError> {
    if !valid_text(pattern, 4096) {
        return Err(FileError::InvalidData);
    }
    Ok(Glob::new(pattern)
        .map_err(|_| FileError::InvalidData)?
        .compile_matcher())
}

fn matches(glob: &GlobMatcher, root: &Path, file: &Path) -> bool {
    glob.is_match(
        file.strip_prefix(root)
            .ok()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(file),
    ) || glob.is_match(file)
}

struct Page<T> {
    count: usize,
    cursor: usize,
    limit: usize,
    bytes: usize,
    entries: Vec<T>,
    full: bool,
}

impl<T: Serialize> Page<T> {
    fn new(cursor: Option<usize>, limit: Option<usize>) -> Result<Self, FileError> {
        let (cursor, limit) = (cursor.unwrap_or(0), limit.unwrap_or(200));
        if cursor as u64 > SAFE_INTEGER || !(1..=1000).contains(&limit) {
            return Err(FileError::InvalidData);
        }
        Ok(Self {
            count: 0,
            cursor,
            limit,
            bytes: 0,
            entries: Vec::new(),
            full: false,
        })
    }

    fn can_store(&self) -> bool {
        !self.full && self.entries.len() < self.limit && self.count >= self.cursor
    }

    fn push(&mut self, entry: impl FnOnce() -> T) {
        if self.can_store() {
            let entry = entry();
            let size = json_bytes(&entry) + 1;
            if self.bytes + size <= PAGE_BYTES || self.entries.is_empty() {
                self.bytes += size;
                self.entries.push(entry);
            } else {
                self.full = true;
            }
        }
        self.count += 1;
    }

    fn cursor(&self) -> Option<usize> {
        let next = self.cursor + self.entries.len();
        (next < self.count).then_some(next)
    }
}

fn find(
    request: FindRequest,
    check: impl Fn() -> Result<(), FileError>,
) -> Result<Frame, FileError> {
    let root = path(request.path.as_deref().unwrap_or("~"))?;
    fs::metadata(&root)?;
    let pattern = matcher(&request.pattern)?;
    let mut page = Page::new(request.cursor, request.max_results)?;
    let mut found = Vec::new();
    for entry in walk(
        &root,
        request.include_hidden.unwrap_or(false),
        request.include_ignored.unwrap_or(false),
    ) {
        check()?;
        let Ok(entry) = entry else {
            continue;
        };
        let file = entry.path();
        if matches(&pattern, &root, file)
            && entry
                .file_type()
                .is_some_and(|kind| kind.is_file() || kind.is_symlink())
        {
            let modified = fs::metadata(file)
                .and_then(|metadata| metadata.modified())
                .ok();
            found.push((modified, entry.into_path()));
        }
    }
    found.sort_unstable_by(|(left_time, left_path), (right_time, right_path)| {
        right_time
            .cmp(left_time)
            .then_with(|| left_path.cmp(right_path))
    });
    for (modified, file) in found {
        page.push(|| Found {
            path: file.to_string_lossy().into_owned(),
            modified_at: modified
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .and_then(|time| u64::try_from(time.as_millis()).ok())
                .filter(|time| *time <= SAFE_INTEGER),
        });
    }
    Ok(Frame::Find {
        count: page.count,
        next_cursor: page.cursor(),
        entries: page.entries,
    })
}

fn extension_matches(path: &Path, file_type: Option<&str>) -> bool {
    let Some(file_type) = file_type else {
        return true;
    };
    let Some(extension) = path.extension().and_then(|extension| extension.to_str()) else {
        return false;
    };
    let extensions: &[&str] = match file_type {
        "rust" => &["rs"],
        "ts" | "typescript" => &["ts", "tsx", "mts", "cts"],
        "js" | "javascript" => &["js", "jsx", "mjs", "cjs"],
        "py" | "python" => &["py", "pyi"],
        "markdown" | "md" => &["md", "markdown"],
        "yaml" => &["yaml", "yml"],
        "cpp" => &["cpp", "hpp", "cc", "hh", "cxx", "hxx"],
        "c" => &["c", "h"],
        other => return extension.eq_ignore_ascii_case(other),
    };
    extensions
        .iter()
        .any(|candidate| extension.eq_ignore_ascii_case(candidate))
}

fn search(
    request: SearchRequest,
    check: impl Fn() -> Result<(), FileError>,
) -> Result<Frame, FileError> {
    let root = path(request.path.as_deref().unwrap_or("~"))?;
    fs::metadata(&root)?;
    let before = request.context_before.unwrap_or(0);
    let after = request.context_after.unwrap_or(0);
    if before > 20
        || after > 20
        || !valid_text(&request.pattern, 4096)
        || request.file_type.as_ref().is_some_and(|kind| {
            !valid_text(kind, 32)
                || !kind
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_+-".contains(&byte))
        })
    {
        return Err(FileError::InvalidData);
    }
    let glob = request.glob.as_deref().map(matcher).transpose()?;
    let multiline = request.multiline.unwrap_or(false);
    let regex = RegexBuilder::new(&request.pattern)
        .case_insensitive(request.case_insensitive.unwrap_or(false))
        .multi_line(multiline)
        .dot_matches_new_line(multiline)
        .build()
        .map_err(|_| FileError::InvalidData)?;
    let mode = request.output_mode.unwrap_or(SearchMode::Content);
    let mut page = Page::new(request.cursor, request.max_results)?;
    let mut count = 0;
    for entry in walk(
        &root,
        request.include_hidden.unwrap_or(false),
        request.include_ignored.unwrap_or(false),
    ) {
        check()?;
        let Ok(entry) = entry else {
            continue;
        };
        let file = entry.path();
        if glob
            .as_ref()
            .is_some_and(|glob| !matches(glob, &root, file))
            || !extension_matches(file, request.file_type.as_deref())
        {
            continue;
        }
        let Ok(input) = open(file, false) else {
            continue;
        };
        let mut reader = BufReader::new(input);
        let first = reader.fill_buf()?;
        if !request.include_binary.unwrap_or(false) && first[..first.len().min(8192)].contains(&0) {
            continue;
        }
        let mut file_count = 0;
        let name = file.to_string_lossy();
        if multiline {
            let mut data = Vec::new();
            reader.read_to_end(&mut data)?;
            let mut starts = vec![0];
            starts.extend(
                data.iter().enumerate().filter_map(|(i, &byte)| {
                    (byte == b'\n' && i + 1 < data.len()).then_some(i + 1)
                }),
            );
            let index = |offset| starts.partition_point(|&start| start <= offset) - 1;
            let context = |i: usize| {
                search_preview(
                    &data[starts[i]..starts.get(i + 1).copied().unwrap_or(data.len())],
                    120,
                )
            };
            for hit in regex.find_iter(&data) {
                file_count += 1;
                if !matches!(mode, SearchMode::Content) {
                    continue;
                }
                page.push(|| {
                    let line = index(hit.start());
                    let end = index(hit.end().saturating_sub(1).max(hit.start()));
                    let last = starts.get(end + 1).copied().unwrap_or(data.len());
                    Hit {
                        path: name.to_string(),
                        line: Some(line + 1),
                        text: Some(match_preview(
                            &data[starts[line]..last],
                            hit.start() - starts[line],
                        )),
                        before: Some((line.saturating_sub(before)..line).map(context).collect()),
                        after: Some(
                            ((end + 1)..(end + 1 + after).min(starts.len()))
                                .map(context)
                                .collect(),
                        ),
                        count: None,
                    }
                });
            }
        } else {
            use std::collections::VecDeque;
            // Queue at most one line per context row. Each occurrence has a cursor,
            // and rows outside the requested page need no rendered text.
            let mut preceding = VecDeque::new();
            let mut pending: VecDeque<PendingMatch> = VecDeque::new();
            let mut line = Vec::new();
            let mut number = 0;
            let finish = |(number, hits, before, after): PendingMatch, page: &mut Page<Hit>| {
                for (occurrences, text) in hits {
                    if let Some(text) = text {
                        page.push(|| Hit {
                            path: name.to_string(),
                            line: Some(number),
                            text: Some(text),
                            before: Some(before.clone()),
                            after: Some(after.clone()),
                            count: None,
                        });
                    } else {
                        page.count += occurrences;
                    }
                }
            };
            let mut seen = page.count;
            while reader.read_until(b'\n', &mut line)? != 0 {
                check()?;
                number += 1;
                let text = line.strip_suffix(b"\n").unwrap_or(&line);
                let text = text.strip_suffix(b"\r").unwrap_or(text);
                if !matches!(mode, SearchMode::Content) {
                    file_count += regex.find_iter(text).count();
                    line.clear();
                    continue;
                }

                if after != 0 && !pending.is_empty() {
                    let snippet = search_preview(text, 120);
                    for (_, _, _, context) in &mut pending {
                        context.push(snippet.clone());
                    }
                    while pending
                        .front()
                        .is_some_and(|(_, _, _, context)| context.len() >= after)
                    {
                        finish(pending.pop_front().unwrap(), &mut page);
                    }
                }
                let mut hits = Vec::new();
                let initial = seen;
                let mut skipped = 0;
                for hit in regex.find_iter(text) {
                    if seen >= page.cursor && seen - page.cursor < page.limit && !page.full {
                        if skipped != 0 {
                            hits.push((skipped, None));
                            skipped = 0;
                        }
                        hits.push((1, Some(match_preview(text, hit.start()))));
                    } else {
                        skipped += 1;
                    }
                    seen += 1;
                }
                if skipped != 0 {
                    hits.push((skipped, None));
                }
                file_count += seen - initial;
                if !hits.is_empty() {
                    let row = (
                        number,
                        hits,
                        preceding.iter().cloned().collect(),
                        Vec::new(),
                    );
                    if after == 0 {
                        finish(row, &mut page);
                    } else {
                        pending.push_back(row);
                    }
                }
                if before != 0 {
                    if preceding.len() == before {
                        preceding.pop_front();
                    }
                    preceding.push_back(search_preview(text, 120));
                }
                line.clear();
            }
            for row in pending {
                finish(row, &mut page);
            }
        }
        count += file_count;
        if file_count != 0 && !matches!(mode, SearchMode::Content) {
            page.push(|| Hit {
                path: name.into_owned(),
                line: None,
                text: None,
                before: None,
                after: None,
                count: matches!(mode, SearchMode::Count).then_some(file_count),
            });
        }
    }
    Ok(Frame::Search {
        count,
        next_cursor: page.cursor(),
        entries: page.entries,
    })
}

fn search_preview(bytes: &[u8], chars: usize) -> String {
    let text = String::from_utf8_lossy(&bytes[..bytes.len().min(chars * 4 + 4)]);
    preview(text.trim_end_matches(['\r', '\n']), chars)
}

fn match_preview(text: &[u8], at: usize) -> String {
    // Show the match even when it starts far into a long line.
    let start = at.saturating_sub(200);
    let mut start = start;
    while start > 0 && text.get(start).is_some_and(|byte| byte & 0xc0 == 0x80) {
        start -= 1;
    }
    let snippet = search_preview(&text[start..], 2000);
    if start == 0 {
        snippet
    } else {
        format!("…{snippet}")
    }
}

/// A matching line waiting for its trailing context: line number, hits with columns, lines before, lines after.
type PendingMatch = (
    usize,
    Vec<(usize, Option<String>)>,
    Vec<String>,
    Vec<String>,
);

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct Folder(PathBuf);
    impl Folder {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("ownbot-file-tools-{:032x}", rand::random::<u128>()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn path(&self, name: &str) -> String {
            self.0.join(name).to_str().unwrap().to_owned()
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn commit(effect: &dyn Fn() -> io::Result<()>) -> Result<(), FileError> {
        effect().map_err(FileError::from)
    }

    #[test]
    fn numbered_reads_page_and_truncate_long_lines() {
        let folder = Folder::new();
        let path = folder.0.join("sample.txt");
        fs::write(&path, format!("first\n{}\nthird", "é".repeat(2100))).unwrap();
        let Frame::Read {
            data,
            next_line,
            total_lines,
            sha256,
            ..
        } = read_lines(&path, 1, 2, || Ok(())).unwrap()
        else {
            panic!("expected lines");
        };
        assert_eq!(next_line, Some(3));
        assert_eq!(total_lines, Some(3));
        assert_eq!(sha256.unwrap().len(), 64);
        assert_eq!(data.matches('é').count(), 2000);
        assert!(data.starts_with("     1\tfirst\n     2\t"));
        assert!(data.ends_with("… [line truncated]\n"));
        let Frame::Read {
            data,
            next_line,
            eof,
            ..
        } = read_lines(&path, 3, 2, || Ok(())).unwrap()
        else {
            panic!("expected the second page");
        };
        assert_eq!(data, "     3\tthird\n");
        assert_eq!(next_line, None);
        assert!(eof);
    }

    fn replacement(old: &str, new: &str, all: bool) -> Edit {
        Edit {
            old_string: old.into(),
            new_string: new.into(),
            replace_all: Some(all),
        }
    }

    #[test]
    fn exact_edits_preserve_mode_and_guard_ambiguity_hash_and_atomicity() {
        let folder = Folder::new();
        let path = folder.path("sample.txt");
        let original = "one\nmatch\nmatch\n";
        fs::write(&path, original).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let run = |edits, expected_sha256| {
            edit(
                EditRequest {
                    path: path.clone(),
                    edits,
                    expected_sha256,
                },
                &commit,
            )
        };

        assert!(
            matches!(run(vec![replacement("match", "sample", false)], None),
            Ok(Frame::Error { code: FileError::Ambiguous, matches: Some(2), lines: Some(lines), .. }) if lines == vec![2, 3])
        );
        assert!(matches!(
            run(
                vec![
                    replacement("one", "two", false),
                    replacement("missing", "none", false)
                ],
                None
            ),
            Ok(Frame::Error {
                code: FileError::NotFound,
                reason: Some(ErrorReason::ExactText),
                ..
            })
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        assert!(matches!(
            run(vec![replacement("one", "two", false)], Some("0".repeat(64))),
            Err(FileError::ChangedOnDisk)
        ));
        assert!(matches!(
            run(vec![replacement("one", "one", false)], None),
            Err(FileError::NoChange)
        ));

        let hash = files::checksum(Sha256::new().chain_update(original.as_bytes()));
        let Frame::Edit { diff, sha256, .. } = run(
            vec![
                replacement("one", "two", false),
                replacement("match", "sample", true),
                replacement("two", "three", false),
            ],
            Some(hash),
        )
        .unwrap() else {
            panic!("expected edit result");
        };
        let updated = "three\nsample\nsample\n";
        assert_eq!(fs::read_to_string(&path).unwrap(), updated);
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o640
        );
        assert_eq!(
            sha256,
            files::checksum(Sha256::new().chain_update(updated.as_bytes()))
        );
        assert!(diff.contains("-one\n"));
        assert!(diff.contains("+three\n"));
    }

    #[test]
    fn find_respects_gitignore_and_hidden_files_independently() {
        let folder = Folder::new();
        fs::create_dir(folder.0.join(".git")).unwrap();
        for (file, contents) in [
            (".gitignore", "ignore.txt\n"),
            ("keep.txt", ""),
            ("ignore.txt", ""),
            (".hidden.txt", ""),
        ] {
            fs::write(folder.0.join(file), contents).unwrap();
        }
        let names = |hidden, ignored| {
            let Frame::Find { entries, .. } = find(
                FindRequest {
                    pattern: "**/*.txt".into(),
                    path: Some(folder.path("")),
                    include_hidden: Some(hidden),
                    include_ignored: Some(ignored),
                    max_results: None,
                    cursor: None,
                },
                || Ok(()),
            )
            .unwrap() else {
                panic!("expected paths");
            };
            entries
                .into_iter()
                .map(|entry| entry.path)
                .collect::<Vec<_>>()
        };
        assert_eq!(names(false, false), [folder.path("keep.txt")]);
        let mut ignored = names(false, true);
        ignored.sort();
        assert_eq!(
            ignored,
            [folder.path("ignore.txt"), folder.path("keep.txt")]
        );
        assert!(names(true, false).contains(&folder.path(".hidden.txt")));
    }

    #[test]
    fn searches_with_context_binary_filter_modes_and_match_paging() {
        let folder = Folder::new();
        fs::write(folder.path("a.txt"), "before\nMATCH match\nafter\n").unwrap();
        fs::write(folder.path("b.txt"), b"\0match\n").unwrap();
        let search_page = |mode, cursor, binary, pattern: &str, multiline| {
            search(
                SearchRequest {
                    pattern: pattern.into(),
                    path: Some(folder.path("")),
                    glob: Some("**/*.txt".into()),
                    file_type: Some("txt".into()),
                    case_insensitive: Some(true),
                    multiline: Some(multiline),
                    output_mode: Some(mode),
                    context_before: Some(1),
                    context_after: Some(1),
                    include_hidden: None,
                    include_ignored: None,
                    max_results: Some(1),
                    cursor,
                    include_binary: Some(binary),
                },
                || Ok(()),
            )
            .unwrap()
        };
        let Frame::Search {
            count,
            entries,
            next_cursor,
        } = search_page(SearchMode::Content, None, false, "match", false)
        else {
            panic!("expected matches");
        };
        assert_eq!(count, 2);
        assert_eq!(next_cursor, Some(1));
        assert_eq!(entries[0].line, Some(2));
        assert_eq!(entries[0].before.as_ref().unwrap(), &["before"]);
        assert_eq!(entries[0].after.as_ref().unwrap(), &["after"]);
        assert!(
            matches!(search_page(SearchMode::Content, Some(1), false, "match", false),
            Frame::Search { next_cursor: None, count: 2, entries } if entries.len() == 1)
        );
        assert!(
            matches!(search_page(SearchMode::Files, None, true, "match", false),
            Frame::Search { next_cursor: Some(1), count: 3, entries } if entries[0].text.is_none())
        );
        assert!(
            matches!(search_page(SearchMode::Count, None, false, "match", false),
            Frame::Search { next_cursor: None, count: 2, entries } if entries[0].count == Some(2))
        );
        assert!(
            matches!(search_page(SearchMode::Content, None, false, "match\nafter", true),
            Frame::Search { next_cursor: None, count: 1, entries } if entries[0].line == Some(2))
        );
    }

    #[test]
    fn delete_requires_recursive_and_move_requires_overwrite() {
        let folder = Folder::new();
        fs::create_dir(folder.path("dir")).unwrap();
        fs::write(folder.path("dir/child"), "child").unwrap();
        let removal = |recursive| {
            delete(
                DeleteRequest {
                    path: folder.path("dir"),
                    recursive: Some(recursive),
                },
                &commit,
            )
        };
        assert!(matches!(removal(false), Err(FileError::NotEmpty)));
        assert!(std::path::Path::new(&folder.path("dir/child")).is_file());
        assert!(matches!(removal(true), Ok(Frame::Delete { bytes: 0 })));
        fs::write(folder.path("from"), "source").unwrap();
        fs::write(folder.path("to"), "destination").unwrap();
        let move_file = |overwrite| {
            move_path(
                MoveRequest {
                    path: folder.path("from"),
                    target: folder.path("to"),
                    overwrite: Some(overwrite),
                    create_parents: None,
                },
                &commit,
            )
        };
        assert!(matches!(move_file(false), Err(FileError::Exists)));
        assert_eq!(
            fs::read_to_string(folder.path("to")).unwrap(),
            "destination"
        );
        assert!(matches!(move_file(true), Ok(Frame::Move { bytes: 6 })));
        assert_eq!(fs::read_to_string(folder.path("to")).unwrap(), "source");
    }
}
