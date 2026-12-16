export type CommandDuration = { minutes: number | null; seconds: string };

// The time of a command. A finished command keeps its decimals below one
// minute. A clock that still moves shows whole seconds.
export function commandDuration(
  milliseconds: number,
  running = false,
): CommandDuration {
  const seconds = Math.max(0, milliseconds) / 1000;
  // 59.996 s would print as "60.00".
  if (seconds < (running ? 60 : 59.995)) {
    return {
      minutes: null,
      seconds: running ? String(Math.floor(seconds)) : seconds.toFixed(2),
    };
  }
  const whole = running ? Math.floor(seconds) : Math.round(seconds);
  return {
    minutes: Math.floor(whole / 60),
    seconds: String(whole % 60).padStart(2, "0"),
  };
}
