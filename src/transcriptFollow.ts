// The transcript follows the newest content until the reader moves away.
// These rules are pure, so a test can check them without a browser.

// Inside this distance the reader is at the end of the transcript.
export const TRANSCRIPT_END_SLACK_PX = 96;

// Find in task sends this from a match after it puts the match in view.
export const TASK_FIND_MOVED_EVENT = "halv:task-find-moved";

export type TranscriptGeometry = {
  top: number;
  scrollHeight: number;
  clientHeight: number;
};

export function distanceFromTranscriptEnd(geometry: TranscriptGeometry) {
  return geometry.scrollHeight - geometry.top - geometry.clientHeight;
}

// Whether shorter content moved the position up, with the end still in view.
export function shrankToTranscriptEnd(
  previous: TranscriptGeometry,
  current: TranscriptGeometry,
) {
  return (
    current.scrollHeight < previous.scrollHeight &&
    current.top < previous.top &&
    distanceFromTranscriptEnd(current) <= 1
  );
}

// A shorter transcript can also move the view up without input from the reader.
export function movedUpInTranscript(previous: TranscriptGeometry, current: TranscriptGeometry) {
  return current.top < previous.top && current.scrollHeight >= previous.scrollHeight;
}

// Whether the transcript still follows the end after a scroll event.
export function nextTranscriptFollow(input: {
  following: boolean;
  previous: TranscriptGeometry;
  current: TranscriptGeometry;
  streaming: boolean;
  // Whether the reader can have made this move: a wheel, touch, key or
  // scrollbar input came with it, or the page did not change just before.
  // A page that changes moves the place on its own (a viewport that grows,
  // a row that is replaced), and that move must not end the follow.
  byReader?: boolean;
}) {
  const { following, previous, current, streaming, byReader = true } = input;
  const distance = distanceFromTranscriptEnd(current);
  if (distance <= 1) return true;
  if (byReader && movedUpInTranscript(previous, current)) {
    // The next delta scrolls to the end. If a short move up kept the follow
    // on, a reader with a slow wheel could not leave the end.
    return !streaming && distance < TRANSCRIPT_END_SLACK_PX;
  }
  // New content, or a smooth scroll on its way to the end, leaves a gap that
  // the reader did not ask for.
  return following || distance < TRANSCRIPT_END_SLACK_PX;
}

export function showTranscriptJump(input: {
  following: boolean;
  current: TranscriptGeometry;
}) {
  return (
    !input.following &&
    distanceFromTranscriptEnd(input.current) >= TRANSCRIPT_END_SLACK_PX
  );
}
