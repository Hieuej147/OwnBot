use std::{
    cell::RefCell,
    collections::BTreeMap,
    fs::{self, Metadata},
    io::{self, Read},
    path::{Path, PathBuf},
};

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::{
    computer::Frame,
    file_tools::{open, path, rename_new, stage, unchanged, Commit, PAGE_BYTES},
    files::{FileError, Temp},
};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PatchRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    patch: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FileResult {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    action: Action,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Add,
    Update,
    Delete,
    Move,
}

struct Change<'a> {
    source: Option<&'a str>,
    target: Option<&'a str>,
    hunks: Vec<Hunk<'a>>,
}

#[derive(Default)]
struct Hunk<'a> {
    location: Option<usize>,
    target_location: Option<usize>,
    anchor: Option<&'a str>,
    eof: bool,
    lines: Vec<(u8, String)>,
}

fn bare(line: &str) -> &str {
    line.strip_suffix('\n').unwrap_or(line)
}

fn codex(patch: &str) -> Result<Vec<Change<'_>>, FileError> {
    let mut lines = patch.lines().peekable();
    if lines.next() != Some("*** Begin Patch") {
        return Err(FileError::InvalidData);
    }
    let mut files = Vec::new();
    while let Some(header) = lines.next() {
        if header == "*** End Patch" && lines.next().is_none() {
            return Ok(files);
        }
        if let Some(path) = header.strip_prefix("*** Delete File: ") {
            files.push(Change {
                source: Some(path),
                target: None,
                hunks: Vec::new(),
            });
        } else if let Some(path) = header.strip_prefix("*** Add File: ") {
            let mut hunk = Hunk::default();
            while lines.peek().is_some_and(|line| line.starts_with('+')) {
                hunk.lines
                    .push((b'+', format!("{}\n", &lines.next().unwrap()[1..])));
            }
            files.push(Change {
                source: None,
                target: Some(path),
                hunks: vec![hunk],
            });
        } else if let Some(path) = header.strip_prefix("*** Update File: ") {
            let mut target = path;
            if let Some(dest) = lines
                .peek()
                .and_then(|line| line.strip_prefix("*** Move to: "))
            {
                target = dest;
                lines.next();
            }
            let mut hunks = Vec::new();
            while let Some(line) = lines.peek() {
                if !line.starts_with("@@") && !line.starts_with([' ', '+', '-']) {
                    break;
                }
                let mut hunk = Hunk::default();
                if line.starts_with("@@") {
                    let anchor = lines
                        .next()
                        .unwrap()
                        .strip_prefix("@@")
                        .unwrap()
                        .trim_start();
                    hunk.anchor = (!anchor.is_empty()).then_some(anchor);
                }
                while lines
                    .peek()
                    .is_some_and(|line| line.starts_with([' ', '+', '-']))
                {
                    let line = lines.next().unwrap();
                    hunk.lines
                        .push((line.as_bytes()[0], format!("{}\n", &line[1..])));
                }
                if lines.peek() == Some(&"*** End of File") {
                    lines.next();
                    hunk.eof = true;
                }
                if hunk.lines.is_empty() {
                    return Err(FileError::InvalidData);
                }
                hunks.push(hunk);
            }
            if hunks.is_empty() && path == target {
                return Err(FileError::InvalidData);
            }
            files.push(Change {
                source: Some(path),
                target: Some(target),
                hunks,
            });
        } else {
            return Err(FileError::InvalidData);
        }
    }
    Err(FileError::InvalidData)
}

