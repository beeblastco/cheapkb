use cheapkb_documents::pdf::extract_pages;
use cheapkb_documents::{ContentError, Page};

const FONT: &str = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
const MAX_LENGTH: usize = 1000;
/// A subset font whose codes 1 to 3 spell "ﬁ", "é" and "n" through its ToUnicode map.
const UNICODE_FONT: &str = "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test \
    /FirstChar 1 /LastChar 3 /Widths [500 500 500] /ToUnicode 5 0 R >>";
const UNICODE_MAP: &str = "1 beginbfrange <01> <03> [<FB01> <00E9> <006E>] endbfrange endcmap";

#[test]
fn keeps_lines_and_spaces_and_drops_empty_pages() {
    let file = pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 600 800] \
         /Resources << /Font << /F1 6 0 R >> >> >>",
        "<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>",
        "<< /Type /Page /Parent 2 0 R >>",
        "<< /Type /Page /Parent 2 0 R /Contents 8 0 R >>",
        FONT,
        &stream(
            "BT /F1 12 Tf 50 700 Td [(Interv) -20 (iew) -400 (one)] TJ 0 -20 Td (second line) Tj ET",
        ),
        &stream("BT /F1 12 Tf 50 700 Td (third) Tj 200 0 Td (column) Tj ET"),
    ]);
    let pages = vec![
        page(1, "Interview one\nsecond line"),
        page(3, "third column"),
    ];

    assert_eq!(extract_pages(file.clone(), MAX_LENGTH), Ok(pages.clone()));
    let damaged = String::from_utf8(file)
        .unwrap()
        .replace("startxref\n", "startxref\n9");
    assert_eq!(extract_pages(damaged.into_bytes(), MAX_LENGTH), Ok(pages));
}

/// A form without its own resources takes the fonts of the page that draws it.
#[test]
fn reads_a_form_again_when_an_earlier_page_could_not() {
    let form = stream("BT /F1 12 Tf 50 700 Td (shared) Tj ET");
    let file = pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 600 800] >>",
        "<< /Type /Page /Parent 2 0 R /Contents 6 0 R \
         /Resources << /Font 1 /XObject << /X1 7 0 R >> >> >>",
        "<< /Type /Page /Parent 2 0 R /Contents 6 0 R \
         /Resources << /Font << /F1 5 0 R >> /XObject << /X1 7 0 R >> >> >>",
        FONT,
        &stream("/X1 Do"),
        &form.replacen("<<", "<< /Type /XObject /Subtype /Form", 1),
    ]);

    assert_eq!(extract_pages(file, MAX_LENGTH), Ok(vec![page(2, "shared")]));
}

#[test]
fn reads_text_through_the_font_map() {
    let file = pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 600 800] >>",
        "<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Resources << /Font << /F1 4 0 R >> >> >>",
        UNICODE_FONT,
        &stream(UNICODE_MAP),
        &stream("BT /F1 12 Tf 50 700 Td <010302> Tj ET"),
    ]);

    assert_eq!(extract_pages(file, MAX_LENGTH), Ok(vec![page(1, "finé")]));
}

#[test]
fn refuses_damaged_and_oversized_files() {
    let error = |message: &str| Err(ContentError(message.to_owned()));
    let kids = "3 0 R ".repeat(2001);
    let oversized = pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>",
        &format!("<< /Type /Pages /Kids [{kids}] /Count 2001 >>"),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>",
    ]);

    assert_eq!(
        extract_pages(oversized, MAX_LENGTH),
        error("PDF exceeds the 2000 page limit")
    );
    assert_eq!(
        extract_pages(b"plain text".to_vec(), MAX_LENGTH),
        error("Could not read PDF: Invalid PDF structure.")
    );
}

#[test]
fn stops_reading_once_the_text_is_too_long() {
    let file = pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R 3 0 R 3 0 R] /Count 3 /MediaBox [0 0 600 800] >>",
        "<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>",
        FONT,
        &stream("BT /F1 12 Tf 50 700 Td (first) Tj 0 -20 Td (second) Tj 0 -20 Td (third) Tj ET"),
    ]);
    let whole = "first\nsecond\nthird";

    assert_eq!(
        extract_pages(file.clone(), 20),
        Ok(vec![page(1, whole), page(2, whole)])
    );
    assert_eq!(extract_pages(file, 5), Ok(vec![page(1, "first\nsecond")]));
}

#[test]
fn refuses_a_page_that_unpacks_to_a_huge_size() {
    let error = "Page 1 of the PDF unpacks to more than 64 MB";
    let page = "<< /Type /Page /Parent 2 0 R /Contents 4 0 R \
        /Resources << /XObject << /F 5 0 R >> >> >>";
    let read = |contents: &str, content: &str, form: &str| {
        let file = pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 600 800] >>",
            &page.replace("4 0 R", contents),
            content,
            form,
        ]);
        extract_pages(file, MAX_LENGTH)
    };
    let form = spaces("/Subtype /Form", "", 40);

    assert_eq!(read("4 0 R", &spaces("", "/F Do", 20), &form), Ok(vec![]));
    for (contents, megabytes) in [("4 0 R", 40), ("4 0 R", 65), ("[4 0 R 4 0 R]", 40)] {
        let result = read(contents, &spaces("", "/F Do", megabytes), &form);
        assert_eq!(result, Err(ContentError(error.to_owned())));
    }
}

fn page(page_number: u32, text: &str) -> Page {
    Page {
        page_number,
        text: text.to_owned(),
    }
}

/// Numbers the objects from 1 and adds the cross-reference table.
fn pdf(objects: &[&str]) -> Vec<u8> {
    let mut file = "%PDF-1.7\n".to_owned();
    let mut table = format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1);
    for (index, object) in objects.iter().enumerate() {
        table += &format!("{:010} 00000 n \n", file.len());
        file += &format!("{} 0 obj\n{object}\nendobj\n", index + 1);
    }
    let start = file.len();
    let size = objects.len() + 1;
    file += &format!("{table}trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n");
    file.into_bytes()
}

fn stream(content: &str) -> String {
    format!(
        "<< /Length {} >>\nstream\n{content}\nendstream",
        content.len()
    )
}

/// A small stream that unpacks to `start` and that many megabytes of spaces.
fn spaces(entries: &str, start: &str, megabytes: usize) -> String {
    let start: String = start.bytes().map(|byte| format!("00{byte:02x}")).collect();
    let data = start + &"8120".repeat(megabytes * 1024 * 1024 / 128);
    let length = data.len();
    format!(
        "<< {entries} /Length {length} /Filter [/ASCIIHexDecode /RunLengthDecode] >>\nstream\n{data}\nendstream"
    )
}
