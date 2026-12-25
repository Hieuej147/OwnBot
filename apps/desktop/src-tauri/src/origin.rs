use reqwest::Url;

pub(crate) fn normalize(input: &str) -> Option<Url> {
    let (scheme, rest) = input.trim().split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
        return None;
    }
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.is_empty()
        || authority.contains(['/', '\\', '?', '#', '@', '%'])
        || authority
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }

    let url = Url::parse(input.trim()).ok()?;
    if url.scheme() == "http" {
        // Require the literal loopback names, not alternative spellings normalized by URL parsing.
        let authority = authority.to_ascii_lowercase();
        let loopback = ["localhost", "127.0.0.1", "[::1]"].iter().any(|host| {
            authority == *host
                || authority
                    .strip_prefix(*host)
                    .is_some_and(|port| port.starts_with(':'))
        });
        if !loopback || !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
            return None;
        }
    }
    Some(url)
}

pub(crate) fn same_origin(a: &Url, b: &Url) -> bool {
    matches!(a.scheme(), "http" | "https") && a.origin() == b.origin()
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Navigation {
    Allow,
    External,
    Block,
}

pub(crate) fn navigation(origin: Option<&Url>, target: &Url) -> Navigation {
    if !matches!(target.scheme(), "http" | "https")
        || !target.username().is_empty()
        || target.password().is_some()
    {
        Navigation::Block
    } else if origin.is_some_and(|origin| same_origin(origin, target)) {
        Navigation::Allow
    } else {
        Navigation::External
    }
}

/// A frame document the host page creates itself: an empty frame, an `srcdoc` page, a blob
/// from the host origin, a base64 PDF, or a video player the host embeds. WebKitGTK asks the navigation policy for every frame, so these would
/// otherwise be blocked and HTML pages, PDF previews and videos would stay blank.
pub(crate) fn frame_document(origin: Option<&Url>, target: &Url) -> bool {
    match target.scheme() {
        "about" => matches!(target.as_str(), "about:blank" | "about:srcdoc"),
        "blob" => origin.is_some_and(|origin| origin.origin() == target.origin()),
        // The file preview embeds PDFs as base64 data URLs; WebKitGTK renders them with its PDF viewer.
        "data" => target.path().starts_with("application/pdf;base64,"),
        // The video players the host CSP allows in `frame-src` (client-core video-embed.ts).
        "https" => {
            target.username().is_empty()
                && target.password().is_none()
                && target.port().is_none()
                && match target.host_str() {
                    Some("www.youtube-nocookie.com") => target.path().starts_with("/embed/"),
                    Some("player.vimeo.com") => target.path().starts_with("/video/"),
                    _ => false,
                }
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_server_origins() {
        for (input, output) in [
            (" HTTPS://Example.test:443/ ", "https://example.test/"),
            ("https://example.test:8443", "https://example.test:8443/"),
            ("http://localhost:5173", "http://localhost:5173/"),
            ("http://127.0.0.1", "http://127.0.0.1/"),
            ("http://[::1]:3000/", "http://[::1]:3000/"),
        ] {
            assert_eq!(normalize(input).unwrap().as_str(), output);
        }
        for input in [
            "example.test",
            "http://example.test",
            "http://127.1",
            "http://127.0.0.2",
            "https://user:pass@example.test",
            "https://@example.test",
            "https://example.test/a/..",
            "https://example.test//",
            "https://example.test?",
            "https://example.test/#",
            "https:///example.test",
            "https://example.test\\",
            "file:///tmp",
        ] {
            assert!(normalize(input).is_none(), "{input}");
        }
    }

    #[test]
    fn locks_navigation_to_origin() {
        let origin = normalize("https://example.test").unwrap();
        for (target, decision) in [
            ("https://example.test/c/new", Navigation::Allow),
            ("https://example.test:444/", Navigation::External),
            ("http://example.test/", Navigation::External),
            ("https://external.test/", Navigation::External),
            ("file:///tmp", Navigation::Block),
            ("data:text/plain,test", Navigation::Block),
            ("ownbot://mobile-sign-in", Navigation::Block),
        ] {
            assert_eq!(
                navigation(Some(&origin), &Url::parse(target).unwrap()),
                decision
            );
        }
    }

    #[test]
    fn allows_only_frame_documents_the_host_page_creates() {
        let origin = normalize("https://example.test").unwrap();
        for (target, allowed) in [
            ("about:srcdoc", true),
            ("about:blank", true),
            (
                "blob:https://example.test/0b3c6f1e-7d2a-4c55-9a1e-2f4b8c9d0e11",
                true,
            ),
            (
                "blob:https://external.test/0b3c6f1e-7d2a-4c55-9a1e-2f4b8c9d0e11",
                false,
            ),
            ("blob:null/0b3c6f1e-7d2a-4c55-9a1e-2f4b8c9d0e11", false),
            ("about:blank?x=1", false),
            ("about:config", false),
            ("data:application/pdf;base64,JVBERi0xLjQK", true),
            ("data:application/pdf,%25PDF-1.4", false),
            ("data:text/html,test", false),
            ("data:text/html;base64,PHNjcmlwdD4=", false),
            ("https://example.test/", false),
        ] {
            assert_eq!(
                frame_document(Some(&origin), &Url::parse(target).unwrap()),
                allowed,
                "{target}"
            );
        }
        assert!(!frame_document(
            None,
            &Url::parse("blob:https://example.test/x").unwrap()
        ));
    }

    // Video links in chat play in these players on the web; the desktop blanked them.
    #[test]
    fn allows_only_the_video_players_the_host_embeds() {
        let origin = normalize("https://example.test").unwrap();
        for (target, allowed) in [
            ("https://www.youtube-nocookie.com/embed/0e3GPea1Tyg", true),
            (
                "https://www.youtube-nocookie.com/embed/0e3GPea1Tyg?start=10",
                true,
            ),
            ("https://player.vimeo.com/video/76979871", true),
            (
                "https://player.vimeo.com/video/76979871?h=8272103f6e#t=5s",
                true,
            ),
            ("https://www.youtube-nocookie.com/", false),
            ("https://www.youtube.com/embed/0e3GPea1Tyg", false),
            ("https://player.vimeo.com/", false),
            ("http://www.youtube-nocookie.com/embed/0e3GPea1Tyg", false),
            (
                "https://www.youtube-nocookie.com:8443/embed/0e3GPea1Tyg",
                false,
            ),
            ("https://user@player.vimeo.com/video/76979871", false),
            (
                "https://player.vimeo.com.example.test/video/76979871",
                false,
            ),
        ] {
            assert_eq!(
                frame_document(Some(&origin), &Url::parse(target).unwrap()),
                allowed,
                "{target}"
            );
        }
    }
}