fn unified(patch: &str) -> Result<Vec<Change<'_>>, FileError> {
    let range = Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").unwrap();
    let mut lines = patch.split_inclusive('\n').peekable();
    let mut files = Vec::new();
    let mut git = None;
    let mut rename_from = None;
    let mut rename_to = None;
    let mut empty_action = None;
    while let Some(line) = lines.next() {
        let line = bare(line);
        if let Some(old) = line.strip_prefix("--- ") {
            let new = lines
                .next()
                .map(bare)
                .and_then(|line| line.strip_prefix("+++ "))
                .ok_or(FileError::InvalidData)?;
            let prefixes = git.is_some() || (old.starts_with("a/") && new.starts_with("b/"));
            let source = header_path(old, if prefixes { "a/" } else { "" });
            let target = header_path(new, if prefixes { "b/" } else { "" });
            let mut hunks = Vec::new();
            while lines.peek().is_some_and(|line| line.starts_with("@@ ")) {
                let header = lines.next().unwrap();
                let captures = range.captures(header).ok_or(FileError::InvalidData)?;
                let number = |index| {
                    captures.get(index).map_or(Ok(1), |value| {
                        value
                            .as_str()
                            .parse::<usize>()
                            .map_err(|_| FileError::InvalidData)
                    })
                };
                let (start, target_start) = (number(1)?, number(3)?);
                let (mut old_count, mut new_count) = (number(2)?, number(4)?);
                if (old_count > 0 && start == 0) || (new_count > 0 && target_start == 0) {
                    return Err(FileError::InvalidData);
                }
                let mut hunk = Hunk {
                    location: Some(if old_count == 0 { start } else { start - 1 }),
                    target_location: Some(if new_count == 0 {
                        target_start
                    } else {
                        target_start - 1
                    }),
                    ..Hunk::default()
                };
                while old_count != 0 || new_count != 0 {
                    let body = lines.next().ok_or(FileError::InvalidData)?;
                    let kind = *body.as_bytes().first().ok_or(FileError::InvalidData)?;
                    match kind {
                        b' ' if old_count > 0 && new_count > 0 => {
                            old_count -= 1;
                            new_count -= 1;
                        }
                        b'-' if old_count > 0 => old_count -= 1,
                        b'+' if new_count > 0 => new_count -= 1,
                        _ => return Err(FileError::InvalidData),
                    }
                    let mut text = body[1..].to_owned();
                    if lines
                        .peek()
                        .is_some_and(|line| bare(line) == "\\ No newline at end of file")
                    {
                        lines.next();
                        if text.ends_with('\n') {
                            text.pop();
                        }
                    }
                    hunk.lines.push((kind, text));
                }
                hunks.push(hunk);
            }
            if hunks.is_empty() || (source.is_none() && target.is_none()) {
                return Err(FileError::InvalidData);
            }
            files.push(Change {
                source: rename_from.take().or(source),
                target: rename_to.take().or(target),
                hunks,
            });
            git = None;
            empty_action = None;
        } else if let Some(header) = line.strip_prefix("diff --git ") {
            finish_git(
                &mut files,
                git,
                rename_from.take(),
                rename_to.take(),
                empty_action.take(),
            )?;
            git = Some(header);
        } else if let Some(old) = line.strip_prefix("rename from ") {
            rename_from = Some(old);
        } else if let Some(new) = line.strip_prefix("rename to ") {
            rename_to = Some(new);
        } else if line.starts_with("new file mode ") {
            empty_action = Some(Action::Add);
        } else if line.starts_with("deleted file mode ") {
            empty_action = Some(Action::Delete);
        } else if !(line.is_empty()
            || line.starts_with("index ")
            || line.starts_with("similarity index ")
            || line.starts_with("dissimilarity index "))
        {
            return Err(FileError::InvalidData);
        }
    }
    finish_git(&mut files, git, rename_from, rename_to, empty_action)?;
    Ok(files)
}

fn header_path<'a>(header: &'a str, prefix: &str) -> Option<&'a str> {
    let name = header.split('\t').next().unwrap_or(header);
    (name != "/dev/null").then(|| name.strip_prefix(prefix).unwrap_or(name))
}

fn finish_git<'a>(
    files: &mut Vec<Change<'a>>,
    header: Option<&'a str>,
    from: Option<&'a str>,
    to: Option<&'a str>,
    empty_action: Option<Action>,
) -> Result<(), FileError> {
    let change = match (header, from, to, empty_action) {
        (Some(_), Some(from), Some(to), None) => Change {
            source: Some(from),
            target: Some(to),
            hunks: Vec::new(),
        },
        (Some(header), None, None, Some(action @ (Action::Add | Action::Delete))) => {
            let (from, to) = header
                .strip_prefix("a/")
                .and_then(|header| header.split_once(" b/"))
                .filter(|(from, to)| from == to)
                .ok_or(FileError::InvalidData)?;
            let (source, target) = match action {
                Action::Add => (None, Some(to)),
                _ => (Some(from), None),
            };
            Change {
                source,
                target,
                hunks: vec![Hunk {
                    location: Some(0),
                    eof: true,
                    ..Hunk::default()
                }],
            }
        }
        (None, None, None, None) => return Ok(()),
        _ => return Err(FileError::InvalidData),
    };
    files.push(change);
    Ok(())
}

