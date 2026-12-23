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
}
