//! The app icons made on this Mac (#8158, ADR-0240 D5): a picture an agent drew, cut to a Mac icon's shape.
//!
//! The page hands over a PNG it had from the server, and that picture's id. Neither is trusted: the size is judged before
//! anything is given room for it, the picture must decode to its end, and what is kept is drawn anew from its pixels. A
//! file is named by the id alone, so no name can point outside the folder.
//!
//! The folder is the list. A file cut off by a crash does not decode, so it is not shown, and it goes in its turn.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use std::io::Read;
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};
use uuid::Uuid;

const FOLDER: &str = "app-icons";
/// How many are kept.
const KEPT: usize = 6;

/// The largest picture taken from the page. The server's are at most 1.25 MiB and 252 to 512 a side.
const PICTURE_MAX_BYTES: usize = 2 * 1024 * 1024;
const PICTURE_SIDES: RangeInclusive<u32> = 128..=1024;
/// More than 1024 x 1024 of four bytes takes as a PNG, whatever is in it.
const ICON_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// A Mac icon: a tile of 824 in the middle of 1024, its corners 22.5% (`scripts/desktop/render_app_icons.sh`).
const CANVAS: usize = 1024;
const TILE: usize = 824;
const MARGIN: usize = (CANVAS - TILE) / 2;
const CORNER: f32 = 0.225;
/// The page draws the tile alone, at 128 points at most (the make window): two pixels each, like the carried icons'.
const SMALL: usize = 256;

/// An icon made here, for the page.
#[derive(Debug, Serialize)]
pub struct MadeIcon {
    id: Uuid,
    /// A small PNG as a `data:` address: the page may draw no other kind that is not its own.
    picture: String,
}

/// A color with its alpha already in it, so a see-through pixel adds nothing of its color to its neighbours.
type Pixel = [f32; 4];

// PNG in and out. The `png` crate is a dependency on macOS alone, and so is making an icon: the other desktops compile
// this file and take no picture.

#[cfg(not(target_os = "macos"))]
pub fn pixels(_bytes: &[u8], _sides: RangeInclusive<u32>) -> Option<(usize, Vec<u8>)> {
    None
}

#[cfg(not(target_os = "macos"))]
fn encode(_side: usize, _pixels: impl Iterator<Item = Pixel>) -> Option<Vec<u8>> {
    None
}

/// The side of a square PNG and its RGBA bytes. `None`: another shape or size, moving, or any part does not decode.
#[cfg(target_os = "macos")]
pub fn pixels(bytes: &[u8], sides: RangeInclusive<u32>) -> Option<(usize, Vec<u8>)> {
    use png::Transformations as To;
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(To::EXPAND | To::STRIP_16 | To::ALPHA);
    let mut reader = decoder.read_info().ok()?;
    let (width, height) = reader.info().size();
    // Not one with a palette: the crate panics on a palette that is not whole colors, and a panic closes the app.
    let plain = !reader.info().is_animated()
        && reader.info().color_type != png::ColorType::Indexed
        && reader.output_color_type() == (png::ColorType::Rgba, png::BitDepth::Eight);
    if width != height || !sides.contains(&width) || !plain {
        return None;
    }
    let mut pixels = vec![0; reader.output_buffer_size()?];
    reader.next_frame(&mut pixels).ok()?;
    Some((width as usize, pixels))
}

#[cfg(target_os = "macos")]
fn encode(side: usize, pixels: impl Iterator<Item = Pixel>) -> Option<Vec<u8>> {
    let bytes: Vec<u8> = pixels
        .flat_map(|[red, green, blue, alpha]| {
            let whole = if alpha > 0.0 { 255.0 / alpha } else { 0.0 };
            [red * whole, green * whole, blue * whole, alpha * 255.0].map(|part| part.round() as u8)
        })
        .collect();
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, side as u32, side as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_source_srgb(png::SrgbRenderingIntent::Perceptual);
    let mut writer = encoder.write_header().ok()?;
    writer.write_image_data(&bytes).ok()?;
    writer.finish().ok()?;
    Some(out)
}

