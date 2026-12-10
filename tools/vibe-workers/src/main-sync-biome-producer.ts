import ts from "typescript";
import { MainSyncError } from "./main-sync-contracts.js";

export const BIOME_PRODUCER = "lint-staged.config.js";
export const BIOME_PRODUCER_HELPER = "scripts/exec-git.ts";

const RENDERER = "noScanBiomeConfig";
// The renderer uses the built-in Error. A named `then` export would run during dynamic import.
const RESERVED_BINDINGS = new Set(["Error", "then"]);
const IMPORTS: Readonly<Record<string, readonly string[]>> = {
  [BIOME_PRODUCER]: ["node:fs", "node:path", `./${BIOME_PRODUCER_HELPER}`],
  [BIOME_PRODUCER_HELPER]: ["node:child_process"],
};

/** Check the committed module's import-time behavior and the callable pure export independently of its revision. */
export function verifyBiomeProducerModule(file: string, bytes: Buffer) {
  const source = ts.createSourceFile(file, bytes.toString("utf8"), ts.ScriptTarget.Latest, true);
  const scalarNames = new Set<string>();
  const pureNames = new Set<string>();
  let hasPath = false;
  let renderer: ts.FunctionLikeDeclaration | undefined;
  const fail = () => new MainSyncError(`Canonical generated-input producer is not a reviewed import-safe, pure interface: ${file}`, "NEEDS_CHANGE");

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (!ts.isStringLiteral(statement.moduleSpecifier) || !IMPORTS[file]?.includes(statement.moduleSpecifier.text) || statement.attributes) throw fail();
      const clause = statement.importClause;
      const named = clause?.namedBindings;
      const names = named ? ts.isNamespaceImport(named) ? [named.name] : named.elements.map(item => item.name) : [];
      if ([clause?.name, ...names].some(name => name && RESERVED_BINDINGS.has(name.text))) throw fail();
      if (statement.moduleSpecifier.text === "node:path" && statement.importClause?.name?.text === "path") hasPath = true;
      continue;
    }
    if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.body) {
      if (statement.name && RESERVED_BINDINGS.has(statement.name.text)) throw fail();
      if (statement.name?.text === RENDERER) renderer = statement;
      continue;
    }
    if (ts.isExportAssignment(statement) && !statement.isExportEquals && inert(statement.expression, scalarNames, hasPath)) continue;
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) throw fail();
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || RESERVED_BINDINGS.has(name.text) || !initializer || !inert(initializer, scalarNames, hasPath)) throw fail();
      if (scalar(initializer, scalarNames, hasPath)) scalarNames.add(name.text);
      if (ts.isRegularExpressionLiteral(initializer) || scalarNames.has(name.text)) pureNames.add(name.text);
      if (name.text === RENDERER && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) renderer = initializer;
    }
  }
  if (file === BIOME_PRODUCER && (!renderer || !pureFunction(renderer, pureNames))) throw fail();
}

/** Values whose coercion cannot run repository code during module initialization. */
function scalar(node: ts.Expression, names: ReadonlySet<string>, hasPath: boolean): boolean {
  if (ts.isIdentifier(node)) return names.has(node.text);
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (ts.isBinaryExpression(node)) return node.operatorToken.kind === ts.SyntaxKind.AsteriskToken && scalar(node.left, names, hasPath) && scalar(node.right, names, hasPath);
  if (ts.isTemplateExpression(node)) return node.templateSpans.every(({ expression }) => scalar(expression, names, hasPath));
  if (ts.isPropertyAccessExpression(node)) {
    return (ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword && node.expression.name.text === "meta" && node.name.text === "dirname")
      || (hasPath && ts.isIdentifier(node.expression) && node.expression.text === "path" && node.name.text === "sep");
  }
  return hasPath && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === "path" && node.expression.name.text === "join" && node.arguments.every(arg => scalar(arg, names, hasPath));
}

/** Declarations can retain the real hook callbacks, but importing the module cannot call them. */
function inert(node: ts.Expression, names: ReadonlySet<string>, hasPath: boolean): boolean {
  if (scalar(node, names, hasPath) || ts.isRegularExpressionLiteral(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true;
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(item => inert(item, names, hasPath));
  return ts.isObjectLiteralExpression(node) && node.properties.every(property => ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name)
    && inert(property.initializer, names, hasPath));
}

function pureFunction(fn: ts.FunctionLikeDeclaration, bindings: ReadonlySet<string>): boolean {
  const scope = new Set(bindings);
  if (fn.modifiers?.some(modifier => modifier.kind !== ts.SyntaxKind.ExportKeyword) || ("asteriskToken" in fn && fn.asteriskToken)) return false;
  for (const param of fn.parameters) {
    if (!ts.isIdentifier(param.name) || param.name.text === "Error" || param.initializer || param.dotDotDotToken) return false;
    scope.add(param.name.text);
  }
  return Boolean(fn.body && pureSyntax(fn.body, scope));
}

const PURE_CONTAINERS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.Block, ts.SyntaxKind.IfStatement, ts.SyntaxKind.ReturnStatement, ts.SyntaxKind.ThrowStatement,
  ts.SyntaxKind.ParenthesizedExpression, ts.SyntaxKind.TemplateExpression, ts.SyntaxKind.TemplateSpan,
  ts.SyntaxKind.TemplateHead, ts.SyntaxKind.TemplateMiddle, ts.SyntaxKind.TemplateTail,
]);

/** The pure export only operates on its text input, literal constants and local callback arguments. */
function pureSyntax(node: ts.Node, names: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(node)) return names.has(node.text);
  if (ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node)) return true;
  if (ts.isArrowFunction(node)) return pureFunction(node, names);
  if (ts.isPrefixUnaryExpression(node)) return node.operator === ts.SyntaxKind.ExclamationToken && pureSyntax(node.operand, names);
  if (ts.isNewExpression(node)) return ts.isIdentifier(node.expression) && node.expression.text === "Error"
    && Boolean(node.arguments?.every(arg => pureSyntax(arg, names)));
  if (ts.isCallExpression(node)) return ts.isPropertyAccessExpression(node.expression)
    && ["test", "replace", "replaceAll"].includes(node.expression.name.text)
    && pureSyntax(node.expression.expression, names) && node.arguments.every(arg => pureSyntax(arg, names));
  return PURE_CONTAINERS.has(node.kind) && !ts.forEachChild(node, child => !pureSyntax(child, names) || undefined);
}
