import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DISAGREEMENT_REPEATS = 2;

/** Compare only paired, available pass/fail results from the first wave. */
export function disagreementIds({ baseline, candidate }) {
  return Object.keys(baseline).filter((id) => typeof baseline[id] === 'boolean' &&
    typeof candidate[id] === 'boolean' && baseline[id] !== candidate[id]).sort();
}

/** Schedule one whole pass, then two passes over first-wave disagreements unless full repeats were requested. */
export function nextComparisonIds(waves, selected, repeats) {
  if (!waves.length) return selected;
  if (repeats !== undefined) return waves.length < repeats ? selected : [];
  return waves.length <= DISAGREEMENT_REPEATS ? disagreementIds(waves[0]) : [];
}

/** A difference is consistent when every pair repeats its original direction. */
export function comparisonVerdicts(waves) {
  const [first] = waves;
  const ids = [...new Set(waves.flatMap(disagreementIds))].sort();
  return ids.map((id) => {
    const { baseline, candidate } = first;
    const complete = waves.length >= 2 && waves.every((wave) =>
      typeof wave.baseline[id] === 'boolean' && typeof wave.candidate[id] === 'boolean');
    const consistent = baseline[id] !== candidate[id] && waves.every((wave) =>
      wave.baseline[id] === baseline[id] && wave.candidate[id] === candidate[id]);
    return { id, baseline: baseline[id] ?? null, candidate: candidate[id] ?? null,
      verdict: !complete ? 'insufficient-evidence' : consistent ? 'consistent-difference' : 'noise' };
  });
}

// The Python runner uses the same selection and verdict functions as vibe-bench.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { waves, selected, repeats } = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify({ next: nextComparisonIds(waves, selected, repeats),
    verdicts: comparisonVerdicts(waves) }));
}
