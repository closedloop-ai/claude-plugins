declare module "*pre-pr-lanes-failures.mjs" {
  interface LaneFailure {
    id: string;
    assertion: string;
  }

  export function compareLaneFailures(branch: LaneFailure[], main: LaneFailure[]):
    | { classification: "main-preexisting"; failures: LaneFailure[] }
    | { classification: "unverified" | "session-caused"; reason: string };

  export function matchesRecordedMainFailures(actual: LaneFailure[], recorded: LaneFailure[] | undefined): boolean;
  export function laneFailures(output: string, root?: string): LaneFailure[];
  export function sharedMainFailures(input: { branch: LaneFailure[]; main: LaneFailure[] }): LaneFailure[];
}
