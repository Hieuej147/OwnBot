use super::{
    accessibility::{self, Accessibility},
    idle, input, portal, tree, Action, Area, Geometry, Point, RegionMapping,
};
use crate::{computer::Frame, files::FileError, windows};

pub(super) type Control = input::Control<portal::Portal, idle::Watcher>;

pub(super) enum Input {
    Portal {
        geometry: Geometry,
        steps: Vec<input::Step>,
        typing: bool,
    },
    Element {
        element: String,
        snapshot: String,
        text: Option<String>,
    },
}

pub(super) trait ComputerDriver {
    async fn capture(
        &self,
        layout: idle::Layout,
        output: u32,
        max_size: u32,
        crop: Option<(Geometry, RegionMapping)>,
    ) -> Result<(Vec<u8>, Geometry), FileError>;
    async fn input(
        &self,
        control: &mut Control,
        run: &str,
        input: Input,
    ) -> Result<Frame, FileError>;
    async fn windows(&self, operation: windows::Operation) -> Result<Frame, FileError>;
    async fn ui_tree(&self, request: tree::Request) -> Result<tree::Page, FileError>;
}

#[derive(Default)]
pub(super) struct LinuxDriver {
    pub(super) accessibility: Accessibility,
}

impl ComputerDriver for LinuxDriver {
    async fn capture(
        &self,
        layout: idle::Layout,
        output: u32,
        max_size: u32,
        crop: Option<(Geometry, RegionMapping)>,
    ) -> Result<(Vec<u8>, Geometry), FileError> {
        portal::capture(layout, output, max_size, crop).await
    }

    async fn input(
        &self,
        control: &mut Control,
        run: &str,
        input: Input,
    ) -> Result<Frame, FileError> {
        let area = control.portal.area;
        match input {
            Input::Portal {
                geometry,
                steps,
                typing,
            } => {
                if typing {
                    accessibility::check_focused_password().await?;
                }
                control
                    .perform(steps, geometry, area, &mut input::RealTime)
                    .await?;
            }
            Input::Element {
                element,
                snapshot,
                text,
            } => {
                if let Some(bounds) = self
                    .accessibility
                    .act(run, &snapshot, &element, text.as_deref())
                    .await?
                {
                    let layout = idle::layout().await?;
                    let monitor = layout
                        .get(&control.portal.output)
                        .ok_or(FileError::PortalUnavailable)?;
                    let (geometry, point) = fallback_point(bounds, monitor, area)?;
                    let steps = Action::Click {
                        x: point.x,
                        y: point.y,
                        button: None,
                        double: None,
                    }
                    .steps(geometry)?;
                    control
                        .perform(steps, geometry, area, &mut input::RealTime)
                        .await?;
                }
            }
        }
        Ok(Frame::ScreenInput)
    }

    async fn windows(&self, operation: windows::Operation) -> Result<Frame, FileError> {
        windows::perform(operation).await
    }

    async fn ui_tree(&self, request: tree::Request) -> Result<tree::Page, FileError> {
        self.accessibility.read(request).await
    }
}

fn fallback_point(
    bounds: tree::Bounds,
    monitor: &idle::Monitor,
    area: Area,
) -> Result<(Geometry, Point), FileError> {
    let origin = monitor.position.ok_or(FileError::PortalUnavailable)?;
    let (x, y) = bounds.center();
    let x = x - f64::from(origin.0);
    let y = y - f64::from(origin.1);
    let (width, height) = monitor.size;
    if x < 0.0 || y < 0.0 || x >= f64::from(width) || y >= f64::from(height) {
        return Err(FileError::UiActionFailed);
    }
    let geometry = Geometry {
        width: width as u32,
        height: height as u32,
        screen_width: width as u32,
        screen_height: height as u32,
    };
    if !geometry.agrees_with(area) {
        return Err(FileError::PortalUnavailable);
    }
    Ok((
        geometry,
        Point {
            x: x as u32,
            y: y as u32,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn element_fallback_maps_screen_coordinates_only_inside_the_shared_monitor() {
        let monitor = idle::Monitor {
            position: Some((-1280, 0)),
            size: (1280, 720),
            name: None,
        };
        let area = Area::whole((1280, 720));
        let bounds = tree::Bounds {
            x: -100,
            y: 50,
            width: 20,
            height: 30,
        };
        let (geometry, point) = fallback_point(bounds, &monitor, area).unwrap();
        assert_eq!(geometry.point(point, area), Ok((1190.0, 65.0)));
        assert!(matches!(
            fallback_point(tree::Bounds { x: 0, ..bounds }, &monitor, area),
            Err(FileError::UiActionFailed)
        ));
    }
}
