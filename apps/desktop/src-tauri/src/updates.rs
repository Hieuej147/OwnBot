use std::{cmp::Ordering, time::Duration};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{
    config::REPOSITORY,
    http::{HttpClient, Request},
    notify, window, Desktop,
};

#[derive(Clone, Serialize)]
pub(crate) struct Update {
    pub tag: String,
    pub url: String,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Identifier<'a> {
    Number(u64),
    Text(&'a str),
}

struct Version<'a> {
    core: [u64; 3],
    prerelease: Vec<Identifier<'a>>,
}

fn valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn number(value: &str) -> Option<u64> {
    if value.len() > 1 && value.starts_with('0') || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    value.parse().ok()
}

impl<'a> Version<'a> {
    fn parse(input: &'a str) -> Option<Self> {
        let without_build = if let Some((version, build)) = input.split_once('+') {
            if !build.split('.').all(valid_identifier) {
                return None;
            }
            version
        } else {
            input
        };
        let (core, pre) = without_build
            .split_once('-')
            .map_or((without_build, None), |(core, pre)| (core, Some(pre)));
        let mut parts = core.split('.');
        let core = [
            number(parts.next()?)?,
            number(parts.next()?)?,
            number(parts.next()?)?,
        ];
        if parts.next().is_some() {
            return None;
        }
        let mut prerelease = Vec::new();
        if let Some(pre) = pre {
            for part in pre.split('.') {
                if !valid_identifier(part) {
                    return None;
                }
                prerelease.push(if part.bytes().all(|byte| byte.is_ascii_digit()) {
                    Identifier::Number(number(part)?)
                } else {
                    Identifier::Text(part)
                });
            }
        }
        Some(Self { core, prerelease })
    }

    fn cmp(&self, other: &Self) -> Ordering {
        self.core
            .cmp(&other.core)
            .then_with(|| self.prerelease.is_empty().cmp(&other.prerelease.is_empty()))
            .then_with(|| self.prerelease.cmp(&other.prerelease))
    }
}

fn is_newer(tag: &str, current: &str) -> bool {
    let release = tag.strip_prefix("desktop-v").and_then(Version::parse);
    let installed = Version::parse(current);
    matches!((release, installed), (Some(release), Some(installed)) if release.cmp(&installed) == Ordering::Greater)
}

pub(crate) async fn run(app: AppHandle) {
    let state = app.state::<Desktop>();
    let mut daily = tokio::time::interval(Duration::from_secs(24 * 60 * 60));
    daily.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let endpoint = Url::parse(&format!(
        "https://api.github.com/repos/{REPOSITORY}/releases/latest"
    ))
    .unwrap();
    let mut notified = None;
    loop {
        tokio::select! {
            _ = daily.tick() => {},
            _ = state.check_updates.notified() => {},
        }
        if !state.config.get().update_checks {
            continue;
        }
        #[derive(Deserialize)]
        struct Release {
            tag_name: String,
        }

        *state.update_status.lock().unwrap() = "Checking for updates…";
        window::changed(&app);
        let release = match state.http.send(Request::get(endpoint.clone())).await {
            Ok(body) => body.json::<Release>().await.ok(),
            Err(_) => None,
        };
        if !state.config.get().update_checks {
            continue;
        }
        let Some(release) = release else {
            *state.update_status.lock().unwrap() = "Could not check for updates.";
            window::changed(&app);
            continue;
        };
        let tag = release.tag_name;
        let available = is_newer(&tag, env!("CARGO_PKG_VERSION")).then(|| Update {
            url: format!("https://github.com/{REPOSITORY}/releases/tag/{tag}"),
            tag: tag.clone(),
        });
        if available.is_some() && notified.as_deref() != Some(tag.as_str()) {
            notify::update(&app, &tag);
            notified = Some(tag);
        }
        *state.update.lock().unwrap() = available;
        *state.update_status.lock().unwrap() = "You have the latest desktop version.";
        window::changed(&app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_only_desktop_release_tags_using_semver_precedence() {
        for (tag, current, expected) in [
            ("desktop-v1.10.0", "1.2.0", true),
            ("desktop-v1.0.0", "1.0.0-rc.1", true),
            ("desktop-v1.0.0-rc.10", "1.0.0-rc.2", true),
            ("desktop-v1.0.0-beta", "1.0.0", false),
            ("desktop-v1.0.0+build.9", "1.0.0", false),
            ("desktop-v01.0.1", "1.0.0", false),
            ("desktop-v1.0.1-01", "1.0.0", false),
            ("desktop-v1.0.1-rc/1", "1.0.0", false),
            ("v1.0.1", "1.0.0", false),
        ] {
            assert_eq!(is_newer(tag, current), expected, "{tag}");
        }
    }
}
