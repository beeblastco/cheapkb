/// Hashes token bytes for the vocabulary table. The build script and the lookup must agree on it.
pub const fn hash(bytes: &[u8]) -> u64 {
    let mut state = bytes.len() as u64;
    let mut index = 0;
    while index < bytes.len() {
        let mut word = 0;
        let mut offset = 0;
        while offset < 8 && index < bytes.len() {
            word |= (bytes[index] as u64) << (offset * 8);
            index += 1;
            offset += 1;
        }
        state = (state.rotate_left(5) ^ word).wrapping_mul(0x517c_c1b7_2722_0a95);
    }
    state ^ (state >> 32)
}
