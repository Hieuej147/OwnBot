use std::{future::Future, pin::Pin, time::Duration};

use reqwest::{header, Method, Url};
use serde::de::DeserializeOwned;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Error {
    Unauthorized,
    Missing,
    MethodNotAllowed,
    Failed,
    InvalidResponse,
}

pub(crate) struct Request<'a> {
    pub method: Method,
    pub url: Url,
    pub key: Option<&'a str>,
    pub json: Option<Value>,
    pub stream: bool,
}

impl Request<'_> {
    pub fn get(url: Url) -> Self {
        Self {
            method: Method::GET,
            url,
            key: None,
            json: None,
            stream: false,
        }
    }
}

pub(crate) enum Body {
    Network(reqwest::Response),
    #[cfg(test)]
    Fake(Value),
}

impl Body {
    pub async fn json<T: DeserializeOwned>(self) -> Result<T, Error> {
        let mut response = match self {
            Self::Network(response) => response,
            #[cfg(test)]
            Self::Fake(value) => {
                return serde_json::from_value(value).map_err(|_| Error::InvalidResponse)
            }
        };
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| Error::Failed)? {
            if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
                return Err(Error::Failed);
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| Error::InvalidResponse)
    }
}

type ResponseFuture<'a> = Pin<Box<dyn Future<Output = Result<Body, Error>> + Send + 'a>>;

pub(crate) trait HttpClient: Send + Sync {
    fn send<'a>(&'a self, request: Request<'a>) -> ResponseFuture<'a>;
}

pub(crate) struct Client(reqwest::Client);

impl Client {
    pub fn new() -> reqwest::Result<Self> {
        reqwest::Client::builder()
            .user_agent(concat!("OwnBot-Desktop/", env!("CARGO_PKG_VERSION")))
            .no_proxy()
            .connect_timeout(Duration::from_secs(8))
            .read_timeout(Duration::from_secs(40))
            // Reject every redirect so credentials and flow bodies stay at their exact endpoint.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map(Self)
    }
}

pub(crate) fn check_status(status: reqwest::StatusCode) -> Result<(), Error> {
    if status.is_success() {
        return Ok(());
    }
    #[cfg(debug_assertions)]
    eprintln!("OwnBot desktop HTTP status {}", status.as_u16());
    match status.as_u16() {
        401 => Err(Error::Unauthorized),
        404 => Err(Error::Missing),
        405 => Err(Error::MethodNotAllowed),
        _ => Err(Error::Failed),
    }
}

impl HttpClient for Client {
    fn send<'a>(&'a self, request: Request<'a>) -> ResponseFuture<'a> {
        Box::pin(async move {
            let mut builder = self.0.request(request.method, request.url);
            if request.stream {
                builder = builder.header(header::ACCEPT, "text/event-stream");
            } else {
                builder = builder.timeout(Duration::from_secs(15));
            }
            if let Some(key) = request.key {
                builder = builder.bearer_auth(key);
            }
            if let Some(json) = request.json {
                builder = builder.json(&json);
            }
            let response = builder.send().await.map_err(|_| Error::Failed)?;
            check_status(response.status())?;
            Ok(Body::Network(response))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_http_failures_without_request_details() {
        for (status, expected) in [
            (401, Err(Error::Unauthorized)),
            (404, Err(Error::Missing)),
            (405, Err(Error::MethodNotAllowed)),
            (500, Err(Error::Failed)),
            (503, Err(Error::Failed)),
            (200, Ok(())),
        ] {
            assert_eq!(
                check_status(reqwest::StatusCode::from_u16(status).unwrap()),
                expected
            );
        }
    }
}
