//! The pictures of the invite page and its card (ADR-0243 D2 · D4, #4253).
//!
//! They are in the binary, and each has what is in it in its name: a browser may keep one for ever, and a new one is a new
//! address. `pictures/cards` has what the three card pictures are made of and the script that makes them. The others are
//! the app's own (`clients/web/src/assets/brand/entry` and `clients/web/public`); the sky is the ring of its entry
//! screen, on black, to be laid over the page's colours as light.

use std::sync::LazyLock;

/// Where the pictures are. The only thing the page fetches (D4).
pub const ROOM: &str = "/join/art/";

pub struct Picture {
    /// The name of the file in `pictures/`, as the stylesheet says it.
    pub file: &'static str,
    pub kind: &'static str,
    pub bytes: &'static [u8],
    address: String,
}

impl Picture {
    fn new(file: &'static str, bytes: &'static [u8]) -> Picture {
        let (name, ending) = file.rsplit_once('.').expect("a file has an ending");
        let kind = match ending {
            "jpg" => "image/jpeg",
            "png" => "image/png",
            _ => "image/webp",
        };
        let digest = momo_wire::sha256_hex(bytes);
        let address = format!("{ROOM}{name}.{}.{ending}", &digest[..16]);
        Picture {
            file,
            kind,
            bytes,
            address,
        }
    }

    /// Where it is on this server.
    pub fn address(&self) -> &str {
        &self.address
    }
}

macro_rules! pictures {
    ($($name:ident: $file:literal,)*) => {
        pub struct Pictures {
            $(pub $name: Picture,)*
        }

        pub static PICTURES: LazyLock<Pictures> = LazyLock::new(|| Pictures {
            $($name: Picture::new($file, include_bytes!(concat!("pictures/", $file))),)*
        });

        impl Pictures {
            pub fn all(&self) -> Vec<&Picture> {
                vec![$(&self.$name,)*]
            }
        }
    };
}

pictures! {
    // the card, with what Cometto says on it, and without words for every other language
    card_korean: "card-ko.jpg",
    card_english: "card-en.jpg",
    card: "card.jpg",
    // the page
    cometto: "cometto-perch.webp",
    cometto_eyes: "cometto-perch-eyes.webp",
    app_icon: "app-icon.webp",
    tab_icon: "tab-icon.png",
    // the sky, a phone's and a larger window's
    sky_light_small: "sky-ring-light-small.webp",
    sky_dark_small: "sky-ring-dark-small.webp",
    sky_light: "sky-ring-light.webp",
    sky_dark: "sky-ring-dark.webp",
}

impl Pictures {
    /// The card's picture in `language`.
    pub fn card_in(&self, language: &str) -> &Picture {
        match language {
            "ko-KR" => &self.card_korean,
            "en-US" => &self.card_english,
            _ => &self.card,
        }
    }

    /// The picture whose address ends in `file`, or `None`.
    pub fn named(&self, file: &str) -> Option<&Picture> {
        self.all()
            .into_iter()
            .find(|picture| picture.address.strip_prefix(ROOM) == Some(file))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A messenger that gets no picture, or one it finds too large, draws the card without it.
    #[test]
    fn the_three_card_pictures_are_as_large_as_the_card_says_and_light_enough() {
        for picture in [
            &PICTURES.card,
            &PICTURES.card_korean,
            &PICTURES.card_english,
        ] {
            let read = image::load_from_memory_with_format(picture.bytes, image::ImageFormat::Jpeg);
            let read = read.expect("a JPEG");
            assert_eq!(
                (read.width(), read.height()),
                (1200, 630),
                "{}",
                picture.file
            );
            assert!(
                picture.bytes.len() < 300_000,
                "{}: {}",
                picture.file,
                picture.bytes.len()
            );
        }
        assert_ne!(PICTURES.card.bytes, PICTURES.card_korean.bytes);
        assert_ne!(PICTURES.card_korean.bytes, PICTURES.card_english.bytes);
        for (language, picture) in [
            ("ko-KR", &PICTURES.card_korean),
            ("en-US", &PICTURES.card_english),
            ("fr-FR", &PICTURES.card),
        ] {
            assert_eq!(PICTURES.card_in(language).file, picture.file);
        }
    }

    #[test]
    fn a_picture_is_found_by_what_is_in_it() {
        for picture in PICTURES.all() {
            let file = picture.address().strip_prefix(ROOM).expect("in the room");
            assert!(
                file.contains(&momo_wire::sha256_hex(picture.bytes)[..16]),
                "{file}"
            );
            assert_eq!(
                PICTURES.named(file).map(|found| found.file),
                Some(picture.file)
            );
            assert!(
                PICTURES.named(picture.file).is_none(),
                "{file} without what is in it"
            );
        }
        assert!(PICTURES.named("").is_none());
        assert!(PICTURES.named("../card.jpg").is_none());
    }
}
