use std::ops::Range;

const MAX_COHERE_ITEMS: usize = 96;
const MAX_COHERE_REQUEST_BYTES: usize = 19 * 1024 * 1024;
// Below MAX_QUEUE_BYTES, since a message grows by a resend count before it is sent again.
const MAX_EMBED_MESSAGE_BYTES: usize = 239 * 1024;
// SQS takes 256 KB in one message or one batch of messages; this leaves room for its fields.
const MAX_QUEUE_BYTES: usize = 240 * 1024;
const MAX_SEND_ITEMS: usize = 10;

/// Groups (owner, JSON bytes) items into Cohere requests by owner, item count and request size.
/// A request's size is its empty body plus each input and the comma between inputs.
pub fn pack_embedding_batches(
    items: &[(&str, usize)],
    empty_bytes: usize,
) -> Result<Vec<Range<usize>>, String> {
    let mut batches = Vec::new();
    let packed = pack(
        items,
        empty_bytes,
        MAX_COHERE_ITEMS,
        MAX_COHERE_REQUEST_BYTES,
        |batch| batches.push(batch),
    );

    packed
        .then_some(batches)
        .ok_or_else(|| "One Cohere embedding input exceeds the request limit".to_string())
}

/// Groups JSON inputs by their bytes into queue messages of at most 96, so that one message
/// fills one Cohere request. A message's size counts like a request's.
pub fn pack_embed_messages(
    items: &[usize],
    empty_bytes: usize,
) -> Result<Vec<Range<usize>>, String> {
    pack_queue(
        items,
        empty_bytes,
        MAX_COHERE_ITEMS,
        MAX_EMBED_MESSAGE_BYTES,
    )
}

/// Groups messages by their bytes into SQS batches of at most 10.
pub fn pack_send_batches(items: &[usize]) -> Result<Vec<Range<usize>>, String> {
    pack_queue(items, 0, MAX_SEND_ITEMS, MAX_QUEUE_BYTES)
}

fn pack_queue(
    items: &[usize],
    empty_bytes: usize,
    max_items: usize,
    max_bytes: usize,
) -> Result<Vec<Range<usize>>, String> {
    let items: Vec<((), usize)> = items.iter().map(|bytes| ((), *bytes)).collect();
    let mut batches = Vec::new();

    pack(&items, empty_bytes, max_items, max_bytes, |batch| {
        batches.push(batch);
    })
    .then_some(batches)
    .ok_or_else(|| "One queue message exceeds the SQS limit".to_string())
}

/// Emits each request in order. False means one input alone is too large.
fn pack<T: PartialEq>(
    items: &[(T, usize)],
    empty_bytes: usize,
    max_items: usize,
    max_bytes: usize,
    mut emit: impl FnMut(Range<usize>),
) -> bool {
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
            emit(start..index);
            start = index;
            current_bytes = empty_bytes + item_bytes;
        } else {
            current_bytes = request_bytes;
        }
        if current_bytes > max_bytes {
            return false;
        }
    }
    if start < items.len() {
        emit(start..items.len());
    }

    true
}

#[cfg(kani)]
mod proofs {
    use super::pack;

    /// For every three items and every limit: requests follow each other without a gap, and each
    /// has one owner and fits both limits. An error means one input alone is too large.
    #[kani::proof]
    #[kani::unwind(5)]
    fn packs_every_item_once_within_the_limits() {
        let items: [(u8, usize); 3] = kani::any();
        kani::assume(items.iter().all(|(_, bytes)| *bytes <= 1 << 24));
        let empty_bytes: usize = kani::any_where(|bytes| *bytes <= 1 << 24);
        let max_items: usize = kani::any_where(|items| *items >= 1);
        let max_bytes: usize = kani::any();

        let mut next = 0;
        let packed = pack(&items, empty_bytes, max_items, max_bytes, |batch| {
            assert!(batch.start == next && batch.end > next && batch.end <= items.len());
            next = batch.end;
            let mut bytes = empty_bytes + batch.end - batch.start - 1;
            for item in &items[batch.start..batch.end] {
                bytes += item.1;
                assert!(item.0 == items[batch.start].0);
            }
            assert!(batch.end - batch.start <= max_items && bytes <= max_bytes);
        });

        if packed {
            assert!(next == items.len());
        } else {
            assert!(
                items
                    .iter()
                    .any(|(_, bytes)| empty_bytes + bytes > max_bytes)
            );
        }
    }
}
