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
/// `after_prelude` is true for a terminal that goes on below the transcript of
/// an earlier program. Its pane puts the marker line of that transcript on the
/// first row, so the program starts on the second row. The pane does this and
/// not the returned bytes, because only the pane knows its own grid.
pub(super) fn answer_cursor_request(
    reader: &mut impl Read,
    after_prelude: bool,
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
    answer(if after_prelude {
        "\x1b[2;1R"
    } else {
        "\x1b[1;1R"
    });
    Vec::new()
}
