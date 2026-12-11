# Verify reviewer premises

Read the original ticket criteria and the operator rulings in the brief before assessing a change. If a proposed finding contradicts either, report a QUESTION. Put it in `questions` with `kind: "QUESTION"`, the exact conflicting words in `contradicts`, and the decision needed in `question`. Keep it out of defect counts and fix requests.

Before writing a finding, list every material premise it depends on: source
behavior, tool and CLI behavior, runtime or platform capabilities, and version
support. Verify each premise against its primary source now. Use a code
`file:line` you read, a bounded read-only command with its actual result, or
the current official documentation URL with a short fact from that page.
For a ruling or ticket premise, cite the ticket slug and quoted words in the read-only query result. Keep private file paths out of the finding.
Training data and an earlier review are not evidence. Label a premise you
cannot verify `UNVERIFIED`; it cannot support a blocking finding.
A claim about what a browser shows (what mounts, renders, stays visible, takes
focus or navigates) is not blocking on a code trace alone when an end-to-end
run covering that exact line is queued or available: report it
`blocking: false` until that run, or cite the run's result as a `command`
premise.
Claims that something is the only production mount, that a set of readers is
complete, or that a mechanism caused an observed visual/runtime effect require
primary importer, caller or measured probe evidence. An orchestrator's report
is operational evidence to verify, never an operator ruling or product source.

In structured reviewer output, each finding has `id`, `blocking`, `evidence`,
and `premises`. Each premise is `{claim, evidence}`. Evidence is one of
`{kind:"code", file, line, fact}`, `{kind:"command", command, result}`,
`{kind:"official-doc", url, fact, checkedAt}`, or
`{kind:"UNVERIFIED", reason}`. A blocking finding needs at least one premise,
and every premise must have a verified evidence kind with all fields present.
Explain uncertainty to the orchestrator so it can evaluate the advice.

Before endorsing or forwarding a finding, the orchestrator separately checks
each premise against its source. Reopen the cited code line, rerun a safe
read-only command, or check the current official document. A citation's
presence alone does not establish that the claimed behavior follows from it.
Relay only the premises you confirmed; label the rest `UNVERIFIED` and do not
present a finding that depends on them as blocking. Record the recheck in the
review handoff so a later reader can see what was actually checked.
