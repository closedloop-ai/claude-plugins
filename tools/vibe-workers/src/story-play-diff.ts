import ts from "typescript";
import { transparentOperand } from "./story-module-bindings.js";

type Body = ts.ConciseBody;
type PrivateBinding = { statement: ts.Statement; value: ts.Node };

function exported(statement: ts.Statement) {
  return ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(modifier =>
    modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function unwrap(expression: ts.Expression): ts.Expression {
  const operand = transparentOperand(expression);
  return operand ? unwrap(operand) : expression;
}

/** The rendered portion of a CSF module, with literal play bodies and their private dependencies removed. */
export function storyRenderSource(tree: ts.SourceFile): string | null {
  if (!tree.statements.some(statement => ts.isExportAssignment(statement) && !statement.isExportEquals)) return null;
  const playBodies = new Set<Body>();
  const stories = new Set<string>();
  const bindings = new Map<string, PrivateBinding>();
  for (const statement of tree.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        const initializer = unwrap(declaration.initializer);
        if (exported(statement)) {
          stories.add(declaration.name.text);
          if (!ts.isObjectLiteralExpression(initializer)) continue;
          for (const property of initializer.properties) {
            if (!property.name || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ||
                property.name.text !== "play") continue;
            if (ts.isMethodDeclaration(property) && property.body) playBodies.add(property.body);
            if (ts.isPropertyAssignment(property)) addPlay(property.initializer);
          }
        } else if (statement.declarationList.declarations.length === 1 &&
                   statement.declarationList.flags & ts.NodeFlags.Const &&
                   (ts.isLiteralExpression(initializer) ||
                     [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(initializer.kind))) {
          bindings.set(declaration.name.text, { statement, value: initializer });
        }
      }
    } else if (ts.isFunctionDeclaration(statement) && statement.body && statement.name && !exported(statement)) {
      bindings.set(statement.name.text, { statement, value: statement });
    }
  }
  for (const statement of tree.statements) {
    if (!ts.isExpressionStatement(statement)) continue;
    const expression = statement.expression;
    if (!ts.isBinaryExpression(expression) || expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
    const { left } = expression;
    if (ts.isPropertyAccessExpression(left) && left.name.text === "play" &&
        ts.isIdentifier(left.expression) && stories.has(left.expression.text)) addPlay(expression.right);
  }
  if (!playBodies.size || /\b(?:eval|Function)\b/.test(tree.text)) return null;

  function addPlay(expression: ts.Expression) {
    const fn = unwrap(expression);
    if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) playBodies.add(fn.body);
  }

  // Keep a conservative reference closure. A name appearing in render or
  // module setup keeps its declaration even when a play also reads it.
  function namesUsed(roots: Iterable<ts.Node>, skipPlays: boolean) {
    const names = new Set<string>();
    function visit(node: ts.Node) {
      if (skipPlays && playBodies.has(node as Body)) return;
      if (ts.isIdentifier(node) && !names.has(node.text)) {
        names.add(node.text);
        const binding = bindings.get(node.text);
        if (binding) visit(binding.value);
      }
      ts.forEachChild(node, visit);
    }
    for (const root of roots) visit(root);
    return names;
  }
  const candidates = new Set([...bindings.values()].map(entry => entry.statement));
  const playNames = namesUsed(playBodies, false);
  const renderNames = namesUsed(tree.statements.filter(statement =>
    !candidates.has(statement) && !ts.isImportDeclaration(statement)), true);
  const playOnly = (name: string) => playNames.has(name) && !renderNames.has(name);
  const ignored = new Set([...bindings].filter(([name]) => playOnly(name)).map(([, entry]) => entry.statement));
  const printer = ts.createPrinter();
  const bodies = [...playBodies].map(body => [body.getStart(tree), body.end] as const).sort(([a], [b]) => a - b);
  const parts = [];
  let end = 0;
  for (const statement of tree.statements) {
    const start = statement.getStart(tree);
    parts.push(tree.text.slice(end, start).trim());
    end = statement.end;
    if (ignored.has(statement)) continue;
    if (ts.isImportDeclaration(statement) && statement.importClause?.namedBindings &&
        ts.isNamedImports(statement.importClause.namedBindings)) {
      const clause = statement.importClause;
      const group = clause.namedBindings as ts.NamedImports;
      const kept = group.elements.filter(item => !playOnly(item.name.text));
      // Keep the module load, type-only flag, default import and attributes.
      const narrowed = ts.factory.updateImportClause(clause, clause.isTypeOnly, clause.name,
        ts.factory.updateNamedImports(group, kept));
      parts.push(printer.printNode(ts.EmitHint.Unspecified,
        ts.factory.updateImportDeclaration(statement, statement.modifiers, narrowed, statement.moduleSpecifier, statement.attributes), tree));
      continue;
    }
    let cursor = start;
    let render = "";
    for (const [from, to] of bodies) {
      if (from < cursor || to > end) continue;
      render += tree.text.slice(cursor, from) + "<play-body>";
      cursor = to;
    }
    parts.push(render + tree.text.slice(cursor, end));
  }
  parts.push(tree.text.slice(end).trim());
  return parts.filter(Boolean).join("\n");
}
