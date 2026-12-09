import { posix } from "node:path";
import * as ts from "typescript";

const ROOTS = new Set(["screen", "page", "document", "container", "canvas", "canvasElement", "baseElement"]);
const LIBRARY = /^(?:@testing-library\/|@playwright\/test$|playwright(?:-core)?$|vitest\/browser$|@vitest\/browser)/;
const QUERY = /^(?:(?:get|query|find)(?:All)?By(?:Role|Text|LabelText|TestId|Placeholder(?:Text)?|DisplayValue|AltText|Title)|querySelector(?:All)?|getElement\w*|locator|\$\$?)$/;
const DERIVED = /^(?:filter|first|last|nth|at|slice|all|and|or|frameLocator)$/;

/** Resolve the source of expect operands without loading or running project or dependency code. */
export function assertedRenderedValues(file: string, source: string, read: (file: string) => string | null | undefined) {
  const entry = posix.resolve("/", file);
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, types: [], jsx: ts.JsxEmit.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext };
  const contents = new Map<string, string | null | undefined>([[entry, source]]);
  const readFile = (name: string) => {
    if (!contents.has(name)) {
      try {
        contents.set(name, read(name.replace(/^\//, "")));
      } catch (error) {
        // Module resolution probes optional files even when the imported source exists.
        if (!error || typeof error !== "object" || !("code" in error)
          || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) throw error;
        contents.set(name, null);
      }
    }
    return contents.get(name) ?? undefined;
  };
  const host: ts.CompilerHost = {
    ...ts.createCompilerHost(options),
    getCurrentDirectory: () => "/",
    directoryExists: () => true,
    realpath: name => name,
    fileExists: name => readFile(name) !== undefined,
    readFile,
    getSourceFile(name, languageVersion) {
      const text = readFile(name);
      return text === undefined ? undefined : ts.createSourceFile(name, text, languageVersion, true);
    },
  };
  const program = ts.createProgram([entry], options, host);
  const tree = program.getSourceFile(entry);
  if (!tree || program.getSyntacticDiagnostics(tree).length) return null;
  const checker = program.getTypeChecker();
  const active = new Set<ts.Node>();
  const rendered = new Map<number, boolean>();
  const counts: { start: number; end: number; matcher: number; text: string; rendered: boolean; locatorCount: boolean }[] = [];

  function imported(node: ts.Identifier): string | undefined {
    const declaration = checker.getSymbolAtLocation(node)?.declarations?.[0];
    if (!declaration || !ts.isImportSpecifier(declaration)) return undefined;
    const module = declaration.parent.parent.parent.moduleSpecifier;
    return ts.isStringLiteral(module) && LIBRARY.test(module.text)
      ? (declaration.propertyName ?? declaration.name).text : undefined;
  }

  function returned(fn: ts.Node | undefined): boolean {
    if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isFunctionDeclaration(fn)) || !fn.body) return false;
    if (!ts.isBlock(fn.body)) return isRendered(fn.body);
    const returns = fn.body.statements.filter(ts.isReturnStatement);
    return returns.length > 0 && returns.every(statement => isRendered(statement.expression));
  }

  function isRendered(node: ts.Expression | undefined): boolean {
    if (!node || active.has(node)) return false;
    active.add(node);
    try {
      if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
        || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return isRendered(node.expression);
      if (ts.isIdentifier(node)) {
        const importedName = imported(node);
        if (importedName) return ROOTS.has(importedName);
        const declaration = checker.getSymbolAtLocation(node)?.declarations?.[0];
        if (declaration && ts.isVariableDeclaration(declaration)) return isRendered(declaration.initializer);
        if (declaration && ts.isBindingElement(declaration)) {
          const name = declaration.propertyName ?? declaration.name;
          const owner = declaration.parent.parent;
          if (ts.isIdentifier(name) && ROOTS.has(name.text)) {
            if (ts.isParameter(owner)) return true;
            if (ts.isVariableDeclaration(owner) && owner.initializer && ts.isCallExpression(owner.initializer)) {
              const render = owner.initializer.expression;
              return ts.isIdentifier(render) && (imported(render) ?? render.text) === "render";
            }
          }
        }
        return !declaration && ROOTS.has(node.text);
      }
      if (ts.isElementAccessExpression(node)) return isRendered(node.expression);
      if (!ts.isCallExpression(node)) return false;
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee)) {
        return /^querySelector(?:All)?$/.test(callee.name.text) || (QUERY.test(callee.name.text) || DERIVED.test(callee.name.text)) && isRendered(callee.expression);
      }
      if (!ts.isIdentifier(callee)) return returned(callee);
      const name = imported(callee);
      let symbol = checker.getSymbolAtLocation(callee);
      if (name && QUERY.test(name) || !symbol && QUERY.test(callee.text)) return true;
      if ((name ?? (!symbol ? callee.text : "")) === "within") return true;
      if ((name ?? (!symbol ? callee.text : "")) === "waitFor") {
        const callback = node.arguments[0];
        return returned(callback) || Boolean(callback && callback.getText().match(/\b(?:screen|page|document)\s*\.\s*(?:query|get|find)[A-Z]/));
      }
      if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) symbol = checker.getAliasedSymbol(symbol);
      const declaration = symbol?.valueDeclaration;
      return returned(declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration);
    } finally {
      active.delete(node);
    }
  }

  function expectCall(node: ts.Expression): ts.CallExpression | undefined {
    if (ts.isPropertyAccessExpression(node) && ["resolves", "rejects"].includes(node.name.text)) return expectCall(node.expression);
    if (!ts.isCallExpression(node)) return undefined;
    const callee = node.expression;
    return (ts.isIdentifier(callee) && callee.text === "expect"
      || ts.isPropertyAccessExpression(callee) && callee.name.text === "soft"
        && ts.isIdentifier(callee.expression) && callee.expression.text === "expect") ? node : undefined;
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const expect = expectCall(node);
      if (expect) rendered.set(node.getStart(tree), isRendered(node.arguments[0]));
      const matcher = node.expression;
      if (ts.isPropertyAccessExpression(matcher) && ["toHaveLength", "toHaveCount"].includes(matcher.name.text)
        && node.arguments[0]?.getText(tree) === "1") {
        const call = expectCall(matcher.expression);
        if (call) counts.push({ start: call.getStart(tree), end: node.end, matcher: matcher.name.getStart(tree),
          text: node.getText(tree), rendered: isRendered(call.arguments[0]), locatorCount: matcher.name.text === "toHaveCount" });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { rendered, counts };
}