fn apply_hunks(original: &str, hunks: &[Hunk<'_>]) -> Result<String, FileError> {
    let input: Vec<_> = original.split_inclusive('\n').collect();
    let mut output = String::new();
    let mut cursor = 0;
    let mut output_lines = 0;
    for hunk in hunks {
        let old: Vec<_> = hunk
            .lines
            .iter()
            .filter_map(|(kind, text)| (*kind != b'+').then_some(text.as_str()))
            .collect();
        let exact = hunk.location.is_some();
        let match_at = |index: usize| {
            input
                .get(index..index.saturating_add(old.len()))
                .is_some_and(|slice| {
                    (!hunk.eof || index + old.len() == input.len())
                        && slice.iter().zip(&old).all(|(left, right)| {
                            if exact {
                                left == right
                            } else {
                                left.trim_end_matches(['\r', '\n'])
                                    == right.trim_end_matches(['\r', '\n'])
                            }
                        })
                })
        };
        let index = if let Some(index) = hunk.location {
            (index >= cursor && match_at(index)).then_some(index)
        } else if hunk.eof {
            input
                .len()
                .checked_sub(old.len())
                .filter(|&index| index >= cursor && match_at(index))
        } else {
            let start = if let Some(anchor) = hunk.anchor {
                let offset = input[cursor..]
                    .iter()
                    .position(|line| line.trim_end_matches(['\r', '\n']) == anchor)
                    .ok_or(FileError::NotFound)?;
                cursor + offset + 1
            } else {
                cursor
            };
            (start..=input.len()).find(|&index| match_at(index))
        }
        .ok_or(FileError::NotFound)?;
        output_lines += index - cursor;
        if hunk
            .target_location
            .is_some_and(|location| output_lines != location)
        {
            return Err(FileError::InvalidData);
        }
        for text in &input[cursor..index] {
            output.push_str(text);
        }
        cursor = index;
        for (kind, text) in &hunk.lines {
            if *kind != b'-' {
                output_lines += 1;
            }
            match kind {
                b' ' => {
                    output.push_str(input[cursor]);
                    cursor += 1;
                }
                b'-' => cursor += 1,
                _ => output.push_str(text),
            }
        }
    }
    for text in &input[cursor..] {
        output.push_str(text);
    }
    Ok(output)
}

struct Content {
    bytes: Vec<u8>,
    metadata: Metadata,
}

struct Work {
    original: Option<Metadata>,
    current: Option<(Vec<u8>, Option<Metadata>)>,
}

fn ancestor(path: &Path) -> io::Result<(&Path, PathBuf)> {
    for dir in path.ancestors().skip(1) {
        if dir.is_dir() {
            return Ok((dir, fs::canonicalize(dir)?));
        }
    }
    Err(io::ErrorKind::NotFound.into())
}

fn resolve(base: &Path, name: &str) -> Result<PathBuf, FileError> {
    let expanded = path(name)?;
    let candidate = base.join(expanded);
    // Resolve existing parent symlinks and normalize missing suffixes so a file has one key.
    let (parent, canonical) = ancestor(&candidate)?;
    let mut target = canonical;
    for part in candidate
        .strip_prefix(parent)
        .map_err(|_| FileError::InvalidData)?
        .components()
    {
        match part {
            std::path::Component::ParentDir => {
                target.pop();
            }
            std::path::Component::Normal(name) => target.push(name),
            std::path::Component::CurDir => {}
            _ => return Err(FileError::InvalidData),
        }
    }
    if target.file_name().is_none() {
        return Err(FileError::InvalidData);
    }
    Ok(target)
}

fn read_existing(path: &Path) -> Result<Option<Content>, FileError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            crate::files::regular(&metadata)?;
            let mut file = open(path, false)?;
            let metadata = file.metadata()?;
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            Ok(Some(Content { bytes, metadata }))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn load<'a>(work: &'a mut BTreeMap<PathBuf, Work>, path: &Path) -> Result<&'a mut Work, FileError> {
    use std::collections::btree_map::Entry;
    Ok(match work.entry(path.to_owned()) {
        Entry::Occupied(entry) => entry.into_mut(),
        Entry::Vacant(entry) => {
            let content = read_existing(path)?;
            entry.insert(Work {
                original: content.as_ref().map(|file| file.metadata.clone()),
                current: content.map(|file| (file.bytes, Some(file.metadata))),
            })
        }
    })
}

