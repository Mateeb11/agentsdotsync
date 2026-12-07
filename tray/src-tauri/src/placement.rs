//! Where the panel goes relative to the tray icon. Pure math (no Tauri types) so it can be unit tested.
//!
//! Inputs are in one consistent unit (the caller converts the icon rect and the monitor's work area to logical
//! pixels with that monitor's scale factor). The work area excludes the menu bar / taskbar, so the icon lies
//! outside it on the bar's side: that side decides whether the panel opens below (macOS menu bar, Windows taskbar
//! at the top), above (Windows taskbar at the bottom) or beside (vertical taskbar) the icon.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub const fn new(x: f64, y: f64, w: f64, h: f64) -> Self {
        Rect { x, y, w, h }
    }
    fn right(&self) -> f64 {
        self.x + self.w
    }
    fn bottom(&self) -> f64 {
        self.y + self.h
    }
    fn cx(&self) -> f64 {
        self.x + self.w / 2.0
    }
    fn cy(&self) -> f64 {
        self.y + self.h / 2.0
    }
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.right() && y >= self.y && y < self.bottom()
    }
    /// Squared distance from a point to this rect (0 inside).
    fn dist2(&self, x: f64, y: f64) -> f64 {
        let dx = (self.x - x).max(0.0).max(x - self.right());
        let dy = (self.y - y).max(0.0).max(y - self.bottom());
        dx * dx + dy * dy
    }
}

/// Which side of the work area the bar holding the icon is on.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Edge {
    Top,
    Bottom,
    Left,
    Right,
}

/// Gap between icon and panel, and minimum distance from the work area's edges.
pub const GAP: f64 = 6.0;

pub fn edge(icon: Rect, work: Rect) -> Edge {
    let (cx, cy) = (icon.cx(), icon.cy());
    if cy < work.y {
        Edge::Top
    } else if cy >= work.bottom() {
        Edge::Bottom
    } else if cx < work.x {
        Edge::Left
    } else if cx >= work.right() {
        Edge::Right
    } else if cy < work.cy() {
        // Icon inside the work area (auto-hiding menu bar / taskbar, overflow flyout): use the nearer half.
        Edge::Top
    } else {
        Edge::Bottom
    }
}

/// Top-left corner of a `w`×`h` panel for an icon at `icon` on a monitor whose work area is `work`.
pub fn place(icon: Rect, work: Rect, w: f64, h: f64) -> (f64, f64) {
    let (x, y) = match edge(icon, work) {
        Edge::Top => (icon.cx() - w / 2.0, icon.bottom() + GAP),
        Edge::Bottom => (icon.cx() - w / 2.0, icon.y - GAP - h),
        Edge::Left => (icon.right() + GAP, icon.cy() - h / 2.0),
        Edge::Right => (icon.x - GAP - w, icon.cy() - h / 2.0),
    };
    (clamp(x, work.x, work.right(), w), clamp(y, work.y, work.bottom(), h))
}

/// Keeps `[v, v+size]` inside `[lo, hi]` with a GAP margin; if it can't fit, pins it to `lo`.
fn clamp(v: f64, lo: f64, hi: f64, size: f64) -> f64 {
    let min = lo + GAP;
    let max = hi - GAP - size;
    if max < min {
        return v.min(hi - size).max(lo);
    }
    v.clamp(min, max)
}

/// Height limits for the panel (logical px): content height as reported by the panel, within these.
pub const MIN_HEIGHT: f64 = 120.0;
pub const MAX_HEIGHT: f64 = 640.0;

pub fn clamp_height(h: f64) -> f64 {
    if h.is_finite() {
        h.round().clamp(MIN_HEIGHT, MAX_HEIGHT)
    } else {
        MAX_HEIGHT
    }
}

