// Copyright 2021 The Bazel Authors. All rights reserved.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//    http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import {
  Definition,
  DefinitionLink,
  DefinitionProvider,
  env,
  Position,
  Range,
  TextDocument,
  Uri,
} from "vscode";
import * as fs from "fs/promises";
import * as path from "path";
import { Utils } from "vscode-uri";
import { BazelQuery, BazelWorkspaceInfo, QueryLocation } from "../bazel";
import { getBazelExecutablePath } from "../extension/configuration";
import { blaze_query } from "../protos";

// LABEL_REGEX matches label strings, e.g. @r//x/y/z:abc
const LABEL_REGEX = /"([^"\n]+)"/;
const IDENTIFIER_REGEX = /[A-Za-z_][A-Za-z0-9_]*/;

const NATIVE_DOCS_URLS = new Map<string, string>([
  ...docsFor("https://bazel.build/reference/be/functions", [
    "exports_files",
    "glob",
    "package",
    "package_group",
    "select",
    "subpackages",
  ]),
  ...docsFor("https://bazel.build/reference/be/general", [
    "alias",
    "config_setting",
    "filegroup",
    "genquery",
    "genrule",
    "test_suite",
  ]),
  ...docsFor("https://bazel.build/reference/be/platforms-and-toolchains", [
    "constraint_setting",
    "constraint_value",
    "platform",
    "toolchain",
    "toolchain_type",
  ]),
  ...docsFor("https://bazel.build/reference/be/c-cpp", [
    "cc_binary",
    "cc_import",
    "cc_library",
    "cc_proto_library",
    "cc_shared_library",
    "cc_static_library",
    "cc_test",
  ]),
  ...docsFor("https://bazel.build/reference/be/java", [
    "java_binary",
    "java_import",
    "java_library",
    "java_lite_proto_library",
    "java_package_configuration",
    "java_plugin",
    "java_proto_library",
    "java_test",
  ]),
  ...docsFor("https://bazel.build/reference/be/protocol-buffer", [
    "proto_library",
  ]),
  ...docsFor("https://bazel.build/reference/be/shell", [
    "sh_binary",
    "sh_library",
    "sh_test",
  ]),
  ...docsFor("https://bazel.build/reference/be/android", [
    "aar_import",
    "android_binary",
    "android_device",
    "android_host_service_fixture",
    "android_instrumentation_test",
    "android_library",
    "android_local_test",
    "android_sdk",
    "android_tools_defaults_jar",
  ]),
  ...docsFor("https://bazel.build/reference/be/objective-c", [
    "apple_binary",
    "apple_static_library",
    "available_xcodes",
    "objc_bundle",
    "objc_bundle_library",
    "objc_import",
    "objc_library",
    "objc_proto_library",
    "xcode_config",
    "xcode_config_alias",
    "xcode_version",
  ]),
]);

interface QuotedString {
  value: string;
  range: Range;
}

interface LoadBinding {
  exportedName: string;
  localName: string;
}

function docsFor(baseUrl: string, symbols: string[]) {
  return symbols.map((symbol) => [symbol, `${baseUrl}#${symbol}`] as const);
}

function getQuotedStrings(document: TextDocument, position: Position) {
  const line = document.lineAt(position.line).text;
  const quotedStrings: QuotedString[] = [];
  const quotedStringRegex = /"([^"\n]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = quotedStringRegex.exec(line)) !== null) {
    quotedStrings.push({
      value: match[1],
      range: new Range(
        position.line,
        match.index,
        position.line,
        match.index + match[0].length,
      ),
    });
  }
  return quotedStrings;
}

function getQuotedStringsFromLine(line: string) {
  const quotedStrings: string[] = [];
  const quotedStringRegex = /"([^"\n]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = quotedStringRegex.exec(line)) !== null) {
    quotedStrings.push(match[1]);
  }
  return quotedStrings;
}

