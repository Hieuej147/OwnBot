use std::time::Duration;

use tokio::time::Instant;

use super::{Action, Area, Button, Event, Geometry, Held, Point};
use crate::files::FileError;

pub(super) fn keysym(c: char) -> i32 {
    match c {
        '\n' | '\r' => 0xff0d,
        '\t' => 0xff09,
        ' '..='~' | '\u{a0}'..='\u{ff}' => c as i32,
        _ => 0x0100_0000 | c as i32,
    }
}

fn named_key(key: &str) -> Option<(i32, bool)> {
    Some(match key {
        "ctrl" => (0xffe3, true),
        "shift" => (0xffe1, true),
        "alt" => (0xffe9, true),
        "super" => (0xffeb, true),
        "enter" => (0xff0d, false),
        "tab" => (0xff09, false),
        "escape" => (0xff1b, false),
        "left" => (0xff51, false),
        "up" => (0xff52, false),
        "right" => (0xff53, false),
        "down" => (0xff54, false),
        "space" => (0x20, false),
        "backspace" => (0xff08, false),
        "delete" => (0xffff, false),
        "home" => (0xff50, false),
        "end" => (0xff57, false),
        "pageup" => (0xff55, false),
        "pagedown" => (0xff56, false),
        "f1" | "f2" | "f3" | "f4" | "f5" | "f6" | "f7" | "f8" | "f9" | "f10" | "f11" | "f12" => {
            (0xffbd + key[1..].parse::<i32>().ok()?, false)
        }
        _ if key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() => {
            (i32::from(key.as_bytes()[0]), false)
        }
        _ => return None,
    })
}

