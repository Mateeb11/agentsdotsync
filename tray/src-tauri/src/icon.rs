//! Tray icon drawn at start (no image files or PNG decoder): a squared dot, a "." with rounded corners, black + alpha,
//! used as a macOS template image so the menu bar tints it for light/dark mode. Same glyph as `scripts/make-icon.py`.

pub const SIZE: u32 = 44; // 22 pt @2x

/// Half the square's side and its corner radius, as fractions of the canvas.
const HALF: f32 = 0.205;
const RADIUS: f32 = 0.09;

/// Coverage (0..1) of the rounded square at pixel centre (x, y), anti-aliased over one pixel.
pub fn coverage(x: f32, y: f32, size: f32) -> f32 {
    let c = (size - 1.0) / 2.0;
    let (h, r) = (size * HALF, size * RADIUS);
    let (qx, qy) = ((x - c).abs() - (h - r), (y - c).abs() - (h - r));
    let outside = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    let d = outside + qx.max(qy).min(0.0) - r; // signed distance to the rounded square
    (0.5 - d).clamp(0.0, 1.0)
}

pub fn rgba() -> Vec<u8> {
    let size = SIZE as f32;
    let mut out = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    for y in 0..SIZE {
        for x in 0..SIZE {
            out.extend_from_slice(&[0, 0, 0, (coverage(x as f32, y as f32, size) * 255.0).round() as u8]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn icon_is_a_centred_squared_dot() {
        let px = super::rgba();
        let n = super::SIZE;
        assert_eq!(px.len(), (n * n * 4) as usize);
        let alpha = |x: u32, y: u32| px[((y * n + x) * 4 + 3) as usize];
        assert_eq!(alpha(0, 0), 0, "canvas corner transparent");
        assert_eq!(alpha(21, 21), 255, "centre solid");
        assert_eq!(alpha(21, 13), 255, "edge midpoint solid (a square, not a circle)");
        assert!(alpha(13, 13) < alpha(21, 13), "corners rounded");
        assert_eq!(alpha(21, 5), 0, "small: well inside the canvas");
        // symmetric
        assert_eq!(alpha(14, 21), alpha(29, 21));
    }
}
