use cheapkb_documents::pdf::extract_pages;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

const FONT_MAP: &str = "1 beginbfrange <0000> <FFFF> <0000> endbfrange endcmap";
/// Reading the four fonts and the drawing once allocates about 50 MB.
const MAX_ALLOCATED: usize = 100_000_000;
const PAGES: usize = 20;

static ALLOCATED: AtomicUsize = AtomicUsize::new(0);

struct Counting;

#[global_allocator]
static ALLOCATOR: Counting = Counting;

// SAFETY: every call goes to the system allocator unchanged.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATED.fetch_add(layout.size(), Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) }
    }
}

/// mPDF, tFPDF and TCPDF embed fonts like these: a ToUnicode map and a glyph map of 65,536 codes.
/// This is the only test here, because the count covers the whole process.
#[test]
fn reads_what_every_page_shares_once() {
    let drawing = "[3 2] 0 d 0 0 m 9 9 l S\n".repeat(50_000);
    let glyph_map = "ab".repeat(65_536);
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        String::new(),
        stream(FONT_MAP),
        stream(&glyph_map),
        stream(&drawing).replacen("<<", "<< /Type /XObject /Subtype /Form", 1),
    ];
    let (mut fonts, mut content) = (String::new(), "/X1 Do BT 50 700 Td ".to_owned());
    for index in 0..4 {
        objects.push(format!(
            "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Test{index} /CIDToGIDMap 4 0 R >>"
        ));
        objects.push(format!(
            "<< /Type /Font /Subtype /Type0 /BaseFont /Test{index} /Encoding /Identity-H \
             /DescendantFonts [{} 0 R] /ToUnicode 3 0 R >>",
            objects.len()
        ));
        fonts += &format!("/F{index} {} 0 R ", objects.len());
        content += &format!("/F{index} 12 Tf <{:04X}> Tj ", 0x41 + index);
    }
    objects.push(stream(&(content + "ET")));
    let page = format!(
        "<< /Type /Page /Parent 2 0 R /Contents {} 0 R \
         /Resources << /Font << {fonts} >> /XObject << /X1 5 0 R >> >> >>",
        objects.len()
    );
    let mut kids = String::new();
    for _ in 0..PAGES {
        objects.push(page.clone());
        kids += &format!("{} 0 R ", objects.len());
    }
    objects[1] =
        format!("<< /Type /Pages /Kids [{kids}] /Count {PAGES} /MediaBox [0 0 600 800] >>");
    let mut file = "%PDF-1.7\n".to_owned();
    for (index, object) in objects.iter().enumerate() {
        file += &format!("{} 0 obj\n{object}\nendobj\n", index + 1);
    }
    file += "trailer\n<< /Root 1 0 R >>\n";

    let before = ALLOCATED.load(Ordering::Relaxed);
    let pages = extract_pages(file.into_bytes(), 1000).unwrap();
    let allocated = ALLOCATED.load(Ordering::Relaxed) - before;

    assert_eq!(pages.len(), PAGES);
    assert!(pages.iter().all(|page| page.text == "ABCD"));
    assert!(
        allocated < MAX_ALLOCATED,
        "reading the file allocated {allocated} bytes"
    );
}

fn stream(content: &str) -> String {
    format!(
        "<< /Length {} >>\nstream\n{content}\nendstream",
        content.len()
    )
}
