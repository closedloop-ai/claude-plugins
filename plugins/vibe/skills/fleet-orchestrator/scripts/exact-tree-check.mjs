#!/usr/bin/env node
// Usage: exact-tree-check.mjs request --worktree <session worktree> --witness <validationWitness JSON>
//        exact-tree-check.mjs main-sync (--request <file> | --request-base64 <text>)
// `request` runs in the session worktree: it reads the recipe main-sync readiness stored for that witness (the private
// `vibe-main-sync.json` in the worktree's git dir), refuses unless the canonical recipe witness check passes, and prints
// the base64 request for `main-sync`. It writes nothing.
// `main-sync` runs on the heavy host inside a proof worktree checked out at a proof ref of the exact committed merge, through
//   fleet.sh <orchDir> remote slot heavy <owner> <proof worktree> --shipped-plugin-script fleet-orchestrator/scripts/exact-tree-check.mjs main-sync --request-base64 <text>
// It refuses before running anything when the proof worktree's HEAD or tree differs from the witness, runs each command
// under main-sync's own per-command preamble, and prints one `EXACT-TREE-REPORT <json>` line. The
// owned `vibe-sessions.mjs main-sync-record-remote` action launches the fleet transport and captures it directly.
// The logic lives in the main-sync bundle (tools/vibe-workers/src/main-sync-exact-tree.ts); this is its command line.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { isEntryPoint } from '../../../shared/plugin-roots.mjs';
import { exactTreeLeadProvider, exactTreeReport, exactTreeRequest, gitLines, prepareExactTreeCloudInputs, pristineInputReport, reportLine, requestArgument } from '../../vibe/scripts/dist/main-sync.mjs';
import { parseLeadBinding, useLeadBinding } from '../../../lib/vibe/scripts/provider.mjs';
import { redactSecrets } from '../../../lib/vibe/scripts/cloud-redaction.mjs';

if (isEntryPoint(import.meta.url)) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { request: { type: 'string' }, 'request-base64': { type: 'string' },
      worktree: { type: 'string' }, witness: { type: 'string' } } });
    const usage = 'usage: exact-tree-check.mjs request --worktree <dir> --witness <json> | main-sync (--request <file> | --request-base64 <text>)';
    const command = positionals.join(' ');
    if (command === 'request' && values.worktree && values.witness && !values.request && !values['request-base64']) {
      console.log(requestArgument(exactTreeRequest(gitLines(values.worktree, ['rev-parse', '--absolute-git-dir'])[0], JSON.parse(values.witness))));
    } else if (command === 'main-sync-inputs' && values['request-base64'] && !values.worktree && !values.witness && !values.request) {
      const { request, leadProvider } = JSON.parse(Buffer.from(values['request-base64'], 'base64').toString('utf8'));
      useLeadBinding(parseLeadBinding(JSON.stringify(leadProvider)));
      console.log(`PRISTINE-INPUT-REPORT ${JSON.stringify(pristineInputReport(process.cwd(), request))}`);
    } else if (['main-sync', 'main-sync-artifact', 'main-sync-cloud-inputs'].includes(command) && !values.worktree && !values.witness && Boolean(values.request) !== Boolean(values['request-base64'])) {
      const text = values.request ? readFileSync(values.request, 'utf8') : Buffer.from(values['request-base64'], 'base64').toString('utf8');
      const request = JSON.parse(text);
      const binding = exactTreeLeadProvider(request);
      if (binding) useLeadBinding(parseLeadBinding(JSON.stringify(binding)));
      if (command === 'main-sync-cloud-inputs') prepareExactTreeCloudInputs(request, process.cwd());
      else if (command === 'main-sync') console.log(reportLine(exactTreeReport(request, { dir: process.cwd() })));
      else {
        const report = exactTreeReport(request, { dir: process.cwd() });
        const failure = report.validation.commands.find(row => row.exitCode !== 0);
        report.validation.commands = report.validation.commands.map(row => {
          const logText = redactSecrets(row.logText).slice(-2000);
          return { ...row, logText, sha256: createHash('sha256').update(logText).digest('hex') };
        });
        writeFileSync('vibe-main-sync-report.json', JSON.stringify(report), { mode: 0o600, flag: 'wx' });
        console.log('main-sync report saved for the exact validation witness');
        if (failure) {
          // One line, so the run log and every caller keep the command and its output together. The cloud report keeps
          // 400 characters, so a long command gives way to the output.
          const tail = redactSecrets(failure.logText).split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-6).join(' | ').slice(-220);
          const command = failure.argv.join(' ');
          throw new Error(`main-sync check failed with exit ${failure.exitCode}: ${command.length > 100 ? `${command.slice(0, 99)}…` : command}${tail ? `. Last output: ${tail}` : ''}`);
        }
      }
    } else {
      throw new Error(usage);
    }
  } catch (error) {
    process.stderr.write(`exact-tree-check: ${error.message}\n${error.markedFiles ? `${error.markedFiles}\n` : ''}`);
    process.exitCode = 1;
  }
}
