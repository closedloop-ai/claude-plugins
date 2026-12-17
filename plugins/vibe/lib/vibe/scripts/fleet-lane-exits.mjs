/** Fleet's pre-start refusal statuses, mirrored by the shell payload wrapper. */
export const FLEET_REFUSALS = new Map([
  [4, "the machine's load or memory is over an admission threshold (load-check.sh)"],
  [74, "the remote shipment failed to unpack or install"],
  [75, "admission refused: the same work already holds a slot, or the slot wait deadline passed"],
  [78, "placement or admission refused: heavy work is barred on this machine, containerized E2E disk admission refused, the remote vibe plugin is missing, the remote HEAD differs, or a workflow job replay could not start its job (its CLOUD_WORKFLOW_NOT_RUN line says why)"],
  [79, "the capture guard refused a repeated main baseline or an over-budget capture"],
]);