/// New top edge after the panel's height changes from `old_h` to `new_h`: the edge facing the icon stays put
/// (top when the panel hangs below a top bar or beside a side bar, bottom when it sits above a bottom taskbar).
pub fn resized_top(edge: Edge, top: f64, old_h: f64, new_h: f64) -> f64 {
    match edge {
        Edge::Bottom => top + old_h - new_h,
        Edge::Top | Edge::Left | Edge::Right => top,
    }
}

/// Index of the monitor (by full bounds) that holds the point, else the nearest one. None if the list is empty.
/// Each entry is (monitor bounds, the point) in that monitor's logical units: with mixed scale factors the same
/// physical point maps to different logical points per monitor.
pub fn pick_monitor(candidates: &[(Rect, f64, f64)]) -> Option<usize> {
    if let Some(i) = candidates.iter().position(|(b, x, y)| b.contains(*x, *y)) {
        return Some(i);
    }
    let d = |i: usize| candidates[i].0.dist2(candidates[i].1, candidates[i].2);
    (0..candidates.len()).min_by(|&a, &b| d(a).total_cmp(&d(b)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(bounds: &[Rect], x: f64, y: f64) -> Vec<(Rect, f64, f64)> {
        bounds.iter().map(|b| (*b, x, y)).collect()
    }

    const W: f64 = 360.0;
    const H: f64 = 560.0;

    // macOS: 1512×982 display, 24 px menu bar on top; Dock at the bottom takes 70 px.
    const MAC_WORK: Rect = Rect::new(0.0, 24.0, 1512.0, 888.0);

    #[test]
    fn macos_menu_bar_opens_below_centered() {
        let icon = Rect::new(1100.0, 0.0, 30.0, 24.0);
        assert_eq!(edge(icon, MAC_WORK), Edge::Top);
        assert_eq!(place(icon, MAC_WORK, W, H), (1115.0 - 180.0, 24.0 + GAP));
    }

    #[test]
    fn clamps_at_the_right_screen_edge() {
        let icon = Rect::new(1490.0, 0.0, 22.0, 24.0);
        let (x, y) = place(icon, MAC_WORK, W, H);
        assert_eq!(x, 1512.0 - GAP - W);
        assert_eq!(y, 30.0);
    }

    #[test]
    fn clamps_at_the_left_screen_edge() {
        let icon = Rect::new(4.0, 0.0, 22.0, 24.0);
        assert_eq!(place(icon, MAC_WORK, W, H).0, GAP);
    }

    #[test]
    fn windows_bottom_taskbar_opens_above() {
        // 1920×1080, 48 px taskbar at the bottom.
        let work = Rect::new(0.0, 0.0, 1920.0, 1032.0);
        let icon = Rect::new(1700.0, 1040.0, 24.0, 32.0);
        assert_eq!(edge(icon, work), Edge::Bottom);
        let (x, y) = place(icon, work, W, H);
        assert_eq!(x, 1712.0 - 180.0);
        // Above the icon and clear of the taskbar (the work area ends where the taskbar starts).
        assert_eq!(y, 1032.0 - GAP - H);
        // Icon near the right corner: clamped inside the work area.
        let (x, _) = place(Rect::new(1890.0, 1040.0, 24.0, 32.0), work, W, H);
        assert_eq!(x, 1920.0 - GAP - W);
    }

    #[test]
    fn windows_top_and_side_taskbars() {
        let top = Rect::new(0.0, 48.0, 1920.0, 1032.0);
        assert_eq!(place(Rect::new(1700.0, 8.0, 24.0, 32.0), top, W, H), (1532.0, 48.0 + GAP));
        let left = Rect::new(60.0, 0.0, 1860.0, 1080.0);
        let (x, y) = place(Rect::new(18.0, 900.0, 24.0, 24.0), left, W, H);
        assert_eq!(x, 60.0 + GAP); // right of the taskbar, not over it
        assert_eq!(y, 1080.0 - GAP - H); // centered would overflow the bottom: clamped
        let right = Rect::new(0.0, 0.0, 1860.0, 1080.0);
        let (x, y) = place(Rect::new(1878.0, 300.0, 24.0, 24.0), right, W, H);
        assert_eq!(x, 1860.0 - GAP - W); // left of the taskbar
        assert_eq!(y, 312.0 - H / 2.0);
    }

    #[test]
    fn panel_taller_than_the_screen_pins_to_the_top() {
        let small = Rect::new(0.0, 24.0, 800.0, 400.0);
        let (_, y) = place(Rect::new(400.0, 0.0, 24.0, 24.0), small, W, H);
        assert_eq!(y, 24.0);
    }

    #[test]
    fn icon_inside_work_area_uses_nearest_half() {
        // macOS with an auto-hiding menu bar: work area is the whole screen.
        let work = Rect::new(0.0, 0.0, 1512.0, 982.0);
        let icon = Rect::new(1100.0, 0.0, 30.0, 24.0);
        assert_eq!(edge(icon, work), Edge::Top);
        assert_eq!(place(icon, work, W, H).1, 24.0 + GAP);
        assert_eq!(edge(Rect::new(1100.0, 960.0, 30.0, 22.0), work), Edge::Bottom);
    }

    #[test]
    fn second_monitor_with_negative_origin() {
        // Main display at 0,0; a second one to the left and above (negative coordinates).
        let monitors = [Rect::new(0.0, 0.0, 1512.0, 982.0), Rect::new(-1920.0, -200.0, 1920.0, 1080.0)];
        let icon = Rect::new(-300.0, -200.0, 30.0, 24.0);
        let i = pick_monitor(&at(&monitors, icon.cx(), icon.cy())).unwrap();
        assert_eq!(i, 1);
        let work = Rect::new(-1920.0, -176.0, 1920.0, 1056.0);
        let (x, y) = place(icon, work, W, H);
        assert_eq!((x, y), (-285.0 - 180.0, -176.0 + GAP));
        // Near that monitor's left edge: clamped to it, not to the main display.
        let (x, _) = place(Rect::new(-1915.0, -200.0, 30.0, 24.0), work, W, H);
        assert_eq!(x, -1920.0 + GAP);
    }

    #[test]
    fn resize_keeps_the_edge_facing_the_icon() {
        assert_eq!(clamp_height(50.0), MIN_HEIGHT);
        assert_eq!(clamp_height(2000.0), MAX_HEIGHT);
        assert_eq!(clamp_height(431.6), 432.0);
        assert_eq!(clamp_height(f64::NAN), MAX_HEIGHT);
        assert_eq!(resized_top(Edge::Top, 30.0, 560.0, 400.0), 30.0);
        assert_eq!(resized_top(Edge::Right, 100.0, 560.0, 400.0), 100.0);
        // Above a bottom taskbar: the bottom edge (top + h) stays at 1026.
        assert_eq!(resized_top(Edge::Bottom, 466.0, 560.0, 400.0), 626.0);
        assert_eq!(resized_top(Edge::Bottom, 466.0, 560.0, 640.0) + 640.0, 1026.0);
    }

    #[test]
    fn pick_monitor_falls_back_to_nearest() {
        let monitors = [Rect::new(0.0, 0.0, 100.0, 100.0), Rect::new(200.0, 0.0, 100.0, 100.0)];
        assert_eq!(pick_monitor(&at(&monitors, 50.0, 50.0)), Some(0));
        assert_eq!(pick_monitor(&at(&monitors, 250.0, 50.0)), Some(1));
        assert_eq!(pick_monitor(&at(&monitors, 190.0, -5.0)), Some(1));
        assert_eq!(pick_monitor(&[]), None);
        // Mixed scale factors: the point is given per monitor.
        let mixed = [(Rect::new(0.0, 0.0, 1512.0, 982.0), 4200.0, 20.0), (Rect::new(1512.0, 0.0, 1920.0, 1080.0), 2100.0, 10.0)];
        assert_eq!(pick_monitor(&mixed), Some(1));
    }
}