fn pixel(bytes: &[u8]) -> Pixel {
    let part = |at: usize| f32::from(bytes.get(at).copied().unwrap_or(0)) / 255.0;
    let alpha = part(3);
    [part(0) * alpha, part(1) * alpha, part(2) * alpha, alpha]
}

/// `source`, `from` a side, as `to` a side: across, then down, each new pixel the mean of the old ones around its middle.
fn resized(source: &[Pixel], from: usize, to: usize) -> Vec<Pixel> {
    let scale = from as f32 / to as f32;
    let reach = scale.max(1.0);
    let shares: Vec<Vec<(usize, f32)>> = (0..to)
        .map(|at| {
            let middle = (at as f32 + 0.5) * scale - 0.5;
            let first = (middle - reach).ceil().max(0.0) as usize;
            let last = ((middle + reach).floor() as usize).min(from - 1);
            let near = |old: usize| 1.0 - (old as f32 - middle).abs() / reach;
            let sum: f32 = (first..=last).map(near).sum();
            (first..=last).map(|old| (old, near(old) / sum)).collect()
        })
        .collect();
    let mean = |old: &dyn Fn(usize) -> Pixel, shares: &[(usize, f32)]| {
        shares.iter().fold([0.0; 4], |sum: Pixel, (at, share)| {
            let old = old(*at);
            std::array::from_fn(|part| sum[part] + old[part] * share)
        })
    };
    let across: Vec<Pixel> = source
        .chunks_exact(from)
        .flat_map(|row| shares.iter().map(|shares| mean(&|x| row[x], shares)))
        .collect();
    shares
        .iter()
        .flat_map(|shares| (0..to).map(|x| mean(&|y| across[y * to + x], shares)))
        .collect()
}

/// How much of this pixel of the tile its rounded corners leave, 0 to 1.
fn inside(x: usize, y: usize) -> f32 {
    let (side, radius) = (TILE as f32, TILE as f32 * CORNER);
    let past = |at: usize| {
        let at = at as f32 + 0.5;
        (radius - at).max(at - (side - radius)).max(0.0)
    };
    (radius + 0.5 - past(x).hypot(past(y))).clamp(0.0, 1.0)
}

/// The icon made of a picture. `None`: it is not one to take.
pub fn cut(picture: &[u8]) -> Option<Vec<u8>> {
    if picture.len() > PICTURE_MAX_BYTES {
        return None;
    }
    let (side, bytes) = pixels(picture, PICTURE_SIDES)?;
    let source: Vec<Pixel> = bytes.chunks_exact(4).map(pixel).collect();
    let tile = resized(&source, side, TILE);
    let on_tile = |at: usize| at.checked_sub(MARGIN).filter(|at| *at < TILE);
    let canvas =
        (0..CANVAS * CANVAS).map(|at| match (on_tile(at % CANVAS), on_tile(at / CANVAS)) {
            (Some(x), Some(y)) => tile[y * TILE + x].map(|part| part * inside(x, y)),
            _ => [0.0; 4],
        });
    encode(CANVAS, canvas)
}

/// The same from the base64 the page sends.
pub fn cut_base64(picture: &str) -> Option<Vec<u8>> {
    if picture.len() > PICTURE_MAX_BYTES.div_ceil(3) * 4 {
        return None;
    }
    cut(&STANDARD.decode(picture).ok()?)
}

fn small(icon: &[u8]) -> Option<Vec<u8>> {
    let (_, bytes) = pixels(icon, CANVAS as u32..=CANVAS as u32)?;
    let tile: Vec<Pixel> = bytes
        .chunks_exact(CANVAS * 4)
        .skip(MARGIN)
        .take(TILE)
        .flat_map(|row| row.chunks_exact(4).skip(MARGIN).take(TILE).map(pixel))
        .collect();
    encode(SMALL, resized(&tile, TILE, SMALL).into_iter())
}

