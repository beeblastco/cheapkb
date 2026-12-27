#![cfg(target_os = "linux")]

use cheapkb_documents::pdf::extract_pages;
use flate2::{Compression, write::ZlibEncoder};
use std::io::Write;

const FONT: &str = "<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H \
    /DescendantFonts [3 0 R] /ToUnicode 4 0 R >>";
const FONT_MAP: &str = "1 beginbfrange <0000> <FFFF> <0000> endbfrange endcmap";
/// The pipeline Lambda has 256 MB for the file, the parser and everything else.
const MAX_PEAK_KB: usize = 96 * 1024;
const PAGES: usize = 30;

/// Every page has its own 4 MB of content and its own font of 65,536 characters.
/// This is the only test here, because the peak covers the whole process.
#[test]
fn frees_the_content_and_fonts_of_earlier_pages() {
    let content = " ".repeat(4_000_000) + "BT /F1 12 Tf 50 700 Td <00410042> Tj ET";
    let content = stream(&content);
    let mut kids = String::new();
    let mut objects = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        Vec::new(),
        b"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Test >>".to_vec(),
        stream(FONT_MAP),
    ];
    for _ in 0..PAGES {
        objects.push(content.clone());
        let resources = format!("<< /Font << /F1 {FONT} >> >>");
        let number = objects.len();
        let page = format!(
            "<< /Type /Page /Parent 2 0 R /Contents {number} 0 R /Resources {resources} >>"
        );
        objects.push(page.into_bytes());
        kids += &format!("{} 0 R ", objects.len());
    }
    let tree = format!("<< /Type /Pages /Kids [{kids}] /Count {PAGES} /MediaBox [0 0 600 800] >>");
    objects[1] = tree.into_bytes();
    let mut file = b"%PDF-1.7\n".to_vec();
    for (index, object) in objects.iter().enumerate() {
        file.extend(format!("{} 0 obj\n", index + 1).bytes());
        file.extend(object);
        file.extend(b"\nendobj\n");
    }
    file.extend(b"trailer\n<< /Root 1 0 R >>\n");

    let pages = extract_pages(file, 1000).unwrap();

    assert_eq!(pages.len(), PAGES);
    assert!(pages.iter().all(|page| page.text == "AB"));
    let peak = peak_kb();
    assert!(peak < MAX_PEAK_KB, "reading the file took {peak} KB");
}

fn peak_kb() -> usize {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status
        .lines()
        .find(|line| line.starts_with("VmHWM"))
        .unwrap();
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

fn stream(content: &str) -> Vec<u8> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(content.as_bytes()).unwrap();
    let data = encoder.finish().unwrap();
    let length = data.len();
    let head = format!("<< /Length {length} /Filter /FlateDecode >>\nstream\n");
    [head.as_bytes(), &data, b"\nendstream"].concat()
}
