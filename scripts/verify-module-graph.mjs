// Static check of local Nest module metadata. Does not instantiate the app.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

const graph = new Map();
for (const path of walk('src').filter(path => path.endsWith('.module.ts'))) {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isClassDeclaration(statement) || !statement.name) continue;
    const decorator = (ts.getDecorators(statement) ?? []).find(d =>
      ts.isCallExpression(d.expression) && d.expression.expression.getText(source) === 'Module');
    if (!decorator) continue;
    const metadata = decorator.expression.arguments[0];
    assert.ok(metadata && ts.isObjectLiteralExpression(metadata), 'Expected literal @Module metadata: ' + path);
    const imports = metadata.properties.find(p => ts.isPropertyAssignment(p) && p.name.getText(source) === 'imports');
    const name = statement.name.text;
    assert.ok(!graph.has(name), 'Duplicate module class name: ' + name);
    const dependencies = [];
    if (imports) {
      assert.ok(ts.isArrayLiteralExpression(imports.initializer), 'Expected static module imports: ' + path);
      for (let entry of imports.initializer.elements) {
        if (ts.isCallExpression(entry) && entry.expression.getText(source) === 'forwardRef') {
          const callback = entry.arguments[0];
          assert.ok(callback && ts.isArrowFunction(callback), 'Unsupported forwardRef: ' + path);
          entry = callback.body;
        }
        if (ts.isIdentifier(entry)) dependencies.push(entry.text);
        else if (ts.isCallExpression(entry) && ts.isPropertyAccessExpression(entry.expression) && ts.isIdentifier(entry.expression.expression)) {
          dependencies.push(entry.expression.expression.text);
        }
      }
    }
    graph.set(name, dependencies);
  }
}

assert.ok(graph.has('AppModule') && graph.has('OidcModule') && graph.has('OAuthModule'));
const visited = new Set();
const active = [];
function visit(name) {
  if (!graph.has(name) || visited.has(name)) return;
  assert.ok(!active.includes(name), 'Circular module imports: ' + [...active, name].join(' -> '));
  active.push(name);
  for (const dependency of graph.get(name)) visit(dependency);
  active.pop();
  visited.add(name);
}
for (const name of graph.keys()) visit(name);
console.log('Verified static imports for ' + graph.size + ' local Nest modules: no cycles.');
