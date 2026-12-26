use std::path::Path;
use std::{env, fs};

include!("hash.rs");

const TOKENS: usize = 199_998;
const SLOTS: usize = 1 << 19;
const BLOCK: usize = 256;

/// Builds the tokenizer's lookup tables, so a cold start reads them from the binary instead of filling a map.
fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-changed=data");
    println!("cargo::rerun-if-changed=hash.rs");
    let out = env::var("OUT_DIR").expect("cargo sets OUT_DIR");
    let out = Path::new(&out);

    let vocabulary = fs::read("data/o200k_base.bin").expect("the vocabulary is committed");
    let (lengths, bytes) = vocabulary.split_at(TOKENS);
    let mut offsets = vec![0_u32];
    let mut slots = vec![0_u32; SLOTS];
    let mut end = 0;
    for (token, length) in lengths.iter().enumerate() {
        let start = end;
        end += usize::from(*length);
        offsets.push(end as u32);
        let hash = hash(&bytes[start..end]);
        let mut slot = hash as usize % SLOTS;
        while slots[slot] != 0 {
            slot = (slot + 1) % SLOTS;
        }
        // The low 18 bits hold the token plus one, the rest a piece of the hash that rejects most misses.
        slots[slot] = (token as u32 + 1) | ((hash >> 50) as u32) << 18;
    }
    assert_eq!(end, bytes.len(), "the vocabulary lengths cover its bytes");
    write_words(&out.join("offsets.bin"), &offsets);
    write_words(&out.join("slots.bin"), &slots);

    let mut classes = vec![b'.'; 0x11_0000];
    for line in fs::read_to_string("data/unicode16.txt")
        .expect("the ranges are committed")
        .lines()
    {
        let mut fields = line.split(' ');
        let mut bound = || usize::from_str_radix(fields.next().unwrap(), 16).unwrap();
        let (first, last) = (bound(), bound());
        classes[first..=last].fill(fields.next().unwrap().as_bytes()[0]);
    }
    let mut blocks: Vec<&[u8]> = Vec::new();
    let mut index = Vec::new();
    for block in classes.chunks(BLOCK) {
        let position = blocks
            .iter()
            .position(|known| *known == block)
            .unwrap_or_else(|| {
                blocks.push(block);
                blocks.len() - 1
            });
        index.push(u8::try_from(position).expect("at most 256 distinct blocks"));
    }
    fs::write(out.join("class_index.bin"), index).unwrap();
    fs::write(out.join("class_blocks.bin"), blocks.concat()).unwrap();
}

fn write_words(path: &Path, words: &[u32]) {
    let bytes: Vec<u8> = words.iter().flat_map(|word| word.to_le_bytes()).collect();
    fs::write(path, bytes).unwrap();
}
