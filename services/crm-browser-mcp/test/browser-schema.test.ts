import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as ts from "typescript";

// Structural guard: discover tools from the actual source AST rather than
// keeping yet another manually maintained tool catalogue in CI.
test("every published MCP tool has the correct workspace contract", () => {
  const code = readFileSync(new URL("../src/tools.ts", import.meta.url), "utf8");
  const source = ts.createSourceFile("tools.ts", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const tools = new Set<string>();
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "registerTool" &&
        ts.isStringLiteral(node.arguments[0]!)) {
      const name = (node.arguments[0] as ts.StringLiteral).text;
      assert.equal(tools.has(name), false, `duplicate MCP tool ${name}`);
      tools.add(name);
      const config = node.arguments[1];
      assert.ok(config && ts.isObjectLiteralExpression(config), `tool ${name} config`);
      if (!config || !ts.isObjectLiteralExpression(config)) return;
      const schema = config.properties.find(property => ts.isPropertyAssignment(property) &&
        property.name.getText(source) === "inputSchema");
      assert.ok(schema && ts.isPropertyAssignment(schema), `tool ${name} inputSchema`);
      if (!schema || !ts.isPropertyAssignment(schema)) return;
      assert.ok(ts.isObjectLiteralExpression(schema.initializer), `tool ${name} object schema`);
      if (!ts.isObjectLiteralExpression(schema.initializer)) return;
      const field = schema.initializer.properties.find(property =>
        ts.isPropertyAssignment(property) && property.name.getText(source) === "workspaceId");
      assert.ok(field && ts.isPropertyAssignment(field), `tool ${name} must select workspace`);
      if (field && ts.isPropertyAssignment(field)) {
        const value = field.initializer.getText(source);
        assert.equal(value, name === "browser_open"
          ? "workspaceIdSchema.optional()" : "workspaceIdSchema",
        `tool ${name} must ${name === "browser_open" ? "optionally create" : "require"} workspace`);
      }
      const profileField = schema.initializer.properties.find(property =>
        ts.isPropertyAssignment(property) && property.name.getText(source) === "profile");
      if (name === "browser_open") {
        assert.ok(profileField && ts.isPropertyAssignment(profileField), "browser_open exposes profile selection");
        if (profileField && ts.isPropertyAssignment(profileField)) {
          assert.equal(profileField.initializer.getText(source), "z.string().regex(SAVED_PROFILE_NAME).optional()");
        }
      } else {
        assert.equal(profileField, undefined, `tool ${name} must not expose target profile selection`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.equal(tools.size, 21, "the existing public tool surface has exactly 21 tools");
  assert.ok(tools.has("browser_open"));
  const router = readFileSync(new URL("../src/command-router.ts", import.meta.url), "utf8");
  assert.match(router, /selectWorkspaceId\(payload.op, payload.workspaceId\)/);
  assert.match(router, /selectProfileWorkspaceId\(verifiedProfile, payload.workspaceId\)/);
  assert.match(router, /profileForWorkspaceId\(workspaceId\)/);
  assert.doesNotMatch(router, /idFromName\("owner:/);
});

test("published action and scenario schemas both expose official Playwright drag_to", () => {
  const index = readFileSync(new URL("../src/tools.ts", import.meta.url), "utf8");
  const session = readFileSync(new URL("../src/browser/interactions.ts", import.meta.url), "utf8");
  assert.match(index, /"drag_to"/);
  assert.match(index, /destination: target\.optional\(\)/);
  assert.match(session, /case "drag_to":/);
  assert.match(session, /locator\.dragTo\(resolveTarget\(page, command\.destination\)/);
});


test("only browser_open selects a named target profile; the existing 21 tools remain intact", () => {
  const code = readFileSync(new URL("../src/tools.ts", import.meta.url), "utf8");
  assert.match(code, /profile: z\.string\(\)\.regex\(SAVED_PROFILE_NAME\)\.optional\(\)/);
  assert.match(code, /const reserved = profile !== undefined && BROWSER_PROFILE_NAMES\.some\(name => name === profile\)/);
  assert.match(code, /if \(profile && !reserved && !path\) throw new Error\("BROWSER_PROFILE_SITE_REQUIRED"\)/);
  assert.match(code, /url: path \?\? \(reserved \? env\.SITE_ACCESS_ORIGIN/);
  assert.match(code, /browser_session[\s\S]*?\/cdn-cgi\/access\/get-identity/);
});
