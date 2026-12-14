export interface ComparisonWave {
  baseline: Record<string, boolean>;
  candidate: Record<string, boolean>;
}

export const DISAGREEMENT_REPEATS: number;
export function disagreementIds(wave: ComparisonWave): string[];
export function nextComparisonIds(waves: ComparisonWave[], selected: string[], repeats?: number): string[];
export function comparisonVerdicts(waves: ComparisonWave[]): Array<{
  id: string;
  baseline: boolean | null;
  candidate: boolean | null;
  verdict: 'insufficient-evidence' | 'consistent-difference' | 'noise';
}>;
