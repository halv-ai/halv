import { result } from "./records.mjs";

// A second reporter alongside spec. JUnit loses the source file on Node 22.
export default async function* reporter(events) {
  const parents = [];
  for await (const { type, data } of events) {
    if (type === "test:start") parents[data.nesting] = data.name;
    if (type !== "test:pass" && type !== "test:fail") continue;
    if (!data.file || data.details.type === "suite") continue;
    const name = [...parents.slice(0, data.nesting), data.name].join(" > ");
    const status = data.skip || data.todo ? "skip" : type === "test:pass" ? "pass" : "fail";
    yield JSON.stringify(result(data.file, name, status, data.details.duration_ms, Number(process.env.CI_ATTEMPT))) + "\n";
  }
}
