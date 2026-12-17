export interface ExperimentSearch {
  readonly query: string;
  readonly rulings: number | null;
  readonly ledger: number | null;
}

export function experimentBriefProblem(text: string, evidence?: ExperimentSearch): string | null;
export function prepareExperimentBrief(text: string, query?: string, programDir?: string): {
  prompt: string;
  evidence?: ExperimentSearch;
  summary?: string;
};
export function renderExperimentBrief(text: string, summary?: string): string;
export function recordExperimentDispatch(
  dir: string | null | undefined,
  request: { prompt: string; evidence?: ExperimentSearch },
  source: { command: string; commit: string | null; role: string },
): void;
