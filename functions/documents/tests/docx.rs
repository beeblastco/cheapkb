use cheapkb_documents::ContentError;
use cheapkb_documents::docx::to_markdown;

const TRANSCRIPT: &str = "# Interview 1

I felt sluggish & guilty. [Comment: Codes: MOT Memo: trigger] Then 007 rides, it’s COVID-19.

Plain [Highlight yellow: Motivated by guilt] then [Highlight dark yellow: habit]

[Shading #C5E0B3: Coded passage] and [Highlight cyan: both] plain

[Shading #C5E0B3: Whole mixed paragraph]

[Shading #C5E0B3: Ends plain]

Before
boxed

No longer a list or heading

  - Nested point

- Broken level

Chosen

| Code | Definition | Example |
| --- | --- | --- |
| AUT | In control \\| free \\\\\\| easy of pace | Any class |
| Merged |  | Last |
| [Shading #C5E0B3: Kept] |
| [Shading #FFE599: Odd span] |";

#[test]
fn refuses_text_over_the_limit_whatever_size_the_zip_states() {
    let file = include_bytes!("data/claims-one-byte.docx");
    let error = ContentError("Word document exceeds the 10 MB text limit".to_owned());

    assert_eq!(to_markdown(file), Err(error));
}

#[test]
fn turns_a_word_file_into_markdown() {
    let file = include_bytes!("data/transcript.docx");

    assert_eq!(to_markdown(file), Ok(TRANSCRIPT.to_owned()));
}
