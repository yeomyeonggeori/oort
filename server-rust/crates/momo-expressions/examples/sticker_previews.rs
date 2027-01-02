//! Makes `stickers/preview/` from the pictures of the sets (ADR-0218 §23.1, #8090): every file is what the registration
//! decoder gives back, never the picture that went in. A cover is a moving picture's small rendition, or the thumb of one
//! that does not move. Prints the length and SHA-256 the list has to say.
//!
//! ```text
//! cargo run -p momo-expressions --example sticker_previews -- <folder with <set>/<file>> [folder to write to]
//! ```
use momo_expressions::media::{decode_with, RenditionTable};
use momo_expressions::stickers::Lock;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn main() {
    let here = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("stickers");
    let mut args = std::env::args_os().skip(1).map(PathBuf::from);
    let sources = args.next().expect("the folder with the pictures");
    let out = args.next().unwrap_or_else(|| here.join("preview"));
    let list = std::fs::read_to_string(here.join("stickers.lock.json")).expect("the list");
    for set in Lock::read(&list).expect("a good list").sets {
        let to = out.join(&set.id);
        std::fs::create_dir_all(&to).expect("the set's folder");
        for item in &set.items {
            let bytes = std::fs::read(sources.join(&set.id).join(&item.file)).expect("a picture");
            println!(
                "{}/{} {} {} {}",
                set.id,
                item.no,
                item.file,
                bytes.len(),
                hex::encode(Sha256::digest(&bytes))
            );
            let made = decode_with(
                &bytes,
                Instant::now() + Duration::from_secs(60),
                RenditionTable::Wide,
            )
            .expect("a picture the decoder takes");
            std::fs::write(to.join(format!("{}.png", item.no)), &made.thumb.data).expect("write");
            if item.no == set.cover {
                let (name, cover) = if made.small.info.frame_count > 1 {
                    ("cover.gif", &made.small)
                } else {
                    ("cover.png", &made.thumb)
                };
                std::fs::write(to.join(name), &cover.data).expect("write");
            }
        }
    }
}
