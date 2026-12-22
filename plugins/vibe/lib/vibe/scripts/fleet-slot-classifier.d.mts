export function fleetSlotFor(input: {
  commands?: readonly (string | readonly string[])[];
  nativeLegs?: readonly { surface: string; packages: string[]; script: string; selection: { mode: string; specs: string[] } }[];
  pristineInputs?: boolean;
  requiresHeavy?: boolean;
  worktree?: string;
}): "medium" | "heavy";
