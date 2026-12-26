use std::ops::Range;

const MAX_COHERE_ITEMS: usize = 96;
const MAX_COHERE_REQUEST_BYTES: usize = 19 * 1024 * 1024;

/// Groups (owner, JSON bytes) items into Cohere requests by owner, item count and request size.
/// A request's size is its empty body plus each input and the comma between inputs.
pub fn pack_embedding_batches(
    items: &[(&str, usize)],
    empty_bytes: usize,
) -> Result<Vec<Range<usize>>, String> {
    pack(
        items,
        empty_bytes,
        MAX_COHERE_ITEMS,
        MAX_COHERE_REQUEST_BYTES,
    )
}

fn pack<T: PartialEq>(
    items: &[(T, usize)],
    empty_bytes: usize,
    max_items: usize,
    max_bytes: usize,
) -> Result<Vec<Range<usize>>, String> {
    let mut batches = Vec::new();
    let mut start = 0;
    let mut current_bytes = empty_bytes;

    for (index, (owner, item_bytes)) in items.iter().enumerate() {
        let open = index > start;
        let request_bytes = current_bytes + item_bytes + usize::from(open);
        if open
            && (items[start].0 != *owner
                || index - start + 1 > max_items
                || request_bytes > max_bytes)
        {
            batches.push(start..index);
            start = index;
            current_bytes = empty_bytes + item_bytes;
        } else {
            current_bytes = request_bytes;
        }
        if current_bytes > max_bytes {
            return Err("One Cohere embedding input exceeds the request limit".to_string());
        }
    }
    if start < items.len() {
        batches.push(start..items.len());
    }

    Ok(batches)
}
