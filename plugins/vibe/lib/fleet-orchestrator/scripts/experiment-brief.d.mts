export interface ExperimentSearch {
  readonly query: string;
  readonly rulings: number;
  readonly ledger: number;
}

export function experimentBriefProblem(text: string, evidence?: ExperimentSearch): string | null;
export function prepareExperimentBrief(text: string, query?: string, programDir?: string): {
  prompt: string;
  evidence?: ExperimentSearch;
  summary?: string;
};
export function renderExperimentBrief(text: string, summary: string): string;
