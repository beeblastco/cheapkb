use cheapkb_documents::tokenizer::{count, decode, encode};

#[test]
fn matches_the_o200k_tokens() {
    let mixed = "  It'S 12345\n\n中文 é";

    assert_eq!(encode("Hello, world!"), [13225, 11, 2375, 0]);
    assert_eq!(encode("<|endoftext|>"), [27, 91, 419, 1440, 919, 91, 29]);
    assert_eq!(
        encode(mixed),
        [220, 1225, 31233, 220, 7633, 2548, 279, 10667, 1212]
    );
    assert_eq!(decode(&encode(mixed)), mixed);
    assert_eq!(count(mixed), 9);
}
