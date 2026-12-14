import { readFileSync } from "node:fs";
import path from "node:path";
import { markdownTextBlocks } from "../../vibe/scripts/markdown-blocks.mjs";
import { recordedOperatorName } from "../../vibe/scripts/session-record.mjs";
import { parseRulingRecords, selectUnreadRulings, unclassifiedRulingLine } from "./ruling-records.mjs";

const ITEM_MARKER = /^\s*(?:(?:[-+*]|\d{1,9}[.)])\s+)?(?:\[[ xX]\]\s+)?/;
const EXPERIMENT_LABEL = /^\s*Experiment\s*:/im;
const EXPERIMENT_TITLE = /^Experiment$/i;
const EXPERIMENT_WORD = /\bexperiments?\b/i;
const TEST_OBJECT = /\b(?:tests?|checks?|modules?|parsers?|fixtures?|analys(?:is|es)|documentation)\b/i;
const REFERENCE_WORDS = String.raw`for|of|about|against|covering|in|on|with|without|using|from|to|by|under|that|which|whose`;
const ADJUNCT = new RegExp(String.raw`\s*\b(?:${REFERENCE_WORDS}|before|after|once|when|while|until|unless|then|not|rather|instead)\b\s+`, "i");
const OPEN_REFERENCE = new RegExp(String.raw`\b(?:${REFERENCE_WORDS})$`, "i");
const NO_OBJECT = /^\s*(?:(?:neither|none|no|zero)\b|0(?=\s|$))/i;
const MANNER_WORDS = String.raw`(?:in\s+(?:parallel|series|sequence)|one\s+at\s+a\s+time|together|separately|concurrently|sequentially|serially)`;
const NUMBER_WORD = String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion|dozen)`;
const POSITIVE_COUNT = String.raw`(?:${NUMBER_WORD}(?:[-\s]+(?:and\s+)?${NUMBER_WORD})*|[1-9]\d*)`;
const POSITIVE_QUANTITY = String.raw`all|any|both|each|either|every|few|many|multiple|several|some`;
const QUANTITY_PREFIX = String.raw`^\s*(?:(?:exactly|at\s+least|at\s+most|just|only)\s+)?`;
const QUANTIFIED_OBJECT = String.raw`(?:(?:the|these|those)\s+)?(?:${POSITIVE_QUANTITY}|${POSITIVE_COUNT})`;
const AFFIRMATIVE_OBJECT = new RegExp(String.raw`${QUANTITY_PREFIX}(?:a|an|another|${QUANTIFIED_OBJECT})\b`, "i");
const COUNTED_OBJECT = new RegExp(String.raw`${QUANTITY_PREFIX}${QUANTIFIED_OBJECT}\b`, "i");
const LIST_QUANTITY = String.raw`(?:${POSITIVE_QUANTITY}|neither|none|no|zero|0|${POSITIVE_COUNT})`;
const COUNTED_INTRO = String.raw`(?:${LIST_QUANTITY}(?:\s+of\s+)?\s*)?(?:(?:the|these|those)\s+)?(?:${LIST_QUANTITY}\s+)?(?:following\s+(?:${LIST_QUANTITY}\s+)?)?(?:following|tasks?|steps?|items?|actions?|things?)?`;
const LIST_INTRO = new RegExp(String.raw`^(?:${COUNTED_INTRO}|${MANNER_WORDS}|in\s+(?:this|the\s+following)\s+order)$`, "i");
const RUN_MANNER = new RegExp(String.raw`^\s*${MANNER_WORDS}(?:[,\s]+|$)`, "i");
const GROUP_MARK = /[(){}\[\]]/g;
const OBJECT_BOUNDARY = /(?:,\s+|\s+)(?:(and|or|nor)|(before|after|once|when|while|until|unless))\s+|,(?=\s|$)/gi;
const ACTION = /\b(?:(?<prohibited>do\s+not|don['’]t|never)\s+)?(?:(?<launch>run|launch|start|conduct|repeat|rerun|execute)|do|document|write\s+up|describe|record|review|inspect|prepare|report|summari[sz]e|analy[sz]e|explain|check|verify|test)\b/gi;
const ACTION_MODIFIERS = String.raw`(?:(?:please|also|first|second|third|next|then|finally|lastly|afterwards?|subsequently|${MANNER_WORDS})[,\s]+)*`;
const DIRECTIVE_PREFIX = new RegExp(String.raw`(?:^|\n)\s*(?:(?:task|assignment|objective):\s*)?${ACTION_MODIFIERS}$`, "i");
const DIRECTIVE_JOIN = new RegExp(String.raw`(?:,\s*|\b(?:and|then|but)\s+)${ACTION_MODIFIERS}$`, "i");
const SHARED_OBJECT = new RegExp(String.raw`^\s*(?:,\s*)?(?:and\s+)?${ACTION_MODIFIERS}$`, "i");
const SEQUENTIAL_OBJECT = /(?:\s+and)?(?:\s*,\s*|\s+)(?:then\s+|(?:after\s+(?:that|this)|afterwards?|subsequently)\s*,\s*)/gi;
const NUMBERED_MARKER = String.raw`\(\d{1,9}\)\s+`;
const NUMBERED_TASK = String.raw`(?:^|[\s,:;])${NUMBERED_MARKER}`;
const NUMBERED_OBJECT = new RegExp(NUMBERED_TASK, "g");
// Ignore the work-item token in the route before classifying the instruction.
const VIBE_ROUTE = /^\$vibe\b(?:[ \t]+(?:resume|[A-Z][A-Z0-9]*-\d+|#\d+))?[ \t]*[.:]?[ \t]*/i;
// Punctuation inside an inline numbered list separates items without ending the governing action.
const CLAUSE_BOUNDARY = new RegExp(String.raw`(?:[;!?]|\.(?=\s|$))(?!\s*${NUMBERED_MARKER})`, "g");
const SEARCH = /^\s*(?:[-+*]\s+)?Rulings and ledger searched\s*:/i;
const UNCLASSIFIED = /^UNCLASSIFIED rulings\.md:\d+ /;
const SEARCH_SOURCES = Object.freeze({ rulings: "rulings.md", ledger: "experiments.md" });
const checkedSearches = new WeakSet();

function changeGroupDepth(depth, delimiter) {
  return "([{".includes(delimiter) ? depth + 1 : Math.max(0, depth - 1);
}

/** Grouped qualifiers keep their punctuation, conjunctions, and directive-like text together. */
function* topLevelMatches(text, pattern) {
  const delimiters = text.matchAll(GROUP_MARK);
  let delimiter = delimiters.next();
  let depth = 0;
  for (const match of text.matchAll(pattern)) {
    while (!delimiter.done && delimiter.value.index < match.index) {
      depth = changeGroupDepth(depth, delimiter.value[0]);
      delimiter = delimiters.next();
    }
    if (depth === 0) yield match;
  }
}

function splitTopLevel(text, pattern) {
  const parts = [];
  let start = 0;
  for (const match of topLevelMatches(text, pattern)) {
    parts.push(text.slice(start, match.index));
    start = match.index + match[0].length;
  }
  parts.push(text.slice(start));
  return parts;
}

/** Keep connective words for the object classifier and stop at top-level timing clauses. */
function coordinatedObjectParts(object) {
  const parts = [];
  let start = 0;
  for (const match of topLevelMatches(object, OBJECT_BOUNDARY)) {
    const [, conjunction, timing] = match;
    const part = object.slice(start, match.index);
    if (timing) return [...parts, part];
    parts.push(part, conjunction ?? ",");
    start = match.index + match[0].length;
  }
  parts.push(object.slice(start));
  return parts;
}

const TEST_PAIR = { both: "and", either: "or", neither: "nor" };

/** Consume consecutive complete qualifiers before looking for a relation outside them. */
function followingGroups(text) {
  let remaining = text.trimStart();
  while (/^[([{]/.test(remaining)) {
    let depth = 0;
    let end;
    for (const mark of remaining.matchAll(GROUP_MARK)) {
      depth = changeGroupDepth(depth, mark[0]);
      if (depth === 0) {
        end = mark.index + 1;
        break;
      }
    }
    if (end === undefined) return null;
    remaining = remaining.slice(end).trimStart();
  }
  return remaining.replace(RUN_MANNER, "");
}

function testQualifier(phrase, experimentAt = phrase.length) {
  const test = TEST_OBJECT.exec(phrase.slice(0, experimentAt));
  if (!test) return null;
  const start = test.index + test[0].length;
  const suffix = phrase.slice(start);
  const grouped = /^\s*[([{]/.test(suffix);
  const outsideGroup = grouped ? followingGroups(suffix) : null;
  const reference = outsideGroup ?? phrase.slice(start, experimentAt).replace(RUN_MANNER, "");
  const relation = ADJUNCT.exec(reference);
  if (!relation && !grouped) return null;
  const opening = relation && /^(both|either|neither)\b/i.exec(reference.slice(relation.index + relation[0].length));
  return { closedGroup: outsideGroup !== null && !relation,
    conjunction: opening ? TEST_PAIR[opening[1].toLowerCase()] : null };
}

/** An experiment can be the object of an action or a reference in a test request. */
function runsExperimentObject(phrase) {
  const object = phrase.replace(RUN_MANNER, "");
  if (ADJUNCT.exec(object)?.index === 0) return false;
  let excluded = false;
  let testReference = false;
  let referencedExperiment = false;
  let pendingTestConjunction = null;
  let closedGroupedTest = false;
  const pairedLaunch = /^\s*both\b/i.test(object);
  const parts = coordinatedObjectParts(object);
  const outerPairJoin = pairedLaunch ? parts.findLastIndex((part, index) => index % 2 === 1 && /^and$/i.test(part)) : -1;
  for (let index = 0; index < parts.length; index += 2) {
    const phrase = parts[index];
    const conjunction = parts[index - 1]?.toLowerCase();
    // A paired launch or an exclusion can end at the next independently quantified object.
    const insideTestPair = conjunction === pendingTestConjunction
      && !(index - 1 === outerPairJoin && COUNTED_OBJECT.test(phrase));
    if (conjunction === pendingTestConjunction) pendingTestConjunction = null;
    const separateObject = pairedLaunch || (excluded && !referencedExperiment);
    const followsClosedTest = closedGroupedTest && (conjunction === "and" || conjunction === ",");
    const followsSeparateObject = conjunction === "and" && separateObject && !insideTestPair && AFFIRMATIVE_OBJECT.test(phrase);
    if (followsClosedTest || followsSeparateObject) {
      excluded = false;
      testReference = false;
      referencedExperiment = false;
    }
    excluded ||= NO_OBJECT.test(phrase);
    const experiment = EXPERIMENT_WORD.exec(phrase);
    const qualifier = testQualifier(phrase, experiment?.index);
    closedGroupedTest = qualifier?.closedGroup === true;
    testReference ||= qualifier !== null;
    if (qualifier?.conjunction) pendingTestConjunction = qualifier.conjunction;
    if (!experiment) continue;
    referencedExperiment ||= testReference;
    if (excluded || testReference) continue;
    const following = phrase.slice(experiment.index + experiment[0].length).split(ADJUNCT, 1)[0].split(/[,(:]/, 1)[0];
    if (!TEST_OBJECT.test(following)) return true;
  }
  return false;
}

/** Pair each directive with its own object or an object shared by coordinated verbs. */
function governedActions(clause) {
  const actions = [...topLevelMatches(clause, ACTION)].flatMap(action => {
    const prefix = clause.slice(0, action.index);
    const join = DIRECTIVE_JOIN.exec(prefix);
    return join || DIRECTIVE_PREFIX.test(prefix) ? [{ action, start: join?.index ?? action.index }] : [];
  });
  const objectOf = index => {
    const { action } = actions[index];
    return clause.slice(action.index + action[0].length, actions[index + 1]?.start);
  };
  return actions.map(({ action }, index) => {
    let owner = index;
    let object = objectOf(owner);
    // Without an intervening object, a coordinator joins verbs sharing the following object.
    while (actions[owner + 1] && !actions[owner + 1].action.groups.prohibited && SHARED_OBJECT.test(object)) {
      object = objectOf(++owner);
    }
    return { index: action.index, launch: Boolean(action.groups.launch), prohibited: Boolean(action.groups.prohibited),
      object, reachesEnd: owner === actions.length - 1 };
  });
}

/** Explicit and inherited actions use the same object and sequence rules. */
function objectLaunchesExperiment(object) {
  return splitTopLevel(object, SEQUENTIAL_OBJECT).some(runsExperimentObject);
}

function launchesExperiment(actions) {
  return actions.some(({ launch, prohibited, object }) =>
    launch && !prohibited && objectLaunchesExperiment(object));
}

function listScope(actions) {
  const inherited = actions.find(action => action.launch);
  const object = inherited?.object.replace(/:\s*$/, "").trim() ?? "";
  return { prohibited: actions.some(action => action.prohibited) || NO_OBJECT.test(object), launch: Boolean(inherited),
    headingLaunch: Boolean(inherited), object: OPEN_REFERENCE.test(object) ? object : "" };
}

/** An unclaimed object takes the list's verb. A first verb can supply it to later bare items. */
function inheritedItemLaunchesExperiment(scope, item) {
  const firstBoundary = topLevelMatches(item, CLAUSE_BOUNDARY).next().value;
  const firstClause = item.slice(0, firstBoundary?.index);
  const first = governedActions(firstClause)[0];
  const unclaimed = firstClause.slice(0, first?.index);
  if (first && DIRECTIVE_PREFIX.test(unclaimed)) {
    if (!scope.headingLaunch) scope.launch = first.launch && !first.prohibited;
    return false;
  }
  return scope.launch && objectLaunchesExperiment(`${scope.object} ${unclaimed}`);
}

/** A list heading governs all of its items. An item with its own verb keeps its own object. */
function numberedTasksLaunchExperiment(header, items) {
  const headingActions = governedActions(header);
  if (launchesExperiment(headingActions)) return true;
  const headingVerbs = /[;.!?]\s*$/.test(header) ? [] : headingActions.filter(action => action.reachesEnd);
  const scope = listScope(headingVerbs);
  return !scope.prohibited && items.some(item => experimentDirective(item) || inheritedItemLaunchesExperiment(scope, item));
}

/** An intermediate sentence inside a numbered item belongs to the same list. */
function directiveClauses(content) {
  const numberMarkers = [...topLevelMatches(content, NUMBERED_OBJECT)];
  const lastMarker = numberMarkers.at(-1)?.index ?? -1;
  const clauses = [];
  let start = 0;
  for (const punctuation of topLevelMatches(content, CLAUSE_BOUNDARY)) {
    const contentBefore = content.slice(start, punctuation.index);
    if (punctuation.index < lastMarker && !topLevelMatches(contentBefore, NUMBERED_OBJECT).next().done) continue;
    clauses.push(contentBefore);
    start = punctuation.index + punctuation[0].length;
  }
  clauses.push(content.slice(start));
  return clauses;
}

function experimentDirective(content) {
  return directiveClauses(content).some(clause => {
    if (EXPERIMENT_LABEL.test(clause)) return true;
    const [header, ...items] = splitTopLevel(clause, NUMBERED_OBJECT);
    const hasList = items.length > 1 || (items.length === 1 && (!header.trim() || /:\s*$/.test(header)));
    return hasList ? numberedTasksLaunchExperiment(header, items) : launchesExperiment(governedActions(clause));
  });
}

function markdownHeadingScope(previous, listLine, sourceLines) {
  if (!previous || sourceLines.slice(previous.endLine, listLine).some(line => line.trim())) return null;
  const finalInstruction = directiveClauses(previous.directive).findLast(clause => clause.trim());
  const actions = governedActions(finalInstruction ?? "").filter(action => action.reachesEnd);
  if (!/:\s*$/.test(previous.directive) && !actions.some(action => LIST_INTRO.test(action.object.trim()))) return null;
  return listScope(actions);
}

/** Keep a visible heading's action and prohibition with its own Markdown list only. */
function markdownLaunchesExperiment(blocks, sourceLines) {
  const scopes = new Map();
  const previousBlocks = new Map();
  const seenItems = new Set();
  for (const block of blocks) {
    let owner = null;
    let scope = listScope([]);
    for (const list of block.lists) {
      if (scope.prohibited) break;
      if (!scopes.has(list.id)) {
        const heading = markdownHeadingScope(previousBlocks.get(owner), list.line, sourceLines);
        scopes.set(list.id, heading ?? { ...scope });
        previousBlocks.delete(owner);
      }
      scope = scopes.get(list.id);
      owner = list.item;
    }
    if (scope.prohibited) continue;
    if ((block.heading && block.lines.some(line => EXPERIMENT_TITLE.test(line)))
      || experimentDirective(block.directive)) return true;
    if (owner !== null && !seenItems.has(owner) && inheritedItemLaunchesExperiment(scope, block.directive)) return true;
    seenItems.add(owner);
    previousBlocks.set(owner, block);
  }
  return false;
}

/** Prose detects older experiment requests; only a search performed by the dispatcher authorizes one. */
export function experimentBriefProblem(text, evidence) {
  if (checkedSearches.has(evidence)) return null;
  const source = String(text ?? "");
  const blocks = markdownTextBlocks(source, { includeListContext: true }).map(block => {
    const lines = block.text.split("\n").map(line => line.replace(ITEM_MARKER, "").trim());
    const directiveLines = [lines[0].replace(VIBE_ROUTE, ""), ...lines.slice(1)];
    return { ...block, lines, directive: directiveLines.join("\n") };
  });
  if (!markdownLaunchesExperiment(blocks, source.split(/\r?\n/))) return null;
  return "An experiment brief needs one completed search for each source before launch. Use the explicit --experiment <search phrase> dispatch option.";
}

/** Search the current program's actual records and render the only search summary delivered to the writer. */
export function prepareExperimentBrief(text, query, programDir) {
  if (query === undefined) return { prompt: text };
  const keyword = query.trim().toLowerCase();
  if (!keyword || /[\r\n]/.test(query)) throw new Error("--experiment needs a nonempty search phrase on one line");
  if (!programDir) throw new Error("Experiment dispatch needs its fleet program directory");
  const read = (filename) => {
    try { return readFileSync(path.join(programDir, filename), "utf8"); }
    catch (error) { throw new Error(`Experiment search could not read ${filename} (${error.code ?? "read failed"})`, { cause: error }); }
  };
  const matches = (line) => line.toLowerCase().includes(keyword);
  const { records, unread } = parseRulingRecords(read(SEARCH_SOURCES.rulings), { operator: recordedOperatorName(process.cwd()) });
  const candidates = selectUnreadRulings(SEARCH_SOURCES.rulings, unread, matches);
  const rulings = records.filter(({ decision }) => matches(decision)).length;
  const ledger = markdownTextBlocks(read(SEARCH_SOURCES.ledger)).flatMap(({ text }) => text.split("\n")).filter(matches).length;
  const evidence = Object.freeze({ query: query.trim(), rulings, ledger,
    ...(candidates.matches.length && { unclassified: candidates.matches }) });
  checkedSearches.add(evidence);
  const format = (count) => `${count} ${count === 1 ? "match" : "matches"}`;
  const rulingSummary = unread.length ? `rulings partial: ${format(rulings)}`
    : `rulings completed: ${format(rulings)}`;
  const coverage = [rulingSummary, candidates.warning, `ledger completed: ${format(ledger)}`].filter(Boolean);
  const summary = [`Rulings and ledger searched: ${coverage.join("; ")}`,
    ...candidates.matches.map((entry) => unclassifiedRulingLine(entry).replace(/\n\s*/g, " "))].join("\n");
  return { prompt: renderExperimentBrief(text, summary), evidence, summary };
}

/** Replace any handwritten count line with the dispatcher's computed summary. */
export function renderExperimentBrief(text, summary) {
  const brief = text.split(/\r?\n/).filter(line => !SEARCH.test(line) && !UNCLASSIFIED.test(line)).join("\n").trimEnd();
  return [brief, summary].filter(Boolean).join("\n\n") + "\n";
}
