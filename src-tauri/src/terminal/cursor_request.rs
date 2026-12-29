use std::io::Read;

const REQUEST: &[u8] = b"\x1b[6n";

/// Answers the cursor request that opens each ConPTY output, and returns the
/// bytes to show before the rest of `reader`.
///
/// ConPTY does not start the program until it gets this answer, and a pane can
/// be absent or can replay the scrollback at that time. The request is not in
/// the returned bytes, so a pane that attaches later cannot answer it again
/// and type into the program.
///
/// `after_prelude` is the number of rows of a terminal whose pane already
/// shows the transcript of an earlier program and a marker line below it. Only
/// the pane knows where its cursor is. The returned bytes thus scroll the
/// transcript away until the marker is the first row, and the program starts on
/// the second row.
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
    let Some(rows) = after_prelude else {
        answer("\x1b[1;1R");
        return Vec::new();
    };
    answer("\x1b[2;1R");
    let mut scroll = b"\r\n".repeat(usize::from(rows.saturating_sub(2)));
    scroll.extend_from_slice(b"\x1b[2;1H");
    scroll
}
