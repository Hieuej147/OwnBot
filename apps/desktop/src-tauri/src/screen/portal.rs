use std::{fs, io, path::PathBuf, time::Duration};

use ashpd::{
    desktop::{
        remote_desktop::{DeviceType, KeyState, RemoteDesktop, SelectDevicesOptions},
        screencast::{Screencast, SelectSourcesOptions, SourceType},
        screenshot::Screenshot,
        CreateSessionOptions, PersistMode, Session,
    },
    zbus::Connection,
};
use image::{imageops::FilterType, ImageFormat, ImageReader, Limits};
use reqwest::Url;

use super::{idle, Event, Geometry, Held, InputPortal, RegionMapping, MAX_PNG_BYTES};
use crate::files::FileError;

const PORTAL_STEP: Duration = Duration::from_secs(90);
const PORTAL_INPUT: Duration = Duration::from_secs(2);

fn portal_error(error: ashpd::Error) -> FileError {
    match error {
        ashpd::Error::Response(_)
        | ashpd::Error::Portal(
            ashpd::PortalError::NotAllowed(_) | ashpd::PortalError::Cancelled(_),
        ) => FileError::PortalDenied,
        _ => FileError::PortalUnavailable,
    }
}

pub(super) struct Portal {
    remote: RemoteDesktop,
    session: Session<RemoteDesktop>,
    connection: Connection,
    stream: u32,
    pub(super) size: (i32, i32),
}

impl Portal {
    pub(super) async fn create() -> Result<Self, FileError> {
        // Each control session has its own bus sender. Dropping it also closes portal resources
        // when cancellation happens before ashpd can return a session handle.
        let connection = tokio::time::timeout(PORTAL_INPUT, Connection::session())
            .await
            .map_err(|_| FileError::PortalUnavailable)?
            .map_err(|_| FileError::PortalUnavailable)?;
        let (remote, session) = tokio::time::timeout(PORTAL_INPUT, async {
            let remote = RemoteDesktop::with_connection(connection.clone()).await?;
            let session = remote
                .create_session(CreateSessionOptions::default())
                .await?;
            Ok((remote, session))
        })
        .await
        .map_err(|_| FileError::PortalUnavailable)?
        .map_err(portal_error)?;
        Ok(Self {
            remote,
            session,
            connection,
            stream: 0,
            size: (0, 0),
        })
    }

    pub(super) async fn start(
        &mut self,
        restore: Option<&str>,
    ) -> Result<Option<String>, FileError> {
        idle::single_output().await?;
        let (stream, size, restore_token) = tokio::time::timeout(PORTAL_STEP, async {
            let devices = DeviceType::KEYBOARD | DeviceType::POINTER;
            let select = SelectDevicesOptions::default()
                .set_devices(devices)
                .set_persist_mode(PersistMode::ExplicitlyRevoked)
                .set_restore_token(restore);
            self.remote
                .select_devices(&self.session, select)
                .await?
                .response()?;
            Screencast::with_connection(self.connection.clone())
                .await?
                .select_sources(
                    &self.session,
                    SelectSourcesOptions::default()
                        .set_sources(SourceType::MONITOR)
                        .set_multiple(false),
                )
                .await?
                .response()?;
            let response = self
                .remote
                .start(&self.session, None, Default::default())
                .await?;
            let selected = response.response()?;
            if !selected.devices().contains(devices) {
                return Err(FileError::PortalDenied);
            }
            let [stream] = selected.streams() else {
                return Err(FileError::PortalUnavailable);
            };
            let size = stream.size().ok_or(FileError::PortalUnavailable)?;
            Ok((
                stream.pipe_wire_node_id(),
                size,
                selected.restore_token().map(str::to_owned),
            ))
        })
        .await
        .map_err(|_| FileError::PortalUnavailable)??;
        self.stream = stream;
        self.size = size;
        Ok(restore_token)
    }
}

impl From<ashpd::Error> for FileError {
    fn from(error: ashpd::Error) -> Self {
        portal_error(error)
    }
}

impl InputPortal for Portal {
    async fn inject(&mut self, event: Event) -> Result<(), FileError> {
        let state = |pressed| {
            if pressed {
                KeyState::Pressed
            } else {
                KeyState::Released
            }
        };
        tokio::time::timeout(PORTAL_INPUT, async {
            match event {
                Event::Move(x, y) => {
                    self.remote
                        .notify_pointer_motion_absolute(
                            &self.session,
                            self.stream,
                            x,
                            y,
                            Default::default(),
                        )
                        .await
                }
                Event::Set(Held::Key(key), pressed) => {
                    self.remote
                        .notify_keyboard_keysym(
                            &self.session,
                            key,
                            state(pressed),
                            Default::default(),
                        )
                        .await
                }
                Event::Set(Held::Button(button), pressed) => {
                    self.remote
                        .notify_pointer_button(
                            &self.session,
                            button,
                            state(pressed),
                            Default::default(),
                        )
                        .await
                }
                Event::Scroll(dx, dy) => {
                    self.remote
                        .notify_pointer_axis(
                            &self.session,
                            f64::from(dx),
                            f64::from(dy),
                            Default::default(),
                        )
                        .await
                }
                Event::FinishScroll => {
                    self.remote
                        .notify_pointer_axis(
                            &self.session,
                            0.0,
                            0.0,
                            ashpd::desktop::remote_desktop::NotifyPointerAxisOptions::default()
                                .set_finish(true),
                        )
                        .await
                }
            }
        })
        .await
        .map_err(|_| FileError::PortalUnavailable)?
        .map_err(portal_error)
    }

