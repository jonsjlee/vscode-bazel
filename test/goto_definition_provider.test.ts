import * as assert from "assert";
import * as path from "path";
import * as vscode from "vscode";
import { BazelWorkspaceInfo } from "../src/bazel";
import {
  loadedIdentifierToUri,
  loadedSymbolToUri,
  nativeDocsUri,
} from "../src/definition/bazel_goto_definition_provider";

describe("BazelGotoDefinitionProvider", () => {
  const workspacePath = path.join(
    __dirname,
    "..",
    "..",
    "test",
    "bazel_workspace",
  );
  const packagePath = path.join(workspacePath, "loadpkg");

  async function openBuildDocument() {
    return vscode.workspace.openTextDocument(
      vscode.Uri.file(path.join(packagePath, "BUILD")),
    );
  }

  it("resolves a load symbol to its local .bzl definition", async () => {
    const document = await openBuildDocument();
    const workspaceInfo = BazelWorkspaceInfo.fromDocument(document);
    assert.ok(workspaceInfo);

    const position = document.positionAt(
      document.getText().indexOf("local_macro"),
    );

    const location = await loadedSymbolToUri(document, position, workspaceInfo);

    assert.ok(location);
    assert.strictEqual(location.path, path.join(packagePath, "defs.bzl"));
    assert.strictEqual(location.line, 1);
    assert.strictEqual(location.column, 5);
  });

  it("resolves a local load label directly to the .bzl file", async () => {
    const document = await openBuildDocument();
    const workspaceInfo = BazelWorkspaceInfo.fromDocument(document);
    assert.ok(workspaceInfo);

    const position = document.positionAt(
      document.getText().indexOf(":defs.bzl"),
    );

    const location = await loadedSymbolToUri(document, position, workspaceInfo);

    assert.ok(location);
    assert.strictEqual(location.path, path.join(packagePath, "defs.bzl"));
    assert.strictEqual(location.line, 1);
    assert.strictEqual(location.column, 1);
  });

  it("resolves a loaded macro call to its local .bzl definition", async () => {
    const document = await openBuildDocument();
    const workspaceInfo = BazelWorkspaceInfo.fromDocument(document);
    assert.ok(workspaceInfo);

    const position = document.positionAt(
      document.getText().lastIndexOf("local_macro"),
    );

    const location = await loadedIdentifierToUri(
      document,
      position,
      workspaceInfo,
    );

    assert.ok(location);
    assert.strictEqual(location.path, path.join(packagePath, "defs.bzl"));
    assert.strictEqual(location.line, 1);
    assert.strictEqual(location.column, 5);
  });

  it("resolves an aliased loaded macro call", async () => {
    const document = await openBuildDocument();
    const workspaceInfo = BazelWorkspaceInfo.fromDocument(document);
    assert.ok(workspaceInfo);

    const position = document.positionAt(
      document.getText().lastIndexOf("alias_macro"),
    );

    const location = await loadedIdentifierToUri(
      document,
      position,
      workspaceInfo,
    );

    assert.ok(location);
    assert.strictEqual(location.path, path.join(packagePath, "defs.bzl"));
    assert.strictEqual(location.line, 1);
    assert.strictEqual(location.column, 5);
  });

  it("resolves native rules to Bazel docs", async () => {
    const document = await openBuildDocument();
    const position = document.positionAt(
      document.getText().indexOf("constraint_setting"),
    );

    const docsUri = nativeDocsUri(document, position);

    const expectedUrl =
      "https://bazel.build/reference/be/platforms-and-toolchains" +
      "#constraint_setting";
    assert.strictEqual(docsUri?.toString(), expectedUrl);
  });
});
