use std::{
    future::Future,
    sync::{Arc, Mutex},
};

use keyring_core::{CredentialStore, Entry, Error};
use reqwest::Url;

pub(crate) trait KeyStore: Send + Sync {
    fn get(&self, origin: &Url) -> impl Future<Output = Result<Option<String>, ()>> + Send;
    fn put(&self, origin: &Url, key: &str) -> impl Future<Output = Result<(), ()>> + Send;
    fn delete(&self, origin: &Url) -> impl Future<Output = Result<(), ()>> + Send;
}

#[derive(Default)]
pub(crate) struct SecretService(Arc<Mutex<Option<Arc<CredentialStore>>>>);

impl SecretService {
    async fn with_entry<T: Send + 'static>(
        &self,
        origin: &Url,
        work: impl FnOnce(Entry) -> Result<T, Error> + Send + 'static,
    ) -> Result<T, ()> {
        let store = self.0.clone();
        let origin = origin.origin().ascii_serialization();
        tokio::task::spawn_blocking(move || {
            let store = {
                let mut guard = store.lock().unwrap();
                if guard.is_none() {
                    *guard = Some(zbus_secret_service_keyring_store::Store::new()?);
                }
                guard.as_ref().unwrap().clone()
            };
            work(Entry::new_in_store(&store, "run.ownbot.desktop", &origin)?)
        })
        .await
        .map_err(|_| ())?
        .map_err(|_| ())
    }
}

impl KeyStore for SecretService {
    async fn get(&self, origin: &Url) -> Result<Option<String>, ()> {
        self.with_entry(origin, |entry| match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(Error::NoEntry) => Ok(None),
            Err(err) => Err(err),
        })
        .await
    }

    async fn put(&self, origin: &Url, key: &str) -> Result<(), ()> {
        let key = key.to_owned();
        self.with_entry(origin, move |entry| entry.set_password(&key))
            .await
    }

    async fn delete(&self, origin: &Url) -> Result<(), ()> {
        self.with_entry(origin, |entry| match entry.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(err) => Err(err),
        })
        .await
    }
}
