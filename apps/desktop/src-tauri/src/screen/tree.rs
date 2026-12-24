use std::{
    collections::{HashMap, HashSet, VecDeque},
    hash::Hash,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tokio::time::{timeout_at, Instant};

use crate::{files::FileError, windows};

pub(super) const MAX_DEPTH: u8 = 32;
pub(super) const MAX_NODES: usize = 1000;
const PAGE_NODES: usize = 200;
const PAGE_BYTES: usize = 24 * 1024;
const SNAPSHOT_AGE: Duration = Duration::from_secs(180);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    pub run_id: String,
    #[serde(
        default,
        deserialize_with = "optional_window_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

fn optional_window_id<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    windows::deserialize_id(deserializer).map(Some)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Bounds {
    pub(super) fn center(self) -> (f64, f64) {
        (
            f64::from(self.x) + f64::from(self.width) / 2.0,
            f64::from(self.y) + f64::from(self.height) / 2.0,
        )
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Node {
    pub(super) element: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) parent: Option<String>,
    pub(super) depth: u8,
    pub role: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub states: Vec<String>,
    pub actions: Vec<String>,
    pub bounds: Option<Bounds>,
}

impl Node {
    fn sanitize(&mut self) {
        self.role = windows::clean_text(&self.role, 200);
        self.name = windows::clean_text(&self.name, 200);
        self.value = self.value.as_deref().map(|s| windows::clean_text(s, 200));
        self.description = self
            .description
            .as_deref()
            .map(|s| windows::clean_text(s, 200));
        self.actions.truncate(8);
        for action in &mut self.actions {
            *action = windows::clean_text(action, 200);
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Page {
    pub snapshot: String,
    pub nodes: Vec<Node>,
    pub next_cursor: Option<String>,
    pub truncated: bool,
}

fn token() -> String {
    format!("{:032x}", rand::random::<u128>())
}

pub(super) trait TreeSource {
    type Key: Clone + Eq + Hash;

    async fn node(&self, key: &Self::Key) -> Option<(Node, Vec<Self::Key>)>;
}

pub(super) struct Snapshot<K> {
    pub run_id: String,
    id: String,
    created: Instant,
    nodes: Vec<Node>,
    keys: HashMap<String, (K, String)>,
    pages: Vec<(String, usize, usize)>,
    truncated: bool,
}

impl<K: Clone + Eq + Hash> Snapshot<K> {
    pub async fn read(
        source: &impl TreeSource<Key = K>,
        root: K,
        run_id: String,
        deadline: Instant,
    ) -> Result<Self, FileError> {
        let mut nodes = Vec::new();
        let mut keys = HashMap::new();
        let mut queue = VecDeque::from([(root.clone(), None, 0)]);
        let mut seen = HashSet::from([root]);
        let mut truncated = false;
        while let Some((key, parent, depth)) = queue.pop_front() {
            let Ok(read) = timeout_at(deadline, source.node(&key)).await else {
                truncated = true;
                break;
            };
            let Some((mut node, children)) = read else {
                truncated = true;
                continue;
            };
            node.sanitize();
            node.depth = depth;
            node.parent = parent;
            node.element = token();
            keys.insert(node.element.clone(), (key, node.role.clone()));
            for child in children {
                if depth >= MAX_DEPTH || seen.len() >= MAX_NODES {
                    truncated = true;
                    break;
                }
                if seen.insert(child.clone()) {
                    queue.push_back((child, Some(node.element.clone()), depth + 1));
                }
            }
            nodes.push(node);
        }
        if nodes.is_empty() {
            return Err(FileError::UiUnavailable);
        }
        let mut pages = Vec::new();
        let mut start = 0;
        let mut bytes = 0;
        for (index, node) in nodes.iter().enumerate() {
            let size = serde_json::to_vec(node)
                .map_err(|_| FileError::InvalidData)?
                .len()
                + 1;
            if index - start >= PAGE_NODES || bytes + size > PAGE_BYTES {
                pages.push((token(), start, index));
                start = index;
                bytes = 0;
            }
            bytes += size;
        }
        pages.push((token(), start, nodes.len()));
        Ok(Self {
            run_id,
            id: token(),
            created: Instant::now(),
            nodes,
            keys,
            pages,
            truncated,
        })
    }

    fn current(&self, run_id: &str) -> bool {
        self.run_id == run_id && self.created.elapsed() < SNAPSHOT_AGE
    }

    pub fn page(&self, run_id: &str, cursor: Option<&str>) -> Result<Page, FileError> {
        if !self.current(run_id) {
            return Err(FileError::UiStale);
        }
        let index = match cursor {
            Some(cursor) => self
                .pages
                .iter()
                .position(|(token, _, _)| token == cursor)
                .ok_or(FileError::UiStale)?,
            None => 0,
        };
        let (_, start, end) = self.pages[index];
        Ok(Page {
            snapshot: self.id.clone(),
            nodes: self.nodes[start..end].to_vec(),
            next_cursor: self.pages.get(index + 1).map(|(token, _, _)| token.clone()),
            truncated: self.truncated,
        })
    }

    pub fn element(
        &self,
        run_id: &str,
        snapshot: &str,
        element: &str,
    ) -> Result<(K, String), FileError> {
        if self.id != snapshot || !self.current(run_id) {
            return Err(FileError::UiStale);
        }
        self.keys.get(element).cloned().ok_or(FileError::UiStale)
    }
}

pub(super) fn default_action<'a>(names: impl Iterator<Item = &'a str>) -> Option<i32> {
    names
        .enumerate()
        .filter_map(|(index, name)| {
            let priority = match name.trim().to_ascii_lowercase().as_str() {
                "click" => 0,
                "press" => 1,
                "activate" => 2,
                "toggle" => 3,
                _ => return None,
            };
            Some((priority, index as i32))
        })
        .min()
        .map(|(_, index)| index)
}

/// Characters toolkits draw in place of hidden text (GTK, Qt, Chromium and plain asterisks).
const MASK_CHARS: &[char] = &['•', '●', '∗', '*', '⦁'];
/// Labels that name a secret field, matched case-insensitively anywhere in the control's name.
const SECRET_WORDS: &[&str] = &[
    "password",
    "passwd",
    "passphrase",
    "passcode",
    "mật khẩu",
    "mat khau",
    "mã pin",
    "contraseña",
    "mot de passe",
    "passwort",
    "senha",
    "пароль",
    "密码",
    "密碼",
    "パスワード",
    "비밀번호",
    "kata sandi",
    "wachtwoord",
    "hasło",
    "heslo",
    "lösenord",
    "salasana",
    "adgangskode",
    "jelszó",
    "รหัสผ่าน",
    "şifre",
];

/// Whether text is entirely hidden-character masking.
pub(super) fn is_masked(text: &str) -> bool {
    let text = text.trim();
    !text.is_empty() && text.chars().all(|c| MASK_CHARS.contains(&c))
}

/// Whether an editable control holds a secret. GTK 4 reports password entries as plain text
/// boxes, so the role alone misses them: the label and masked content count too.
pub(super) fn is_secret_field(role: atspi::Role, editable: bool, name: &str, text: &str) -> bool {
    if role == atspi::Role::PasswordText {
        return true;
    }
    if !editable {
        return false;
    }
    let name = name.to_lowercase();
    SECRET_WORDS.iter().any(|word| name.contains(word))
        || name
            .split(|c: char| !c.is_alphanumeric())
            .any(|word| word == "pin")
        || is_masked(text)
}

pub(super) fn check_password(
    role: atspi::Role,
    editable: bool,
    name: &str,
    text: &str,
) -> Result<(), FileError> {
    if is_secret_field(role, editable, name, text) {
        Err(FileError::PasswordEntry)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeTree;

    impl TreeSource for FakeTree {
        type Key = usize;

        async fn node(&self, key: &usize) -> Option<(Node, Vec<usize>)> {
            let children = match key {
                0 => (1..1200).collect(),
                _ => Vec::new(),
            };
            let node = Node {
                role: "button".into(),
                name: format!("\u{202e}\u{2066}\t\u{0085}{}", "ệ".repeat(210)),
                ..Node::default()
            };
            Some((node, children))
        }
    }

    #[tokio::test]
    async fn bounds_pages_and_keeps_ids_stable_and_scoped() {
        let snapshot = Snapshot::read(
            &FakeTree,
            0,
            "run".into(),
            Instant::now() + Duration::from_secs(1),
        )
        .await
        .unwrap();
        let mut page = snapshot.page("run", None).unwrap();
        let snapshot_id = page.snapshot.clone();
        let root = page.nodes[0].element.clone();
        let mut count = 0;
        loop {
            assert!(page.truncated);
            assert!(page.nodes.len() <= PAGE_NODES);
            assert!(serde_json::to_vec(&page).unwrap().len() < PAGE_BYTES + 1024);
            assert_eq!(page.snapshot, snapshot_id);
            for node in page.nodes {
                assert_eq!(node.name, "ệ".repeat(200));
                if count > 0 {
                    assert_eq!(node.parent.as_deref(), Some(root.as_str()));
                }
                assert_eq!(
                    snapshot
                        .element("run", &snapshot_id, &node.element)
                        .unwrap()
                        .0,
                    count
                );
                count += 1;
            }
            let Some(cursor) = page.next_cursor else {
                break;
            };
            assert!(matches!(
                snapshot.page("another run", Some(&cursor)),
                Err(FileError::UiStale)
            ));
            page = snapshot.page("run", Some(&cursor)).unwrap();
        }
        assert_eq!(count, MAX_NODES);
        assert_eq!(
            snapshot.element("run", "old snapshot", &root),
            Err(FileError::UiStale)
        );
        assert_eq!(
            snapshot.element("another run", &snapshot_id, &root),
            Err(FileError::UiStale)
        );
        assert!(matches!(
            snapshot.page("run", Some("old cursor")),
            Err(FileError::UiStale)
        ));
    }

    #[tokio::test]
    async fn limits_depth_even_with_an_unbounded_source() {
        struct Chain;
        impl TreeSource for Chain {
            type Key = usize;
            async fn node(&self, key: &usize) -> Option<(Node, Vec<usize>)> {
                Some((Node::default(), vec![key + 1]))
            }
        }
        let snapshot = Snapshot::read(
            &Chain,
            0,
            "run".into(),
            Instant::now() + Duration::from_secs(1),
        )
        .await
        .unwrap();
        let page = snapshot.page("run", None).unwrap();
        assert!(page.truncated);
        assert_eq!(page.nodes.len(), usize::from(MAX_DEPTH) + 1);
        assert_eq!(page.nodes.last().unwrap().depth, MAX_DEPTH);
    }

    #[tokio::test]
    async fn expired_snapshots_refuse_pages_and_elements() {
        let mut snapshot = Snapshot::read(
            &FakeTree,
            1,
            "run".into(),
            Instant::now() + Duration::from_secs(1),
        )
        .await
        .unwrap();
        snapshot.created -= SNAPSHOT_AGE;
        assert!(matches!(
            snapshot.page("run", None),
            Err(FileError::UiStale)
        ));
        assert_eq!(
            snapshot.element("run", &snapshot.id, &snapshot.nodes[0].element),
            Err(FileError::UiStale),
        );
    }

    #[test]
    fn picks_the_default_click_action_and_refuses_password_entry() {
        assert_eq!(
            default_action(["show menu", "Toggle", " Press "].into_iter()),
            Some(2)
        );
        assert_eq!(default_action(["delete", "show menu"].into_iter()), None);
        assert_eq!(
            check_password(atspi::Role::PasswordText, false, "", ""),
            Err(FileError::PasswordEntry)
        );
        assert_eq!(
            check_password(atspi::Role::Text, true, "Họ tên", "Nguyễn Văn A"),
            Ok(())
        );
    }

    #[test]
    fn recognises_password_fields_that_report_a_plain_text_role() {
        // GTK 4 reports password entries as text boxes; only the masked content tells them apart.
        assert!(is_secret_field(atspi::Role::Entry, true, "", "••••••••••"));
        assert!(is_secret_field(atspi::Role::Text, true, "", "●●●●"));
        assert!(is_secret_field(atspi::Role::Text, true, "Mật khẩu", ""));
        assert!(is_secret_field(
            atspi::Role::Entry,
            true,
            "Confirm Password",
            ""
        ));
        assert!(is_secret_field(atspi::Role::Entry, true, "PIN", ""));
        assert!(is_secret_field(atspi::Role::Entry, true, "Contraseña", ""));
        assert!(is_secret_field(atspi::Role::Entry, true, "パスワード", ""));
        assert!(!is_secret_field(
            atspi::Role::Entry,
            true,
            "Họ tên",
            "Nguyễn Văn A"
        ));
        assert!(!is_secret_field(
            atspi::Role::Entry,
            true,
            "Shopping list",
            "a * b"
        ));
        assert!(!is_secret_field(atspi::Role::Entry, true, "Spinner", ""));
        // A non-editable control is never treated as a secret field by name or content alone.
        assert!(!is_secret_field(
            atspi::Role::Button,
            false,
            "Reset password",
            ""
        ));
        assert!(is_masked("••••") && !is_masked("") && !is_masked("a•"));
    }
}