fn file_name(id: Uuid) -> String {
    format!("{}.png", id.hyphenated())
}

fn path(dir: &Path, id: Uuid) -> PathBuf {
    dir.join(FOLDER).join(file_name(id))
}

/// The ids of the files here, oldest first. A file this module did not name is not one of them.
fn ids(dir: &Path) -> Vec<Uuid> {
    let mut found: Vec<_> = std::fs::read_dir(dir.join(FOLDER))
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name().into_string().ok()?;
            let id: Uuid = name.strip_suffix(".png")?.parse().ok()?;
            let saved = entry.metadata().ok()?.modified().ok()?;
            (file_name(id) == name).then_some((saved, id))
        })
        .collect();
    found.sort();
    found.into_iter().map(|(_, id)| id).collect()
}

/// The icon as saved. `None`: there is none, or it is larger than any made here.
pub fn load(dir: &Path, id: Uuid) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path(dir, id)).ok()?;
    let mut icon = Vec::new();
    let read = file.take(ICON_MAX_BYTES + 1).read_to_end(&mut icon).ok()?;
    (read as u64 <= ICON_MAX_BYTES).then_some(icon)
}

/// Is a whole icon saved under this id?
pub fn has(dir: &Path, id: Uuid) -> bool {
    let side = CANVAS as u32;
    load(dir, id).is_some_and(|icon| pixels(&icon, side..=side).is_some())
}

pub fn save(dir: &Path, id: Uuid, icon: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(dir.join(FOLDER))?;
    std::fs::write(path(dir, id), icon).inspect_err(|_| remove(dir, id))
}

pub fn remove(dir: &Path, id: Uuid) {
    let _ = std::fs::remove_file(path(dir, id));
}

/// Lets the oldest go until six are left. The `spared` are not among those that go.
pub fn keep_six(dir: &Path, spared: [Option<Uuid>; 2]) {
    let ids = ids(dir);
    let extra = ids.len().saturating_sub(KEPT);
    let may_go = ids.into_iter().filter(|id| !spared.contains(&Some(*id)));
    may_go.take(extra).for_each(|id| remove(dir, id));
}