struct Prepared {
    path: PathBuf,
    original: Option<Metadata>,
    stage: Option<Temp>,
    backup: Option<PathBuf>,
    installed: bool,
}

fn mkdir(path: &Path, created: &mut Vec<PathBuf>) -> io::Result<()> {
    if path.is_dir() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        mkdir(parent, created)?;
    }
    match fs::create_dir(path) {
        Ok(()) => {
            created.push(path.to_owned());
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists && path.is_dir() => Ok(()),
        Err(error) => Err(error),
    }
}

fn install(files: &mut [Prepared]) -> io::Result<()> {
    for file in files.iter() {
        if let Some(original) = &file.original {
            unchanged(&file.path, original)?;
        } else {
            match fs::symlink_metadata(&file.path) {
                Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
    }
    let mut directories = Vec::new();
    let result = (|| {
        for file in files.iter_mut() {
            if file.original.is_some() {
                let backup = file
                    .path
                    .with_file_name(format!(".ownbot-{:032x}.backup", rand::random::<u128>()));
                rename_new(&file.path, &backup)?;
                file.backup = Some(backup);
            }
            if let Some(stage) = &file.stage {
                mkdir(
                    file.path.parent().ok_or(io::ErrorKind::InvalidInput)?,
                    &mut directories,
                )?;
                rename_new(&stage.0, &file.path)?;
                file.installed = true;
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let mut rollback_failed = false;
        for file in files.iter_mut().rev() {
            if file.installed && fs::remove_file(&file.path).is_err() {
                rollback_failed = true;
            }
            if let Some(backup) = file.backup.take() {
                // Leave the backup in place when the filesystem prevents restoration.
                if rename_new(&backup, &file.path).is_err() {
                    rollback_failed = true;
                }
            }
        }
        for dir in directories.iter().rev() {
            let _ = fs::remove_dir(dir);
        }
        if rollback_failed {
            return Err(io::Error::other("Could not roll back the patch"));
        }
    } else {
        for file in files {
            if let Some(backup) = file.backup.take() {
                let _ = fs::remove_file(backup);
            }
        }
    }
    result
}

pub(crate) fn apply(request: PatchRequest, commit: &Commit<'_>) -> Result<Frame, FileError> {
    if request.patch.is_empty()
        || request.patch.encode_utf16().count() > 48 * 1024
        || request.patch.contains('\0')
    {
        return Err(FileError::InvalidData);
    }
    let base = fs::canonicalize(path(request.path.as_deref().unwrap_or("~"))?)?;
    let changes = if request.patch.starts_with("*** Begin Patch") {
        codex(&request.patch)?
    } else {
        unified(&request.patch)?
    };
    if changes.is_empty() || changes.len() > 100 {
        return Err(FileError::InvalidData);
    }
    let mut work = BTreeMap::new();
    let mut files = Vec::new();
    let mut summary = String::new();
    let mut diff_lines = 0;
    let mut bytes = 0;
    let mut results_budget = 0;
    for change in changes {
        commit(&|| Ok(()))?;
        let source = change.source.map(|name| resolve(&base, name)).transpose()?;
        let target = change.target.map(|name| resolve(&base, name)).transpose()?;
        let (original, mode) = if let Some(path) = &source {
            if target.as_ref() == Some(path) && !work.contains_key(path) {
                open(path, true)?;
            }
            load(&mut work, path)?
                .current
                .take()
                .ok_or(FileError::NotFound)?
        } else {
            (Vec::new(), None)
        };
        let updated = if change.hunks.is_empty() {
            if target.is_none() {
                Vec::new()
            } else {
                original.clone()
            }
        } else {
            let text = std::str::from_utf8(&original).map_err(|_| FileError::BinaryFile)?;
            apply_hunks(text, &change.hunks)?.into_bytes()
        };
        if target.is_none() && !updated.is_empty() {
            return Err(FileError::InvalidData);
        }
        let action = match (&source, &target) {
            (None, Some(_)) => Action::Add,
            (Some(_), None) => Action::Delete,
            (Some(from), Some(to)) if from != to => Action::Move,
            (Some(_), Some(_)) if original != updated => Action::Update,
            _ => return Err(FileError::NoChange),
        };
        let from = change.source.unwrap_or("/dev/null");
        let to = change.target.unwrap_or("/dev/null");
        match (
            std::str::from_utf8(&original),
            std::str::from_utf8(&updated),
        ) {
            (Ok(original), Ok(updated)) => {
                append_diff(&mut summary, &mut diff_lines, from, to, original, updated)
            }
            _ => append_diff(&mut summary, &mut diff_lines, from, to, "", ""),
        }
        bytes += if target.is_none() {
            original.len()
        } else {
            updated.len()
        };
        if let Some(path) = &target {
            let entry = load(&mut work, path)?;
            if entry.current.is_some() {
                return Err(FileError::Exists);
            }
            entry.current = Some((updated, mode));
        }
        let result = FileResult {
            path: change
                .source
                .or(change.target)
                .ok_or(FileError::InvalidData)?
                .into(),
            target: matches!(action, Action::Move).then(|| change.target.unwrap().into()),
            action,
        };
        results_budget += serde_json::to_vec(&result)
            .map_err(|_| FileError::InvalidData)?
            .len()
            + 1;
        if results_budget > PAGE_BYTES {
            return Err(FileError::InvalidData);
        }
        files.push(result);
    }
    // Reserve part of the result for per-file metadata.
    while serde_json::to_vec(&summary)
        .map_err(|_| FileError::IoError)?
        .len()
        + results_budget
        > PAGE_BYTES
    {
        if let Some(end) = summary.trim_end_matches('\n').rfind('\n') {
            summary.truncate(end + 1);
        } else {
            summary.clear();
            break;
        }
    }
    let mut prepared = Vec::new();
    for (path, work) in work {
        commit(&|| Ok(()))?;
        let staged = if let Some((text, mode)) = work.current {
            let (_, parent) = ancestor(&path)?;
            Some(stage(&parent.join("output"), &text, mode.as_ref())?)
        } else {
            None
        };
        prepared.push(Prepared {
            path,
            original: work.original,
            stage: staged,
            backup: None,
            installed: false,
        });
    }
    let prepared = RefCell::new(prepared);
    commit(&|| install(&mut prepared.borrow_mut()))?;
    Ok(Frame::Patch {
        bytes,
        diff: summary,
        files,
    })
}

pub(crate) fn diff(source: &str, target: &str, original: &str, updated: &str) -> String {
    let mut result = String::new();
    let mut lines = 0;
    append_diff(&mut result, &mut lines, source, target, original, updated);
    result
}

fn append_diff(
    result: &mut String,
    lines: &mut usize,
    source: &str,
    target: &str,
    original: &str,
    updated: &str,
) {
    let mut push = |line: &str| {
        if *lines >= 199
            || result.len() + line.len() > PAGE_BYTES / 2
            || serde_json::to_vec(&format!("{result}{line}"))
                .map_or(true, |bytes| bytes.len() > PAGE_BYTES - 64)
        {
            if *lines < 200 {
                result.push_str("… [diff truncated]\n");
                *lines = 200;
            }
            return false;
        }
        *lines += 1;
        result.push_str(line);
        true
    };
    let header = |name: &str| name.replace(['\n', '\r'], " ");
    if !push(&format!("--- {}\n", header(source))) || !push(&format!("+++ {}\n", header(target))) {
        return;
    }
    let left: Vec<_> = original.split_inclusive('\n').collect();
    let right: Vec<_> = updated.split_inclusive('\n').collect();
    let start = left.iter().zip(&right).take_while(|(a, b)| a == b).count();
    if start == left.len() && start == right.len() {
        return;
    }
    let suffix = left[start..]
        .iter()
        .rev()
        .zip(right[start..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let before = start.saturating_sub(2);
    let old_end = (left.len() - suffix + 2).min(left.len());
    let new_end = (right.len() - suffix + 2).min(right.len());
    let coordinate = |end| if end == before { before } else { before + 1 };
    if !push(&format!(
        "@@ -{},{} +{},{} @@\n",
        coordinate(old_end),
        old_end - before,
        coordinate(new_end),
        new_end - before
    )) {
        return;
    }
    let rows = left[before..start]
        .iter()
        .map(|line| (' ', line))
        .chain(
            left[start..left.len() - suffix]
                .iter()
                .map(|line| ('-', line)),
        )
        .chain(
            right[start..right.len() - suffix]
                .iter()
                .map(|line| ('+', line)),
        )
        .chain(
            left[left.len() - suffix..old_end]
                .iter()
                .map(|line| (' ', line)),
        );
    for (prefix, line) in rows {
        if !push(&format!("{prefix}{line}")) {
            return;
        }
        if !line.ends_with('\n') && !push("\n\\ No newline at end of file\n") {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);
    impl Folder {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("ownbot-patch-{:032x}", rand::random::<u128>()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn patch(&self, patch: &str) -> Result<Frame, FileError> {
            apply(
                PatchRequest {
                    path: Some(self.0.to_str().unwrap().into()),
                    patch: patch.into(),
                },
                &|effect| effect().map_err(FileError::from),
            )
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn codex_patch_adds_updates_deletes_and_moves() {
        let folder = Folder::new();
        for (file, text) in [
            ("note", "title\nold\n"),
            ("delete", "delete"),
            ("move", "before\n"),
        ] {
            fs::write(folder.0.join(file), text).unwrap();
        }
        let result = folder.patch(concat!(
            "*** Begin Patch\n",
            "*** Add File: new/added\n+added\n",
            "*** Update File: note\n@@ title\n-old\n+new\n",
            "*** Delete File: delete\n",
            "*** Update File: move\n*** Move to: moved\n@@\n-before\n+after\n",
            "*** End Patch\n",
        ));
        assert!(matches!(result, Ok(Frame::Patch { files, .. }) if files.len() == 4));
        assert_eq!(
            fs::read_to_string(folder.0.join("new/added")).unwrap(),
            "added\n"
        );
        assert_eq!(
            fs::read_to_string(folder.0.join("note")).unwrap(),
            "title\nnew\n"
        );
        assert_eq!(
            fs::read_to_string(folder.0.join("moved")).unwrap(),
            "after\n"
        );
        assert!(!folder.0.join("delete").exists());
        assert!(!folder.0.join("move").exists());
    }

    #[test]
    fn unified_patch_preserves_missing_final_newline_and_checks_context() {
        let folder = Folder::new();
        let path = folder.0.join("note.txt");
        fs::write(&path, "sample").unwrap();
        assert!(matches!(
            folder.patch(concat!(
                "--- note.txt\n+++ note.txt\n@@ -1 +1 @@\n",
                "-wrong\n\\ No newline at end of file\n+updated\n"
            )),
            Err(FileError::NotFound)
        ));
        folder
            .patch(concat!(
                "--- note.txt\n+++ note.txt\n@@ -1 +1 @@\n",
                "-sample\n\\ No newline at end of file\n+updated\n\\ No newline at end of file\n"
            ))
            .unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "updated");
    }

    #[test]
    fn unified_patch_adds_deletes_and_moves_files() {
        let folder = Folder::new();
        fs::write(folder.0.join("remove"), "remove\n").unwrap();
        fs::write(folder.0.join("move"), [0, 255, 5]).unwrap();
        let result = folder.patch(concat!(
            "--- /dev/null\n+++ new\n@@ -0,0 +1 @@\n+added\n",
            "--- remove\n+++ /dev/null\n@@ -1 +0,0 @@\n-remove\n",
            "diff --git a/move b/moved\nsimilarity index 100%\nrename from move\nrename to moved\n",
        ));
        assert!(matches!(result, Ok(Frame::Patch { files, .. }) if files.len() == 3));
        assert_eq!(fs::read_to_string(folder.0.join("new")).unwrap(), "added\n");
        assert_eq!(fs::read(folder.0.join("moved")).unwrap(), [0, 255, 5]);
        assert!(!folder.0.join("remove").exists());
        assert!(!folder.0.join("move").exists());
    }

    #[test]
    fn a_failed_commit_restores_files_already_published() {
        let folder = Folder::new();
        fs::write(folder.0.join("a-note"), "before\n").unwrap();
        let patch = concat!(
            "*** Begin Patch\n*** Update File: a-note\n@@\n-before\n+after\n",
            "*** Add File: dir\n+file\n*** Add File: dir/child\n+child\n*** End Patch\n",
        );
        assert!(folder.patch(patch).is_err());
        assert_eq!(
            fs::read_to_string(folder.0.join("a-note")).unwrap(),
            "before\n"
        );
        assert!(!folder.0.join("dir").exists());
        assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 1);
    }
}
