use reqwest::Url;

fn hex(bytes: &[u8]) -> bool {
    bytes.iter().all(u8::is_ascii_hexdigit)
}

pub(crate) fn uuid(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && hex(&b[..8])
        && hex(&b[9..13])
        && hex(&b[14..18])
        && hex(&b[19..23])
        && hex(&b[24..])
        && (matches!(b[19].to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b')
            && matches!(b[14], b'1'..=b'8')
            || value == "00000000-0000-0000-0000-000000000000"
            || value.eq_ignore_ascii_case("ffffffff-ffff-ffff-ffff-ffffffffffff"))
}

pub(crate) fn token(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn parameter(url: &Url, host: &str, name: &str) -> Option<String> {
    if url.scheme() != "ownbot"
        || url.host_str() != Some(host)
        || !url.path().is_empty()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let mut pairs = url.query_pairs();
    let (key, value) = pairs.next()?;
    (key == name && pairs.next().is_none()).then(|| value.into_owned())
}

pub(crate) fn thread(url: &Url) -> Option<String> {
    parameter(url, "open", "thread")
        .filter(|value| uuid(value))
        .map(|id| id.to_ascii_lowercase())
}

pub(crate) fn sign_in_code(url: &Url) -> Option<String> {
    let code = parameter(url, "mobile-sign-in", "code")?;
    let (flow, secret) = code.split_once('.')?;
    (uuid(flow) && !flow.bytes().any(|c| c.is_ascii_uppercase()) && token(secret)).then_some(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "22222222-2222-4222-8222-222222222222";

    #[test]
    fn only_open_links_route_to_threads() {
        let parse = |url: &str| thread(&Url::parse(url).unwrap());
        assert_eq!(
            parse(&format!("ownbot://open?thread={ID}")).as_deref(),
            Some(ID)
        );
        for url in [
            format!("ownbot://mobile-sign-in?thread={ID}"),
            format!("https://open?thread={ID}"),
            format!("ownbot://open?thread={ID}&thread={ID}"),
            format!("ownbot://open/path?thread={ID}"),
            "ownbot://open?thread=invalid".into(),
        ] {
            assert_eq!(parse(&url), None);
        }
    }

    #[test]
    fn sign_in_uses_the_mobile_return_schema() {
        let secret = "a".repeat(43);
        let valid = format!("{ID}.{secret}");
        let parse = |query: &str| {
            sign_in_code(&Url::parse(&format!("ownbot://mobile-sign-in?{query}")).unwrap())
        };
        assert_eq!(
            parse(&format!("code={valid}")).as_deref(),
            Some(valid.as_str())
        );
        for query in [
            format!("code={ID}.short"),
            format!("code=not-a-uuid.{secret}"),
            format!("code={valid}&extra=anything"),
            format!("code={valid}#invalid"),
            format!("code={ID}.{}%2B", "a".repeat(42)),
        ] {
            assert_eq!(parse(&query), None);
        }
    }
}
