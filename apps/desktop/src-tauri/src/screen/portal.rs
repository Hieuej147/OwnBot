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
    pub(super) position: Option<(i32, i32)>,
    pub(super) output: u32,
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
            output: 0,
            position: None,
            size: (0, 0),
        })
    }

    pub(super) async fn start(
        &mut self,
        restore: Option<&str>,
    ) -> Result<Option<String>, FileError> {
        let before = idle::layout().await?;
        let (stream, size, position, restore_token) = tokio::time::timeout(PORTAL_STEP, async {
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
                stream.position(),
                selected.restore_token().map(str::to_owned),
            ))
        })
        .await
        .map_err(|_| FileError::PortalUnavailable)??;
        self.stream = stream;
        self.size = size;
        self.position = position;
        let layout = idle::layout().await?;
        // Never infer the selected output from a different desktop after the picker closes.
        if before != layout {
            return Err(FileError::PortalUnavailable);
        }
        self.output = if layout.len() == 1 {
            *layout.keys().next().ok_or(FileError::PortalUnavailable)?
        } else {
            let mut matches = layout
                .iter()
                .filter(|(_, m)| m.position == self.position && m.size == self.size);
            let (&name, _) = matches.next().ok_or(FileError::PortalUnavailable)?;
            if matches.next().is_some() {
                return Err(FileError::PortalUnavailable);
            }
            name
        };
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

fn monitor_crop(
    layout: &idle::Layout,
    selected: u32,
    width: u32,
    height: u32,
) -> Result<Option<super::Region>, FileError> {
    let monitor = layout.get(&selected).ok_or(FileError::PortalUnavailable)?;
    if layout.len() == 1 {
        return Ok(None);
    }
    // Map shared logical edges identically, including negative desktop origins.
    let axis = |horizontal: bool, pixels: u32| -> Result<(u32, u32), FileError> {
        let edges = |m: &idle::Monitor| {
            let (x, y) = m.position.ok_or(FileError::PortalUnavailable)?;
            let (start, len) = if horizontal {
                (x, m.size.0)
            } else {
                (y, m.size.1)
            };
            if len <= 0 {
                return Err(FileError::PortalUnavailable);
            }
            Ok((i64::from(start), i64::from(start) + i64::from(len)))
        };
        let (start, end) = edges(monitor)?;
        let (mut low, mut high) = (start, end);
        for m in layout.values() {
            let (a, b) = edges(m)?;
            low = low.min(a);
            high = high.max(b);
        }
        let project =
            |v: i64| ((v - low) as f64 * f64::from(pixels) / (high - low) as f64).round() as u32;
        let (a, b) = (project(start), project(end));
        if a >= b || b > pixels {
            return Err(FileError::PortalUnavailable);
        }
        Ok((a, b - a))
    };
    let (x, width) = axis(true, width)?;
    let (y, height) = axis(false, height)?;
    Ok(Some(super::Region {
        x,
        y,
        width,
        height,
    }))
}

fn crop_image(
    image: image::DynamicImage,
    bounds: Option<super::Region>,
) -> Result<image::DynamicImage, FileError> {
    let Some(b) = bounds else { return Ok(image) };
    if b.width == 0
        || b.height == 0
        || b.x
            .checked_add(b.width)
            .is_none_or(|end| end > image.width())
        || b.y
            .checked_add(b.height)
            .is_none_or(|end| end > image.height())
    {
        return Err(FileError::PortalUnavailable);
    }
    Ok(image.crop_imm(b.x, b.y, b.width, b.height))
}

pub(super) async fn capture(
    layout: idle::Layout,
    selected: u32,
    max_size: u32,
    crop: Option<(Geometry, RegionMapping)>,
) -> Result<(Vec<u8>, Geometry), FileError> {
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
    let selection = idle::layout().await.and_then(|after| {
        if !after.contains_key(&selected) {
            return Err(FileError::PortalUnavailable);
        }
        // Discard a stale frame without ending control for an unrelated output change.
        if after != layout {
            return Err(FileError::InvalidData);
        }
        Ok((layout, selected))
    });
    tokio::task::spawn_blocking(move || decode(path, max_size, crop, selection))
        .await
        .map_err(|_| FileError::IoError)?
}