    async fn close(&mut self) {
        let _ = tokio::time::timeout(PORTAL_INPUT, self.session.close()).await;
    }
}

pub(super) async fn capture(
    max_size: u32,
    crop: Option<(Geometry, RegionMapping)>,
) -> Result<(Vec<u8>, Geometry), FileError> {
    idle::single_output().await?;
    let screenshot = tokio::time::timeout(PORTAL_STEP, async {
        let connection = Connection::session()
            .await
            .map_err(|_| FileError::PortalUnavailable)?;
        Screenshot::request()
            .connection(Some(connection))
            .interactive(false)
            .send()
            .await?
            .response()
            .map_err(portal_error)
    })
    .await
    .map_err(|_| FileError::PortalUnavailable)??;
    let path = Url::parse(screenshot.uri().as_str())
        .ok()
        .filter(|url| url.scheme() == "file" && url.query().is_none() && url.fragment().is_none())
        .and_then(|url| url.to_file_path().ok())
        .ok_or(FileError::PortalUnavailable)?;
    tokio::task::spawn_blocking(move || decode(path, max_size, crop))
        .await
        .map_err(|_| FileError::IoError)?
}

fn decode(
    path: PathBuf,
    max_size: u32,
    crop: Option<(Geometry, RegionMapping)>,
) -> Result<(Vec<u8>, Geometry), FileError> {
    let canonical = path.canonicalize()?;
    let temp_dirs = [
        Some(std::env::temp_dir()),
        Some(PathBuf::from("/tmp")),
        Some(PathBuf::from("/var/tmp")),
        std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from),
    ];
    let remove = temp_dirs
        .into_iter()
        .flatten()
        .filter_map(|dir| dir.canonicalize().ok())
        .any(|dir| canonical.starts_with(dir));
    let result = (|| {
        let metadata = fs::metadata(&canonical)?;
        if !metadata.is_file() || metadata.len() > 192 * 1024 * 1024 {
            return Err(FileError::InvalidData);
        }
        let file = fs::File::open(&canonical)?;
        let mut reader = ImageReader::with_format(io::BufReader::new(file), ImageFormat::Png);
        let mut limits = Limits::default();
        limits.max_image_width = Some(32768);
        limits.max_image_height = Some(32768);
        limits.max_alloc = Some(192 * 1024 * 1024);
        reader.limits(limits);
        let image = reader.decode().map_err(|_| FileError::InvalidData)?;
        let (scaled, geometry) = prepare_image(image, max_size, crop)?;
        let mut png = io::Cursor::new(Vec::new());
        scaled
            .write_to(&mut png, ImageFormat::Png)
            .map_err(|_| FileError::IoError)?;
        let png = png.into_inner();
        if png.len() > MAX_PNG_BYTES {
            return Err(FileError::InvalidData);
        }
        Ok((png, geometry))
    })();
    if remove && path == canonical {
        let _ = fs::remove_file(&path);
    } else if remove
        && path
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.is_file())
    {
        let _ = fs::remove_file(&canonical);
    }
    result
}

pub(super) fn prepare_image(
    mut image: image::DynamicImage,
    max_size: u32,
    crop: Option<(Geometry, RegionMapping)>,
) -> Result<(image::DynamicImage, Geometry), FileError> {
    let (screen_width, screen_height) = (image.width(), image.height());
    if let Some((full, mapping)) = crop {
        if (screen_width, screen_height) != (full.screen_width, full.screen_height) {
            return Err(FileError::InvalidData);
        }
        let bounds = mapping.device_bounds(screen_width, screen_height);
        image = image.crop_imm(bounds.x, bounds.y, bounds.width, bounds.height);
    }
    // Encode an 8-bit PNG even when the compositor returns a high-depth image.
    let mut image = image::DynamicImage::ImageRgba8(image.into_rgba8());
    if image.width().max(image.height()) > max_size {
        image = image.resize(max_size, max_size, FilterType::Triangle);
    }
    let geometry = Geometry {
        width: image.width(),
        height: image.height(),
        screen_width,
        screen_height,
    };
    Ok((image, geometry))
}