/// The icons made here, oldest first. One whose file does not decode is left out.
pub fn list(dir: &Path) -> Vec<MadeIcon> {
    let icon = |id| {
        let picture = STANDARD.encode(small(&load(dir, id)?)?);
        Some(MadeIcon {
            id,
            picture: format!("data:image/png;base64,{picture}"),
        })
    };
    ids(dir).into_iter().filter_map(icon).collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::app_icon::tests::Folder;

    const COLORS: [Pixel; 4] = [
        [1.0, 0.0, 0.0, 1.0],
        [0.0, 1.0, 0.0, 1.0],
        [0.0, 0.0, 1.0, 1.0],
        [1.0, 1.0, 1.0, 1.0],
    ];

    /// Four squares of color, in reading order.
    pub(crate) fn picture(side: usize) -> Vec<u8> {
        let color =
            |at: usize| COLORS[at / side / side.div_ceil(2) * 2 + at % side / side.div_ceil(2)];
        encode(side, (0..side * side).map(color)).unwrap()
    }

    fn color_at(icon: &[u8], side: usize, x: usize, y: usize) -> [u8; 4] {
        let (_, bytes) = pixels(icon, side as u32..=side as u32).unwrap();
        bytes[(y * side + x) * 4..][..4].try_into().unwrap()
    }

    /// No run here builds the other desktops, so this reads the source: an item that names the crate is macOS's alone.
    #[test]
    fn the_png_crate_is_named_only_where_it_is_a_dependency() {
        let source = include_str!("app_icon_made.rs");
        let (code, _) = source.split_once("#[cfg(test)]").unwrap();
        let items = code.split("\n}\n").filter(|item| item.contains("png::"));
        let mut seen = 0;
        for item in items {
            let item = item.rsplit("\n\n").next().unwrap_or_default();
            assert!(item.contains("#[cfg(target_os = \"macos\")]"), "{item}");
            seen += 1;
        }
        assert_eq!(seen, 2, "read in, and written out");
    }

    #[test]
    fn a_picture_is_laid_on_the_tile_as_it_is() {
        for side in [128, 252, 504, 512, 1024] {
            let icon = cut(&picture(side)).unwrap();
            let (left, right) = (MARGIN + TILE / 4, MARGIN + TILE * 3 / 4);
            let corners = [(left, left), (right, left), (left, right), (right, right)];
            for ((x, y), color) in corners.into_iter().zip(COLORS) {
                let seen = color_at(&icon, CANVAS, x, y);
                assert_eq!(
                    seen,
                    color.map(|part| (part * 255.0) as u8),
                    "{side}: {x},{y}"
                );
            }
            // The page's picture is the tile alone, the same way up.
            let small = small(&icon).unwrap();
            assert_eq!(
                color_at(&small, SMALL, SMALL / 4, SMALL / 4),
                [255, 0, 0, 255]
            );
            assert_eq!(color_at(&small, SMALL, SMALL * 3 / 4, 0), [0, 255, 0, 255]);
            assert_eq!(color_at(&small, SMALL, 0, 0), [0; 4]);
        }
    }

    /// The carried icons come from `render_app_icons.sh`: one made here has the same outline, half their pixels each way.
    #[test]
    fn the_outline_is_that_of_the_carried_icons() {
        let icon = cut(&picture(512)).unwrap();
        let (_, made) = pixels(&icon, 1024..=1024).unwrap();
        let carried = include_bytes!("../icons/choices/mac-light.png");
        let (_, carried) = pixels(carried, 512..=512).unwrap();
        let off = (0..512 * 512).map(|at| {
            let (x, y) = (at % 512 * 2, at / 512 * 2);
            let alpha = |x: usize, y: usize| i32::from(made[(y * CANVAS + x) * 4 + 3]);
            let four = alpha(x, y) + alpha(x + 1, y) + alpha(x, y + 1) + alpha(x + 1, y + 1);
            (four / 4 - i32::from(carried[at * 4 + 3])).abs()
        });
        // A tenth of a pixel at the edge: two programs smooth a curve a little differently.
        let most = off.max().unwrap();
        assert!(most <= 25, "{most} of 255");
    }

    #[test]
    fn a_see_through_pixel_lends_no_color() {
        let half = |at: usize| if at % 256 < 128 { [0.0; 4] } else { COLORS[0] };
        let icon = cut(&encode(256, (0..256 * 256).map(half)).unwrap()).unwrap();
        for x in 0..CANVAS {
            let [red, green, blue, alpha] = color_at(&icon, CANVAS, x, CANVAS / 2);
            assert!(alpha == 0 || (red, green, blue) == (255, 0, 0), "{x}");
        }
    }

    #[test]
    fn what_is_no_picture_of_ours_is_refused() {
        let whole = picture(256);
        let png = |width: u32, height: u32, color, bytes_each: u32| {
            let mut out = Vec::new();
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(color);
            let mut writer = encoder.write_header().unwrap();
            let bytes = vec![200; (width * height * bytes_each) as usize];
            writer.write_image_data(&bytes).unwrap();
            writer.finish().unwrap();
            out
        };
        let of_palette = |palette: Vec<u8>| {
            let mut out = Vec::new();
            let mut encoder = png::Encoder::new(&mut out, 256, 256);
            encoder.set_color(png::ColorType::Indexed);
            encoder.set_palette(palette);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&[0; 256 * 256]).unwrap();
            writer.finish().unwrap();
            out
        };
        let with_size = |width: [u8; 4]| {
            let mut bytes = whole.clone();
            bytes[16..20].copy_from_slice(&width);
            bytes[20..24].copy_from_slice(&width);
            bytes
        };
        let mut padded = whole.clone();
        padded.resize(PICTURE_MAX_BYTES + 1, 0);
        let mut moving = Vec::new();
        let mut encoder = png::Encoder::new(&mut moving, 256, 256);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_animated(2, 0).unwrap();
        let mut writer = encoder.write_header().unwrap();
        for _ in 0..2 {
            writer.write_image_data(&[200; 256 * 256 * 3]).unwrap();
        }
        writer.finish().unwrap();
        for (label, bytes) in [
            ("nothing", Vec::new()),
            ("text", b"not a picture".to_vec()),
            ("a JPEG", b"\xff\xd8\xff\xe0\0\x10JFIF".to_vec()),
            ("cut off", whole[..whole.len() - 40].to_vec()),
            ("not square", png(256, 255, png::ColorType::Rgb, 3)),
            ("grey", png(256, 256, png::ColorType::Grayscale, 1)),
            ("too small", picture(127)),
            ("too large", png(1025, 1025, png::ColorType::Rgb, 3)),
            ("says it is vast", with_size([0x7f, 0xff, 0xff, 0xff])),
            ("says it is nothing", with_size([0; 4])),
            ("too heavy", padded),
            ("moving", moving),
            ("of a palette", of_palette(vec![200; 3])),
            ("of a palette cut short", of_palette(vec![200; 4])),
        ] {
            assert!(cut(&bytes).is_none(), "{label}");
            assert!(cut_base64(&STANDARD.encode(&bytes)).is_none(), "{label}");
        }
        assert!(
            cut(&png(256, 256, png::ColorType::Rgb, 3)).is_some(),
            "control"
        );
        assert!(cut_base64(&STANDARD.encode(&whole)).is_some(), "control");
    }

    #[test]
    fn the_list_is_the_whole_icons_here_oldest_first() {
        let dir = Folder::new("list");
        assert!(list(&dir.0).is_empty(), "no folder yet");
        let icon = cut(&picture(128)).unwrap();
        for (number, seconds) in [(1, 30), (2, 10), (3, 20)] {
            let id = Uuid::from_u128(number);
            save(&dir.0, id, &icon).unwrap();
            let saved = std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds);
            let file = std::fs::File::options().write(true).open(path(&dir.0, id));
            file.unwrap().set_modified(saved).unwrap();
        }
        let strange = Uuid::from_u128(4);
        dir.put(&format!("app-icons/{}.png", strange.simple()), &icon);
        dir.put("app-icons/fox.png", &icon);
        dir.put(&format!("app-icons/{}.png", Uuid::from_u128(5)), b"cut");
        let seen: Vec<u128> = list(&dir.0).iter().map(|made| made.id.as_u128()).collect();
        assert_eq!(seen, [2, 3, 1]);
        let first = serde_json::to_value(&list(&dir.0)[0]).unwrap();
        assert_eq!(first["id"], Uuid::from_u128(2).to_string());
        let small = first["picture"].as_str().unwrap();
        let small = small.strip_prefix("data:image/png;base64,").unwrap();
        assert!(pixels(&STANDARD.decode(small).unwrap(), 256..=256).is_some());
        // A file larger than any made here is not read to its end.
        let vast = Uuid::from_u128(5);
        let file = std::fs::File::create(path(&dir.0, vast)).unwrap();
        file.set_len(ICON_MAX_BYTES + 1).unwrap();
        assert!(load(&dir.0, vast).is_none());
        // Files of another name are nobody's to count or to delete.
        for number in [6, 7] {
            save(&dir.0, Uuid::from_u128(number), &icon).unwrap();
        }
        keep_six(&dir.0, [None, None]);
        assert!(has(&dir.0, Uuid::from_u128(2)), "the oldest of the six");
        assert!(dir.0.join("app-icons/fox.png").exists());
    }
}