fn decode(
    path: PathBuf,
    max_size: u32,
    crop: Option<(Geometry, RegionMapping)>,
    selection: Result<(idle::Layout, u32), FileError>,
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
        let (layout, selected) = selection?;
        let bounds = monitor_crop(&layout, selected, image.width(), image.height())?;
        let image = crop_image(image, bounds)?;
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

#[cfg(test)]
mod monitor_tests {
    use super::super::{Point, Region};
    use super::*;
    use idle::{Layout, Monitor};

    fn monitor(x: i32, y: i32, w: i32, h: i32) -> Monitor {
        Monitor {
            position: Some((x, y)),
            size: (w, h),
        }
    }

    #[test]
    fn side_by_side_outputs_share_an_edge() {
        let layout = Layout::from([
            (1, monitor(-1920, 0, 1920, 1080)),
            (2, monitor(0, 0, 1920, 1080)),
        ]);
        for (id, x) in [(1, 0), (2, 1920)] {
            assert_eq!(
                monitor_crop(&layout, id, 3840, 1080).unwrap(),
                Some(Region {
                    x,
                    y: 0,
                    width: 1920,
                    height: 1080
                })
            );
        }
        assert!(monitor_crop(&layout, 3, 3840, 1080).is_err());
    }

    #[test]
    fn mixed_scale_with_vertical_offset() {
        // A 1920x1080 panel at 1x and another at 1.5x, rendered at 1.5 pixels per logical unit.
        let layout = Layout::from([
            (1, monitor(0, 0, 1920, 1080)),
            (2, monitor(1920, 240, 1280, 720)),
        ]);
        assert_eq!(
            monitor_crop(&layout, 2, 4800, 1620).unwrap(),
            Some(Region {
                x: 2880,
                y: 360,
                width: 1920,
                height: 1080
            })
        );
        assert_eq!(
            monitor_crop(&layout, 1, 4800, 1620).unwrap(),
            Some(Region {
                x: 0,
                y: 0,
                width: 2880,
                height: 1620
            })
        );
    }

    #[test]
    fn outside_crop_is_rejected() {
        for x in [5, u32::MAX] {
            assert!(crop_image(
                image::DynamicImage::new_rgba8(10, 10),
                Some(Region {
                    x,
                    y: 0,
                    width: 6,
                    height: 10
                })
            )
            .is_err());
        }
    }

    #[test]
    fn cropped_click_is_stream_local() {
        let layout = Layout::from([
            (1, monitor(0, 0, 800, 600)),
            (2, monitor(800, 60, 640, 360)),
        ]);
        let bounds = monitor_crop(&layout, 2, 2160, 900).unwrap();
        let image = crop_image(image::DynamicImage::new_rgba8(2160, 900), bounds).unwrap();
        let (_, g) = prepare_image(image, 800, None).unwrap();
        assert_eq!(
            (g.screen_width, g.screen_height, g.width, g.height),
            (960, 540, 800, 450)
        );
        assert_eq!(
            g.point(Point { x: 400, y: 225 }, (640, 360)).unwrap(),
            (320., 180.)
        );
    }

    #[test]
    fn single_output_keeps_original_image_geometry() {
        let layout = Layout::from([(1, Monitor::default())]);
        let bounds = monitor_crop(&layout, 1, 1280, 800).unwrap();
        assert_eq!(bounds, None);
        let image = crop_image(image::DynamicImage::new_rgba8(1280, 800), bounds).unwrap();
        let (_, g) = prepare_image(image, 640, None).unwrap();
        assert_eq!(
            (g.screen_width, g.screen_height, g.width, g.height),
            (1280, 800, 640, 400)
        );
    }
}
