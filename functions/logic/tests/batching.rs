use cheapkb_logic::{pack_embed_messages, pack_send_batches};

/// Bedrock refusing a message adds `,"throttles":5` to it, and it must still fit SQS.
#[test]
fn a_full_message_can_be_sent_again() {
    let messages = |chunks: &[usize]| pack_embed_messages(chunks, 69).map(|groups| groups.len());

    assert_eq!(messages(&[122_800, 121_866]), Ok(1));
    assert_eq!(messages(&[122_800, 121_867]), Ok(2));
    assert!(pack_send_batches(&[244_736 + 14]).is_ok());
}
