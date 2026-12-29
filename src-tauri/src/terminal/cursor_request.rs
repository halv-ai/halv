use std::io::Read;

const REQUEST: &[u8] = b"\x1b[6n";
const ANSWER: &str = "\x1b[1;1R";

/// Answers the cursor request that opens each ConPTY output, and returns the
/// bytes to show before the rest of `reader`.
///
/// ConPTY does not start the program until it gets this answer, and a pane can
/// be absent or can replay the scrollback at that time. The request is not in
/// the returned bytes, so a pane that attaches later cannot answer it again
/// and type into the program.
///
/// `after_prelude` is the number of rows of a terminal whose pane already
/// shows the transcript of an earlier program. The answer says that the cursor
/// is at the top, so the transcript must first move into the scrollback.
pub(super) fn answer_cursor_request(
    reader: &mut impl Read,
    after_prelude: Option<u16>,
    answer: impl FnOnce(&str),
) -> Vec<u8> {
    let mut start = Vec::with_capacity(REQUEST.len());
    while start.len() < REQUEST.len() {
        let mut byte = [0_u8];
        // The caller reads again, and handles the end or the error there.
        if !matches!(reader.read(&mut byte), Ok(1)) {
            return start;
        }
        start.push(byte[0]);
        if !REQUEST.starts_with(&start) {
            return start;
        }
    }
    answer(ANSWER);
    match after_prelude {
        Some(rows) => {
            let mut blank = b"\r\n".repeat(usize::from(rows.saturating_sub(1)));
            blank.extend_from_slice(b"\x1b[H");
            blank
        }
        None => Vec::new(),
    }
}
