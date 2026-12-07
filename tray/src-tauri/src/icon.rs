//! Tray icon drawn at start (no image files or PNG decoder): a ring with a dot, black + alpha, used as a macOS
//! template image so the menu bar tints it for light/dark mode. Same glyph as `scripts/make-icon.py`.

pub const SIZE: u32 = 44; // 22 pt @2x

pub fn rgba() -> Vec<u8> {
    let size = SIZE as f32;
    let c = (size - 1.0) / 2.0;
    let (ring_r, ring_w, dot_r) = (size * 0.36, size * 0.11, size * 0.14);
    let mut out = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    for y in 0..SIZE {
        for x in 0..SIZE {
            let d = ((x as f32 - c).powi(2) + (y as f32 - c).powi(2)).sqrt();
            let ring = (ring_w / 2.0 + 0.5 - (d - ring_r).abs()).clamp(0.0, 1.0);
            let dot = (dot_r + 0.5 - d).clamp(0.0, 1.0);
            out.extend_from_slice(&[0, 0, 0, (ring.max(dot) * 255.0).round() as u8]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn icon_has_right_size_and_shape() {
        let px = super::rgba();
        assert_eq!(px.len(), (super::SIZE * super::SIZE * 4) as usize);
        let alpha = |x: u32, y: u32| px[((y * super::SIZE + x) * 4 + 3) as usize];
        assert_eq!(alpha(0, 0), 0, "corner transparent");
        assert!(alpha(21, 21) > 200, "center dot opaque");
    }
}