function getLoadBindings(line: string) {
  const bindings: LoadBinding[] = [];
  const firstString = /"[^"\n]+"/.exec(line);
  if (firstString === null) {
    return bindings;
  }

  const bindingRegex = /(?:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*)?"([^"\n]+)"/g;
  bindingRegex.lastIndex = firstString.index + firstString[0].length;

  let match: RegExpExecArray | null;
  while ((match = bindingRegex.exec(line)) !== null) {
    bindings.push({
      exportedName: match[2],
      localName: match[1] ?? match[2],
    });
  }
  return bindings;
}

async function resolveBzlLabelLocation(
  label: string,
  workspaceInfo: BazelWorkspaceInfo,
  workingDirectory: Uri,
) {
  if (label.startsWith("//")) {
    const labelBody = label.slice(2);
    const packageSeparator = labelBody.indexOf(":");
    if (packageSeparator === -1) {
      return undefined;
    }

    return new QueryLocation(
      `${path.join(
        workspaceInfo.bazelWorkspacePath,
        labelBody.slice(0, packageSeparator),
        labelBody.slice(packageSeparator + 1),
      )}:1:1`,
    );
  }

  if (label.startsWith(":")) {
    return new QueryLocation(
      `${path.join(workingDirectory.fsPath, label.slice(1))}:1:1`,
    );
  }

  if (label.startsWith("@")) {
    return targetToUri(
      `"${label}"`,
      Uri.file(workspaceInfo.bazelWorkspacePath),
    );
  }

  return new QueryLocation(`${path.join(workingDirectory.fsPath, label)}:1:1`);
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function findLoadedSymbolLocation(
  bzlPath: string,
  symbol: string,
): Promise<QueryLocation> {
  try {
    const lines = (await fs.readFile(bzlPath, "utf8")).split(/\r?\n/);
    const definitionRegex = new RegExp(
      `^\\s*(def\\s+${escapeRegExp(symbol)}\\s*\\(|${escapeRegExp(symbol)}\\s*=)`,
    );
    const lineIndex = lines.findIndex((line) => definitionRegex.test(line));
    if (lineIndex !== -1) {
      const column = lines[lineIndex].indexOf(symbol) + 1;
      return new QueryLocation(`${bzlPath}:${lineIndex + 1}:${column}`);
    }
  } catch {
    // Fall back to opening the .bzl file when the symbol cannot be inspected.
  }

  return new QueryLocation(`${bzlPath}:1:1`);
}

export async function loadedSymbolToUri(
  document: TextDocument,
  position: Position,
  workspaceInfo: BazelWorkspaceInfo,
): Promise<QueryLocation | undefined> {
  const line = document.lineAt(position.line).text;
  if (!line.trimStart().startsWith("load(")) {
    return undefined;
  }

  const quotedStrings = getQuotedStrings(document, position);
  const selectedStringIndex = quotedStrings.findIndex((quotedString) =>
    quotedString.range.contains(position),
  );
  if (selectedStringIndex === -1 || quotedStrings.length === 0) {
    return undefined;
  }

  const bzlLocation = await resolveBzlLabelLocation(
    quotedStrings[0].value,
    workspaceInfo,
    Utils.dirname(document.uri),
  );
  if (bzlLocation === undefined) {
    return undefined;
  }

  if (selectedStringIndex === 0) {
    return bzlLocation;
  }

  const binding = getLoadBindings(line).find(
    (candidate) =>
      candidate.exportedName === quotedStrings[selectedStringIndex].value,
  );
  if (binding === undefined) {
    return undefined;
  }

  return findLoadedSymbolLocation(bzlLocation.path, binding.exportedName);
}

export async function loadedIdentifierToUri(
  document: TextDocument,
  position: Position,
  workspaceInfo: BazelWorkspaceInfo,
): Promise<QueryLocation | undefined> {
  const identifierRange = document.getWordRangeAtPosition(
    position,
    IDENTIFIER_REGEX,
  );
  if (identifierRange === undefined) {
    return undefined;
  }

  const identifier = document.getText(identifierRange);
  for (let lineNumber = 0; lineNumber < document.lineCount; lineNumber++) {
    const line = document.lineAt(lineNumber).text;
    if (!line.trimStart().startsWith("load(")) {
      continue;
    }

    const quotedStrings = getQuotedStringsFromLine(line);
    if (quotedStrings.length === 0) {
      continue;
    }

    const binding = getLoadBindings(line).find(
      (candidate) => candidate.localName === identifier,
    );
    if (binding === undefined) {
      continue;
    }

    const bzlLocation = await resolveBzlLabelLocation(
      quotedStrings[0],
      workspaceInfo,
      Utils.dirname(document.uri),
    );
    if (bzlLocation === undefined) {
      return undefined;
    }

    return findLoadedSymbolLocation(bzlLocation.path, binding.exportedName);
  }

  return undefined;
}

export function nativeDocsUri(
  document: TextDocument,
  position: Position,
): Uri | undefined {
  const identifierRange = document.getWordRangeAtPosition(
    position,
    IDENTIFIER_REGEX,
  );
  if (identifierRange === undefined) {
    return undefined;
  }

  const identifier = document.getText(identifierRange);
  const docsUrl = NATIVE_DOCS_URLS.get(identifier);
  if (docsUrl === undefined) {
    return undefined;
  }

  return Uri.parse(docsUrl);
}

export async function targetToUri(
  targetText: string,
  workingDirectory: Uri,
): Promise<QueryLocation | undefined> {
  const match = LABEL_REGEX.exec(targetText);

  if (!match) {
    return undefined;
  }

  const targetName = match[1];
  // don't try to process visibility targets.
  if (targetName.startsWith("//visibility")) {
    return undefined;
  }

  const queryResult = await new BazelQuery(
    getBazelExecutablePath(),
    workingDirectory.fsPath,
  ).queryTargets(`kind(rule, "${targetName}") + kind(file, "${targetName}")`);

  if (!queryResult.target.length) {
    return undefined;
  }
  const result = queryResult.target[0];

  let location: QueryLocation;
  if (result.type === blaze_query.Target.Discriminator.RULE) {
    if (result.rule?.location == null) {
      return undefined;
    }

    location = new QueryLocation(result.rule.location);
  } else {
    if (result.sourceFile?.location == null) {
      return undefined;
    }

    location = new QueryLocation(result.sourceFile.location);
  }

  return location;
}

export class BazelGotoDefinitionProvider implements DefinitionProvider {
  public async provideDefinition(
    document: TextDocument,
    position: Position,
  ): Promise<Definition | DefinitionLink[] | null> {
    const workspaceInfo = BazelWorkspaceInfo.fromDocument(document);
    if (workspaceInfo === undefined) {
      // Not in a Bazel Workspace.
      return null;
    }

    const loadLocation = await loadedSymbolToUri(
      document,
      position,
      workspaceInfo,
    );
    if (loadLocation !== undefined) {
      return [
        {
          originSelectionRange: document.getWordRangeAtPosition(position),
          targetUri: Uri.file(loadLocation.path).with({
            fragment: `${loadLocation.line}:${loadLocation.column}`,
          }),
          targetRange: loadLocation.range,
        },
      ];
    }

    const loadedIdentifierLocation = await loadedIdentifierToUri(
      document,
      position,
      workspaceInfo,
    );
    if (loadedIdentifierLocation !== undefined) {
      return [
        {
          originSelectionRange: document.getWordRangeAtPosition(position),
          targetUri: Uri.file(loadedIdentifierLocation.path).with({
            fragment: `${loadedIdentifierLocation.line}:${loadedIdentifierLocation.column}`,
          }),
          targetRange: loadedIdentifierLocation.range,
        },
      ];
    }

    const docsUri = nativeDocsUri(document, position);
    if (docsUri !== undefined) {
      await env.openExternal(docsUri);
      return null;
    }

    const range = document.getWordRangeAtPosition(position, LABEL_REGEX);
    if (range === undefined) {
      return null;
    }
    const targetText = document.getText(range);

    const location = await targetToUri(targetText, Utils.dirname(document.uri));

    return location
      ? [
          {
            originSelectionRange: range,
            targetUri: Uri.file(location.path).with({
              fragment: `${location.line}:${location.column}`,
            }),
            targetRange: location.range,
          },
        ]
      : null;
  }
}
