//! The sticker set previews and covers under `stickers/preview/` (ADR-0218 §23.1, #8090), as one table the server is built
//! with: no path to get wrong at run time and nothing to fetch. `src/stickers.rs` says which of them exist for a set.

use std::fmt::Write as _;
use std::path::PathBuf;
use std::{env, fs};

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-changed=stickers/preview");
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"))
        .join("stickers/preview");
    let mut files = Vec::new();
    for set in fs::read_dir(&root).expect("stickers/preview") {
        let set = set.expect("a set directory");
        if set.file_name() == ".DS_Store" {
            continue;
        }
        for file in fs::read_dir(set.path()).expect("only directories are in stickers/preview") {
            let file = file.expect("a preview");
            if file.file_name() == ".DS_Store" {
                continue;
            }
            let key = format!(
                "{}/{}",
                set.file_name().to_str().expect("a plain set name"),
                file.file_name().to_str().expect("a plain file name")
            );
            files.push((key, file.path()));
        }
    }
    files.sort();
    let mut table = String::from("&[\n");
    for (key, path) in files {
        println!("cargo::rerun-if-changed={}", path.display());
        writeln!(table, "    ({key:?}, include_bytes!({path:?})),").expect("write to a string");
    }
    table.push(']');
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR")).join("sticker_previews.rs");
    fs::write(out, table).expect("write the table");
}
