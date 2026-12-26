/// The bidirectional class of each character, one letter each: `n` European and `a` Arabic number,
/// `l` left, `R` right, `r` Arabic letter, `m` mark, `e`/`c`/`t` separators, `o`/`w` neutral.
const LATIN: &[u8; 256] = b"bbbbbbbbbspswpbbbbbbbbbbbbbbpppswootttoooooececcnnnnnnnnnncoooooolllllllllllllllllllllllllloooooolllllllllllllllllllllllllloooobbbbbbpbbbbbbbbbbbbbbbbbbbbbbbbbbcottttoooolooboottnnolooonlooooolllllllllllllllllllllllolllllllllllllllllllllllllllllllollllllll";
const ARABIC: &[u8; 256] = b"aaaaaaoorttrcroommmmmmmmmmmrrxrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrmmmmmmmmmmmmmmmmmmmmmaaaaaaaaaataarrrmrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrmmmmmmmaommmmmmrrmmommmmrrnnnnnnnnnnrrrrrr";

/// Puts right-to-left text into reading order with the rules of pdf.js.
pub fn reorder(text: Vec<u16>) -> Vec<u16> {
    let mut classes: Vec<u8> = text.iter().map(|unit| class(*unit)).collect();
    let count = classes
        .iter()
        .filter(|class| matches!(**class, b'R' | b'r' | b'a'))
        .count();
    if count == 0 {
        return text;
    }
    let length = text.len();
    let is_left = (count as f64) / (length as f64) < 0.3 && length > 4;
    let start = if is_left { b'l' } else { b'R' };

    let mut last = start;
    for class in &mut classes {
        if *class == b'm' {
            *class = last;
        }
        last = *class;
    }
    last = start;
    for class in &mut classes {
        match *class {
            b'n' if last == b'r' => *class = b'a',
            b'R' | b'l' | b'r' => last = *class,
            _ => {}
        }
    }
    for class in &mut classes {
        if *class == b'r' {
            *class = b'R';
        }
    }
    for index in 1..length.saturating_sub(1) {
        let (before, after) = (classes[index - 1], classes[index + 1]);
        if classes[index] == b'e' && before == b'n' && after == b'n' {
            classes[index] = b'n';
        }
        if classes[index] == b'c' && matches!(before, b'n' | b'a') && after == before {
            classes[index] = before;
        }
    }
    for index in 0..length {
        if classes[index] != b'n' {
            continue;
        }
        for before in (0..index).rev() {
            if classes[before] != b't' {
                break;
            }
            classes[before] = b'n';
        }
        for class in &mut classes[index + 1..] {
            if *class != b't' {
                break;
            }
            *class = b'n';
        }
    }
    for class in &mut classes {
        if matches!(*class, b'w' | b'e' | b't' | b'c') {
            *class = b'o';
        }
    }
    last = start;
    for class in &mut classes {
        match *class {
            b'n' if last == b'l' => *class = b'l',
            b'R' | b'l' => last = *class,
            _ => {}
        }
    }
    resolve_neutrals(&mut classes, start);

    let base = u8::from(!is_left);
    let levels: Vec<u8> = classes
        .iter()
        .map(|class| match (is_left, class) {
            (true, b'R') => 1,
            (true, b'a' | b'n') => 2,
            (false, b'l' | b'a' | b'n') => base + 1,
            _ => base,
        })
        .collect();
    let mut text = text;
    let highest = levels.iter().copied().max().unwrap_or(0);
    let lowest_odd = levels.iter().copied().filter(|level| level % 2 == 1).min();
    for level in (lowest_odd.unwrap_or(99)..=highest).rev() {
        let mut index = 0;
        while index < length {
            let run = levels[index..]
                .iter()
                .take_while(|known| **known >= level)
                .count();
            text[index..index + run].reverse();
            index += run.max(1);
        }
    }
    text.retain(|unit| !matches!(*unit, 0x3c | 0x3e));
    text
}

fn class(unit: u16) -> u8 {
    match unit {
        0..=0xff => LATIN[usize::from(unit)],
        0x590..=0x5f4 => b'R',
        0x600..=0x6ff => ARABIC[usize::from(unit & 0xff)],
        0x700..=0x8ac | 0xfb50..=0xfdff | 0xfe70..=0xfeff => b'r',
        _ => b'l',
    }
}

/// Gives neutral characters the direction of the text around them, or the base one.
fn resolve_neutrals(classes: &mut [u8], start: u8) {
    let side = |class: &u8| match class {
        b'l' => Some(b'l'),
        b'R' | b'n' | b'a' => Some(b'R'),
        _ => None,
    };
    let mut index = 0;
    let mut before = start;
    while index < classes.len() {
        if classes[index] != b'o' {
            before = side(&classes[index]).unwrap_or(before);
            index += 1;
            continue;
        }
        let run = classes[index..]
            .iter()
            .take_while(|class| **class == b'o')
            .count();
        let end = index + run;
        let after = classes[end..].iter().find_map(side).unwrap_or(start);
        let resolved = if before == after { before } else { start };
        classes[index..end].fill(resolved);
        index = end;
    }
}