fn combo(keys: &str) -> Result<Vec<Held>, FileError> {
    if keys.len() > 40 {
        return Err(FileError::InvalidData);
    }
    let lower = keys.to_ascii_lowercase();
    let mut parts = lower.split('+').peekable();
    let mut held = Vec::new();
    while let Some(part) = parts.next() {
        let (key, modifier) = named_key(part).ok_or(FileError::InvalidData)?;
        let key = Held::Key(key);
        if held.len() == 5 || held.contains(&key) || (parts.peek().is_some() && !modifier) {
            return Err(FileError::InvalidData);
        }
        held.push(key);
    }
    Ok(held)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Step {
    Move(Point),
    Emit(Event),
    Pause(u64, u64),
}

pub(super) fn valid_text(text: &str) -> bool {
    text.encode_utf16().count() <= 4096
        && !text
            .chars()
            .any(|c| c.is_ascii_control() && !matches!(c, '\n' | '\r' | '\t'))
}

impl Action {
    pub(super) fn steps(self, geometry: Geometry) -> Result<Vec<Step>, FileError> {
        use Step::{Emit, Move, Pause};

        let point = |point| {
            if geometry.contains(point) {
                Ok(Move(point))
            } else {
                Err(FileError::InvalidData)
            }
        };
        let set = |held, pressed| Emit(Event::Set(held, pressed));
        let mut steps = Vec::new();
        match self {
            Self::ClickElement { .. } | Self::SetValue { .. } => {
                return Err(FileError::InvalidData)
            }
            Self::Click {
                x,
                y,
                button,
                double,
            } => {
                steps.extend([point(Point { x, y })?, Pause(80, 150)]);
                let held = Held::Button(button.unwrap_or(Button::Left).code());
                steps.extend([set(held, true), Pause(40, 90), set(held, false)]);
                if double.unwrap_or(false) {
                    steps.extend([
                        Pause(80, 120),
                        set(held, true),
                        Pause(40, 90),
                        set(held, false),
                    ]);
                }
            }
            Self::MovePointer { x, y } => steps.push(point(Point { x, y })?),
            Self::Scroll { x, y, dx, dy } => {
                if !(-2000..=2000).contains(&dx) || !(-2000..=2000).contains(&dy) {
                    return Err(FileError::InvalidData);
                }
                steps.push(point(Point { x, y })?);
                // Keep the requested deltas and diagonal direction while sending
                // notch-sized pulses with a final partial pulse when necessary.
                let notches = dx.unsigned_abs().max(dy.unsigned_abs()).div_ceil(120) as i32;
                let (mut sent_x, mut sent_y) = (0, 0);
                for n in 1..=notches {
                    let (x, y) = (dx * n / notches, dy * n / notches);
                    steps.push(Emit(Event::Scroll(x - sent_x, y - sent_y)));
                    (sent_x, sent_y) = (x, y);
                    if n < notches {
                        steps.push(Pause(30, 55));
                    }
                }
                if notches > 0 {
                    steps.push(Emit(Event::FinishScroll));
                }
            }
            Self::Drag { from, to } => {
                let left = Held::Button(Button::Left.code());
                steps.extend([
                    point(from)?,
                    set(left, true),
                    point(to)?,
                    Pause(50, 90),
                    set(left, false),
                ]);
            }
            Self::Type { text } => {
                if text.is_empty() || !valid_text(&text) {
                    return Err(FileError::InvalidData);
                }
                for (index, c) in text.chars().enumerate() {
                    if index > 0 {
                        steps.push(Pause(20, 50));
                    }
                    let key = Held::Key(keysym(c));
                    steps.extend([set(key, true), Pause(10, 10), set(key, false)]);
                }
            }
            Self::Key { keys } => {
                if keys.is_empty() || keys.len() > 16 {
                    return Err(FileError::InvalidData);
                }
                for keys in keys {
                    let held = combo(&keys)?;
                    let events = held
                        .iter()
                        .map(|key| set(*key, true))
                        .chain(held.iter().rev().map(|key| set(*key, false)));
                    for event in events {
                        if !steps.is_empty() {
                            steps.push(Pause(10, 20));
                        }
                        steps.push(event);
                    }
                }
            }
        }
        Ok(steps)
    }
}

#[derive(Clone, Copy)]
struct Motion {
    from: (f64, f64),
    to: (f64, f64),
    control: (f64, f64),
    duration: Duration,
    frames: u32,
}

impl Motion {
    fn new(from: (f64, f64), to: (f64, f64), area: Area, bend: f64) -> Self {
        let (dx, dy) = (to.0 - from.0, to.1 - from.1);
        let distance = dx.hypot(dy);
        let offset = if distance > 0.0 {
            (distance * 0.12).min(48.0) * bend / distance
        } else {
            0.0
        };
        // Both ends lie on the selected monitor, so a curve kept inside it never visits another one.
        let control = area.clamp((
            (from.0 + to.0) / 2.0 - dy * offset,
            (from.1 + to.1) / 2.0 + dx * offset,
        ));
        let millis = 200 + (distance * 0.4).round().min(400.0) as u64;
        Self {
            from,
            to,
            control,
            duration: Duration::from_millis(millis),
            frames: (millis * 60).div_ceil(1000) as u32,
        }
    }

    fn sample(self, frame: u32) -> (Duration, (f64, f64)) {
        if frame == 0 {
            return (Duration::ZERO, self.from);
        }
        if frame == self.frames {
            return (self.duration, self.to);
        }
        let t = f64::from(frame) / f64::from(self.frames);
        let eased = t * t * (3.0 - 2.0 * t);
        let inverse = 1.0 - eased;
        let coordinate = |from, control, to| {
            inverse * inverse * from + 2.0 * inverse * eased * control + eased * eased * to
        };
        (
            self.duration * frame / self.frames,
            (
                coordinate(self.from.0, self.control.0, self.to.0),
                coordinate(self.from.1, self.control.1, self.to.1),
            ),
        )
    }
}

pub(super) trait Timing {
    fn now(&self) -> Instant;
    async fn sleep(&mut self, duration: Duration);
    fn millis(&mut self, min: u64, max: u64) -> u64;
    fn bend(&mut self) -> f64;
}

pub(super) struct RealTime;

impl Timing for RealTime {
    fn now(&self) -> Instant {
        Instant::now()
    }

    async fn sleep(&mut self, duration: Duration) {
        tokio::time::sleep(duration).await;
    }

    fn millis(&mut self, min: u64, max: u64) -> u64 {
        rand::random_range(min..=max)
    }

    fn bend(&mut self) -> f64 {
        rand::random_range(-1.0..1.0)
    }
}

pub(super) trait InputPortal {
    async fn inject(&mut self, event: Event) -> Result<(), FileError>;
    async fn close(&mut self);
}

pub(super) trait IdleSource {
    type Animation: Send;
    fn animation(&self) -> Self::Animation;
    fn injected(&self);
}

pub(super) struct Control<P, I> {
    pub(super) portal: P,
    pub(super) idle: Option<I>,
    held: Vec<Held>,
    scrolling: bool,
    pointer: Option<(f64, f64)>,
}

impl<P: InputPortal, I: IdleSource> Control<P, I> {
    pub(super) fn new(portal: P, idle: Option<I>) -> Self {
        Self {
            portal,
            idle,
            held: Vec::new(),
            scrolling: false,
            pointer: None,
        }
    }

    async fn inject(&mut self, event: Event) -> Result<(), FileError> {
        // A cancelled reply can still have taken effect.
        if let Event::Set(held, true) = event {
            self.held.push(held);
        }
        if matches!(event, Event::Scroll(..)) {
            self.scrolling = true;
        }
        if let Some(idle) = &self.idle {
            idle.injected();
        }
        self.portal.inject(event).await?;
        if let Event::Set(held, false) = event {
            self.held.retain(|key| *key != held);
        }
        if matches!(event, Event::FinishScroll) {
            self.scrolling = false;
        }
        Ok(())
    }

    async fn move_pointer(
        &mut self,
        target: (f64, f64),
        area: Area,
        clock: &mut impl Timing,
    ) -> Result<(), FileError> {
        // RemoteDesktop does not report the position before our first absolute move.
        if let Some(from) = self.pointer.filter(|from| *from != target) {
            let motion = Motion::new(from, target, area, clock.bend());
            let _animation = self.idle.as_ref().map(IdleSource::animation);
            let start = clock.now();
            for frame in 1..=motion.frames {
                let (when, (x, y)) = motion.sample(frame);
                clock
                    .sleep((start + when).saturating_duration_since(clock.now()))
                    .await;
                self.inject(Event::Move(x, y)).await?;
            }
        } else {
            // Reassert the target even if it matches our last position because
            // physical input may have moved the pointer between actions.
            self.inject(Event::Move(target.0, target.1)).await?;
        }
        self.pointer = Some(target);
        Ok(())
    }

    pub(super) async fn perform(
        &mut self,
        steps: Vec<Step>,
        geometry: Geometry,
        area: Area,
        clock: &mut impl Timing,
    ) -> Result<(), FileError> {
        for step in steps {
            match step {
                Step::Move(point) => {
                    self.move_pointer(geometry.point(point, area)?, area, clock)
                        .await?
                }
                Step::Emit(event) => self.inject(event).await?,
                Step::Pause(min, max) => {
                    let millis = clock.millis(min, max);
                    clock.sleep(Duration::from_millis(millis)).await;
                }
            }
        }
        Ok(())
    }

    pub(super) async fn close(mut self) {
        self.idle.take();
        let release = async {
            while let Some(held) = self.held.pop() {
                let _ = self.portal.inject(Event::Set(held, false)).await;
            }
            if self.scrolling {
                let _ = self.portal.inject(Event::FinishScroll).await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(2), release).await;
        self.portal.close().await;
    }
}

#[cfg(test)]
mod tests {
    use std::{cell::Cell, rc::Rc, sync::Arc};

    use super::*;
    use crate::screen::{wait_for_stop, Reason, Run};

    const STREAM: Area = Area {
        x: 0.0,
        y: 0.0,
        width: 1280.0,
        height: 720.0,
    };
    const GEOMETRY: Geometry = Geometry {
        width: 1280,
        height: 720,
        screen_width: 1280,
        screen_height: 720,
    };

    struct Clock {
        start: Instant,
        elapsed: Rc<Cell<Duration>>,
        high: bool,
    }

    impl Timing for Clock {
        fn now(&self) -> Instant {
            self.start + self.elapsed.get()
        }

        async fn sleep(&mut self, duration: Duration) {
            self.elapsed.set(self.elapsed.get() + duration);
        }

        fn millis(&mut self, min: u64, max: u64) -> u64 {
            let millis = if self.high { max } else { min };
            if min != max {
                self.high = !self.high;
            }
            millis
        }

        fn bend(&mut self) -> f64 {
            0.8
        }
    }

    #[derive(Default)]
    struct RecordingPortal {
        elapsed: Rc<Cell<Duration>>,
        events: Vec<(u128, Event)>,
        cancel_on_third_move: Option<(Arc<Run>, Reason)>,
        moves: usize,
    }

    impl InputPortal for &mut RecordingPortal {
        async fn inject(&mut self, event: Event) -> Result<(), FileError> {
            self.events.push((self.elapsed.get().as_millis(), event));
            if matches!(event, Event::Move(..)) {
                self.moves += 1;
                if self.moves == 3 {
                    if let Some((run, reason)) = &self.cancel_on_third_move {
                        run.stop(*reason);
                        std::future::pending::<()>().await;
                    }
                }
            }
            Ok(())
        }

        async fn close(&mut self) {}
    }

    struct NoIdle;

    impl IdleSource for NoIdle {
        type Animation = ();

        fn animation(&self) {}
        fn injected(&self) {}
    }

    fn clock(portal: &RecordingPortal) -> Clock {
        Clock {
            start: Instant::now(),
            elapsed: portal.elapsed.clone(),
            high: false,
        }
    }

    #[test]
    fn path_has_exact_endpoints_and_eases_at_sixty_frames_per_second() {
        let start = (10.0, 30.0);
        let short = Motion::new(start, (11.0, 30.0), STREAM, 0.8);
        let medium = Motion::new(start, (510.0, 30.0), STREAM, 0.8);
        let long = Motion::new(start, (1210.0, 30.0), STREAM, 0.8);
        assert_eq!(short.duration, Duration::from_millis(200));
        assert_eq!(medium.duration, Duration::from_millis(400));
        assert_eq!(long.duration, Duration::from_millis(600));
        assert_eq!(medium.frames, 24);
        assert_eq!(medium.sample(0), (Duration::ZERO, start));
        assert_eq!(medium.sample(medium.frames), (medium.duration, medium.to));
        let mut previous = medium.sample(0);
        for frame in 1..=medium.frames {
            let next = medium.sample(frame);
            assert!(next.0 > previous.0);
            assert!(next.1 .0 > previous.1 .0);
            previous = next;
        }
        assert!(medium.sample(1).1 .0 - start.0 < medium.sample(12).1 .0 - medium.sample(11).1 .0);
        assert!(
            medium.to.0 - medium.sample(23).1 .0 < medium.sample(12).1 .0 - medium.sample(11).1 .0
        );
        assert!(medium.sample(12).1 .1 > start.1);
    }

    #[tokio::test]
    async fn double_click_hovers_holds_and_pauses_between_clicks() {
        let mut portal = RecordingPortal::default();
        let mut clock = clock(&portal);
        let mut control = Control::<_, NoIdle>::new(&mut portal, None);
        let click = Action::Click {
            x: 10,
            y: 20,
            button: None,
            double: Some(true),
        };
        control
            .perform(click.steps(GEOMETRY).unwrap(), GEOMETRY, STREAM, &mut clock)
            .await
            .unwrap();
        let button = Held::Button(Button::Left.code());
        assert_eq!(
            portal.events,
            [
                (0, Event::Move(10.0, 20.0)),
                (80, Event::Set(button, true)),
                (170, Event::Set(button, false)),
                (250, Event::Set(button, true)),
                (340, Event::Set(button, false)),
            ]
        );
    }

    #[tokio::test]
    async fn typing_sends_each_character_with_jitter() {
        let mut portal = RecordingPortal::default();
        let mut clock = clock(&portal);
        let mut control = Control::<_, NoIdle>::new(&mut portal, None);
        let typing = Action::Type {
            text: "aé米".into(),
        };
        control
            .perform(
                typing.steps(GEOMETRY).unwrap(),
                GEOMETRY,
                STREAM,
                &mut clock,
            )
            .await
            .unwrap();
        assert_eq!(
            portal.events,
            [
                (0, Event::Set(Held::Key(keysym('a')), true)),
                (10, Event::Set(Held::Key(keysym('a')), false)),
                (30, Event::Set(Held::Key(keysym('é')), true)),
                (40, Event::Set(Held::Key(keysym('é')), false)),
                (90, Event::Set(Held::Key(keysym('米')), true)),
                (100, Event::Set(Held::Key(keysym('米')), false)),
            ]
        );
    }

    #[tokio::test]
    async fn scrolling_splits_both_axes_and_preserves_the_requested_distance() {
        let mut portal = RecordingPortal::default();
        let mut clock = clock(&portal);
        let mut control = Control::<_, NoIdle>::new(&mut portal, None);
        let scroll = Action::Scroll {
            x: 10,
            y: 20,
            dx: -230,
            dy: 95,
        };
        control
            .perform(
                scroll.steps(GEOMETRY).unwrap(),
                GEOMETRY,
                STREAM,
                &mut clock,
            )
            .await
            .unwrap();
        assert_eq!(
            portal.events,
            [
                (0, Event::Move(10.0, 20.0)),
                (0, Event::Scroll(-115, 47)),
                (30, Event::Scroll(-115, 48)),
                (30, Event::FinishScroll),
            ]
        );
    }

    #[tokio::test]
    async fn cancellation_mid_drag_releases_the_button_without_reaching_the_target() {
        for reason in [Reason::Stopped, Reason::UserTookOver, Reason::RunEnded] {
            let run = Arc::new(Run::default());
            let mut stopped = run.stopped.subscribe();
            let mut portal = RecordingPortal {
                cancel_on_third_move: Some((run, reason)),
                ..Default::default()
            };
            let mut clock = clock(&portal);
            let mut control = Control::<_, NoIdle>::new(&mut portal, None);
            let drag = Action::Drag {
                from: Point { x: 10, y: 20 },
                to: Point { x: 510, y: 20 },
            };
            let steps = drag.steps(GEOMETRY).unwrap();
            tokio::select! {
                biased;
                observed = wait_for_stop(&mut stopped) => assert_eq!(observed, reason),
                result = control.perform(steps, GEOMETRY, STREAM, &mut clock) => panic!("unexpected action result {result:?}"),
            }
            control.close().await;
            assert_eq!(portal.moves, 3);
            assert!(portal
                .events
                .iter()
                .all(|(_, event)| *event != Event::Move(510.0, 20.0)));
            let left = Held::Button(Button::Left.code());
            assert_eq!(portal.events[1].1, Event::Set(left, true));
            assert_eq!(portal.events.last().unwrap().1, Event::Set(left, false));
        }
    }
}
