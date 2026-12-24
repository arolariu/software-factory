//! Pictures that say something waits: the badge on the taskbar button on Windows, and the dot on the
//! tray icon. Amber stands for a decision, as in the portal.

type Rgb = [u8; 3];

const WHITE: Rgb = [0xff; 3];

fn fill(decision: bool) -> Rgb {
    if decision {
        [0xff, 0xc0, 0x61]
    } else {
        [0x53, 0x5b, 0x76]
    }
}

/// Puts a dot into the lower right corner of a square icon.
#[cfg(any(not(target_os = "macos"), test))]
pub fn with_dot(icon: &[u8], side: u32, decision: bool) -> Vec<u8> {
    let mut rgba = icon.to_vec();
    let radius = side as f32 * 0.26;
    let center = side as f32 - radius;
    // The ring sets it apart from the icon, and from a taskbar of its own color.
    disc(&mut rgba, side, center, radius, WHITE);
    disc(&mut rgba, side, center, radius * 0.75, fill(decision));
    rgba
}

/// Draws a disc over the picture, with smooth edges.
fn disc(rgba: &mut [u8], side: u32, center: f32, radius: f32, color: Rgb) {
    for (index, pixel) in rgba.chunks_exact_mut(4).enumerate() {
        let (x, y) = (index as u32 % side, index as u32 / side);
        let distance = (x as f32 + 0.5 - center).hypot(y as f32 + 0.5 - center);
        let cover = (radius - distance + 0.5).clamp(0.0, 1.0);
        let below = f32::from(pixel[3]) / 255.0 * (1.0 - cover);
        let opacity = cover + below;
        if opacity > 0.0 {
            for (channel, color) in pixel.iter_mut().zip(color) {
                let mixed = (f32::from(color) * cover + f32::from(*channel) * below) / opacity;
                *channel = mixed.round() as u8;
            }
        }
        pixel[3] = (opacity * 255.0).round() as u8;
    }
}

#[cfg(any(windows, test))]
pub use count::badge_rgba;

/// The badge with a number. Only Windows leaves drawing it to the app.
#[cfg(any(windows, test))]
mod count {
    use super::{Rgb, WHITE, disc, fill};

    const SIDE: u32 = 32;
    const WIDTH: usize = 5;
    const HEIGHT: usize = 7;

    /// Each digit, from 0 to 9, and a plus. Every number is a row, and its bits are pixels.
    const GLYPHS: [[u8; HEIGHT]; 11] = [
        [
            0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110,
        ],
        [
            0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110,
        ],
        [
            0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111,
        ],
        [
            0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110,
        ],
        [
            0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010,
        ],
        [
            0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110,
        ],
        [
            0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110,
        ],
        [
            0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000,
        ],
        [
            0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110,
        ],
        [
            0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100,
        ],
        [
            0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000,
        ],
    ];

    pub(super) fn digits(decision: bool) -> Rgb {
        if decision { [0x24, 0x29, 0x49] } else { WHITE }
    }

    pub(super) fn badge_label(count: u32) -> String {
        if count > 9 {
            "9+".into()
        } else {
            count.to_string()
        }
    }

    /// The picture's pixels, width and height.
    pub fn badge_rgba(count: u32, decision: bool) -> (Vec<u8>, u32, u32) {
        let mut rgba = vec![0; (SIDE * SIDE * 4) as usize];
        let middle = SIDE as f32 / 2.0;
        disc(&mut rgba, SIDE, middle, middle, fill(decision));
        let label = badge_label(count);
        // Windows shows it half as large on most screens, so a digit gets all the room there is.
        let scale = if label.len() == 1 { 3 } else { 2 };
        let side = SIDE as usize;
        let width = (label.len() * (WIDTH + 1) - 1) * scale;
        let (left, top) = ((side - width) / 2, (side - HEIGHT * scale) / 2);
        for (place, character) in label.chars().enumerate() {
            let glyph = GLYPHS[character.to_digit(10).unwrap_or(10) as usize];
            for y in 0..HEIGHT * scale {
                for x in 0..WIDTH * scale {
                    if glyph[y / scale] >> (WIDTH - 1 - x / scale) & 1 == 1 {
                        let column = left + place * (WIDTH + 1) * scale + x;
                        let pixel = ((top + y) * side + column) * 4;
                        rgba[pixel..pixel + 3].copy_from_slice(&digits(decision));
                    }
                }
            }
        }
        (rgba, SIDE, SIDE)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        count::{badge_label, digits},
        *,
    };

    /// How well two colors can be told apart, from 1 to 21 (WCAG 2.2).
    fn contrast(one: Rgb, other: Rgb) -> f32 {
        let luminance = |color: Rgb| {
            let [red, green, blue] = color.map(|channel| {
                let channel = f32::from(channel) / 255.0;
                if channel <= 0.04045 {
                    channel / 12.92
                } else {
                    ((channel + 0.055) / 1.055).powf(2.4)
                }
            });
            0.2126 * red + 0.7152 * green + 0.0722 * blue + 0.05
        };
        let (one, other) = (luminance(one), luminance(other));
        one.max(other) / one.min(other)
    }

    fn pixel(rgba: &[u8], side: u32, x: u32, y: u32) -> [u8; 4] {
        let start = ((y * side + x) * 4) as usize;
        rgba[start..start + 4].try_into().unwrap()
    }

    #[test]
    fn badge_digits_are_readable() {
        for decision in [true, false] {
            assert!(contrast(fill(decision), digits(decision)) >= 4.5);
        }
        assert_eq!(badge_label(1), "1");
        assert_eq!(badge_label(9), "9");
        assert_eq!(badge_label(12), "9+");
    }

    #[test]
    fn each_count_has_its_own_badge() {
        let badges: Vec<_> = (1..=10).map(|count| badge_rgba(count, true).0).collect();
        for (index, badge) in badges.iter().enumerate() {
            assert!(!badges[..index].contains(badge), "{}", index + 1);
            assert_eq!(badge.len(), 32 * 32 * 4);
            assert_eq!(pixel(badge, 32, 0, 0)[3], 0, "the corners are empty");
            let [red, green, blue] = fill(true);
            assert_eq!(pixel(badge, 32, 16, 1), [red, green, blue, 255]);
        }
        assert_eq!(badges[9], badge_rgba(400, true).0);
    }

    #[test]
    fn the_dot_has_a_ring_and_leaves_the_rest_of_the_icon() {
        let icon = [[1, 2, 3, 255]; 32 * 32].concat();
        let dotted = with_dot(&icon, 32, false);
        let [red, green, blue] = fill(false);
        assert_eq!(pixel(&dotted, 32, 23, 23), [red, green, blue, 255]);
        assert_eq!(pixel(&dotted, 32, 23, 16), [255; 4]);
        assert_eq!(pixel(&dotted, 32, 4, 4), [1, 2, 3, 255]);
        // On an icon with nothing there, the dot still has all of its color.
        let dotted = with_dot(&[0; 32 * 32 * 4], 32, false);
        assert_eq!(pixel(&dotted, 32, 23, 23), [red, green, blue, 255]);
    }
}
