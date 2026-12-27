mkdir -p functions/logic/examples
cat > functions/logic/examples/fuzz_folders.rs <<'EOF'
use cheapkb_logic::parse_folder;
use std::{thread::sleep, time::Duration};

const BATCHES: u64 = 140;
const BATCH_SIZE: u64 = 100;

// One batch a second keeps the fan at bay on a laptop.
fn main() {
    let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut accepted = 0;
    for batch in 1..=BATCHES {
        for _ in 0..BATCH_SIZE {
            let path: String = (0..12)
                .map(|_| {
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    char::from(seed as u8)
                })
                .collect();
            accepted += u64::from(parse_folder(Some(&path.into())).is_ok());
        }
        if batch % 20 == 0 {
            println!("{} inputs", batch * BATCH_SIZE);
        }
        sleep(Duration::from_secs(1));
    }
    println!(
        "done: {} inputs, {accepted} accepted, 0 crashes",
        BATCHES * BATCH_SIZE
    );
}
EOF
