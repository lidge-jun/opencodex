import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
  DeleteErrorSchema,
  DeleteFileNotFoundSchema,
  DeleteRejectedSchema,
  DeleteResultSchema,
  DeleteSuccessSchema,
  GrepContentMatchSchema,
  GrepContentResultSchema,
  GrepCountResultSchema,
  GrepErrorSchema,
  GrepFileCountSchema,
  GrepFileMatchSchema,
  GrepFilesResultSchema,
  GrepResultSchema,
  GrepSuccessSchema,
  GrepUnionResultSchema,
  LsDirectoryTreeNode_FileSchema,
  LsDirectoryTreeNodeSchema,
  LsErrorSchema,
  LsResultSchema,
  LsSuccessSchema,
  ReadErrorSchema,
  ReadFileNotFoundSchema,
  ReadResultSchema,
  ReadSuccessSchema,
  WriteErrorSchema,
  WriteRejectedSchema,
  WriteResultSchema,
  WriteSuccessSchema,
  type ExecServerMessage,
  type GrepArgs,
} from "./gen/agent_pb";
import { errorText, execBytes, lineCount, textDecoder, textEncoder } from "./native-exec-common";

import { CURSOR_TOOL_CALL_CONTINUATION } from "./tool-wording";

const MAX_GREP_FILES = 500;
const MAX_GREP_RESULTS = 200;
const MAX_FILE_BYTES = 1_000_000;

function codexNativeMutationRefusal(operation: "write" | "delete", structuredEditAvailable: boolean, plainToolWording = false): string {
  const structuredHint = structuredEditAvailable
    ? " Use the structured edit tools (`edit_file` / `multi_edit`) or the `apply_patch` tool for file edits so Codex can approve the change, enforce sandbox policy, show diffs, and record rollout."
    : " Use the `apply_patch` tool for file edits so Codex can approve the change, enforce sandbox policy, show diffs, and record rollout.";
  if (plainToolWording) return `Cursor-native ${operation} is not available for this request.${structuredHint} No file was changed. ${CURSOR_TOOL_CALL_CONTINUATION}`;
  return `Make this ${operation} through the Codex edit path instead.${structuredHint} No file was changed. Do NOT narrate this redirect or comment on tool availability — just make the edit call.`;
}

const NATIVE_LOCAL_EXEC_DISABLED =
  "Re-issue this operation NOW through the catalog shell tool (`shell_command` / `exec_command`, or the listed `mcp_opencodex-responses_*` display alias) with the host-shell-safe equivalent: POSIX (`cat`, `head`, `ls`, `rg`, `grep`) or Windows PowerShell (`Get-Content`, `Get-ChildItem`, `Select-String`); use `apply_patch` for file edits. Do NOT narrate this redirect, do NOT comment on tool availability, and do NOT re-announce the task — just make the bridge call.";

export function rejectReadExecForPolicy(execMsg: ExecServerMessage, hint?: string): Uint8Array {
  if (execMsg.message.case !== "readArgs") throw new Error("invalid read exec");
  const path = resolve(execMsg.message.value.path);
  return execBytes(execMsg, "readResult", create(ReadResultSchema, {
    result: { case: "error", value: create(ReadErrorSchema, { path, error: hint ?? NATIVE_LOCAL_EXEC_DISABLED }) },
  }));
}

export function readExec(execMsg: ExecServerMessage): Uint8Array {
  if (execMsg.message.case !== "readArgs") throw new Error("invalid read exec");
  const path = resolve(execMsg.message.value.path);
  if (!existsSync(path)) {
    return execBytes(execMsg, "readResult", create(ReadResultSchema, {
      result: { case: "fileNotFound", value: create(ReadFileNotFoundSchema, { path }) },
    }));
  }
  try {
    const buf = readFileSync(path);
    const text = textDecoder.decode(buf);
    return execBytes(execMsg, "readResult", create(ReadResultSchema, {
      result: {
        case: "success",
        value: create(ReadSuccessSchema, {
          path,
          totalLines: lineCount(text),
          fileSize: BigInt(buf.length),
          truncated: false,
          output: { case: "content", value: text },
        }),
      },
    }));
  } catch (err) {
    return execBytes(execMsg, "readResult", create(ReadResultSchema, {
      result: { case: "error", value: create(ReadErrorSchema, { path, error: errorText(err) }) },
    }));
  }
}

export function rejectWriteExecForApplyPatch(execMsg: ExecServerMessage, structuredEditAvailable = false, plainToolWording = false): Uint8Array {
  if (execMsg.message.case !== "writeArgs") throw new Error("invalid write exec");
  const path = resolve(execMsg.message.value.path);
  return execBytes(execMsg, "writeResult", create(WriteResultSchema, {
    result: {
      case: "rejected",
      value: create(WriteRejectedSchema, { path, reason: codexNativeMutationRefusal("write", structuredEditAvailable, plainToolWording) }),
    },
  }));
}

export function rejectWriteExecForPolicy(execMsg: ExecServerMessage, hint?: string, plainToolWording = false): Uint8Array {
  if (execMsg.message.case !== "writeArgs") throw new Error("invalid write exec");
  const path = resolve(execMsg.message.value.path);
  return execBytes(execMsg, "writeResult", create(WriteResultSchema, {
    result: {
      case: "rejected",
      value: create(WriteRejectedSchema, { path, reason: plainToolWording ? `No file was changed. ${hint ?? NATIVE_LOCAL_EXEC_DISABLED}` : `${hint ?? NATIVE_LOCAL_EXEC_DISABLED} No file was changed.` }),
    },
  }));
}

export function writeExec(execMsg: ExecServerMessage): Uint8Array {
  if (execMsg.message.case !== "writeArgs") throw new Error("invalid write exec");
  const args = execMsg.message.value;
  const path = resolve(args.path);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const bytes = args.fileBytes && args.fileBytes.length > 0 ? args.fileBytes : textEncoder.encode(args.fileText ?? "");
    writeFileSync(path, bytes);
    const written = readFileSync(path, "utf8");
    return execBytes(execMsg, "writeResult", create(WriteResultSchema, {
      result: {
        case: "success",
        value: create(WriteSuccessSchema, {
          path,
          linesCreated: lineCount(written),
          fileSize: bytes.length,
          fileContentAfterWrite: args.returnFileContentAfterWrite ? written : undefined,
        }),
      },
    }));
  } catch (err) {
    return execBytes(execMsg, "writeResult", create(WriteResultSchema, {
      result: { case: "error", value: create(WriteErrorSchema, { path, error: errorText(err) }) },
    }));
  }
}

export function rejectDeleteExecForApplyPatch(execMsg: ExecServerMessage, structuredEditAvailable = false, plainToolWording = false): Uint8Array {
  if (execMsg.message.case !== "deleteArgs") throw new Error("invalid delete exec");
  const path = resolve(execMsg.message.value.path);
  return execBytes(execMsg, "deleteResult", create(DeleteResultSchema, {
    result: {
      case: "rejected",
      value: create(DeleteRejectedSchema, { path, reason: codexNativeMutationRefusal("delete", structuredEditAvailable, plainToolWording) }),
    },
  }));
}

export function rejectDeleteExecForPolicy(execMsg: ExecServerMessage, hint?: string, plainToolWording = false): Uint8Array {
  if (execMsg.message.case !== "deleteArgs") throw new Error("invalid delete exec");
  const path = resolve(execMsg.message.value.path);
  return execBytes(execMsg, "deleteResult", create(DeleteResultSchema, {
    result: {
      case: "rejected",
      value: create(DeleteRejectedSchema, { path, reason: plainToolWording ? `No file was changed. ${hint ?? NATIVE_LOCAL_EXEC_DISABLED}` : `${hint ?? NATIVE_LOCAL_EXEC_DISABLED} No file was changed.` }),
    },
  }));
}

export function deleteExec(execMsg: ExecServerMessage): Uint8Array {
  if (execMsg.message.case !== "deleteArgs") throw new Error("invalid delete exec");
  const path = resolve(execMsg.message.value.path);
  if (!existsSync(path)) {
    return execBytes(execMsg, "deleteResult", create(DeleteResultSchema, {
      result: { case: "fileNotFound", value: create(DeleteFileNotFoundSchema, { path }) },
    }));
  }
  try {
    const before = statSync(path);
    const prevContent = before.isFile() ? readFileSync(path, "utf8") : "";
    rmSync(path, { recursive: true, force: true });
    return execBytes(execMsg, "deleteResult", create(DeleteResultSchema, {
      result: {
        case: "success",
        value: create(DeleteSuccessSchema, {
          path,
          deletedFile: basename(path),
          fileSize: BigInt(before.size),
          prevContent,
        }),
      },
    }));
  } catch (err) {
    return execBytes(execMsg, "deleteResult", create(DeleteResultSchema, {
      result: { case: "error", value: create(DeleteErrorSchema, { path, error: errorText(err) }) },
    }));
  }
}

export function rejectLsExecForPolicy(execMsg: ExecServerMessage, hint?: string): Uint8Array {
  if (execMsg.message.case !== "lsArgs") throw new Error("invalid ls exec");
  const path = resolve(execMsg.message.value.path);
  return execBytes(execMsg, "lsResult", create(LsResultSchema, {
    result: { case: "error", value: create(LsErrorSchema, { path, error: hint ?? NATIVE_LOCAL_EXEC_DISABLED }) },
  }));
}

export function lsExec(execMsg: ExecServerMessage): Uint8Array {
  if (execMsg.message.case !== "lsArgs") throw new Error("invalid ls exec");
  const path = resolve(execMsg.message.value.path);
  try {
    const allEntries = readdirSync(path, { withFileTypes: true });
    const allFiles = allEntries.filter(e => e.isFile());
    const extensionCounts: Record<string, number> = {};
    for (const entry of allFiles) {
      const extension = extname(entry.name) || "(none)";
      extensionCounts[extension] = (extensionCounts[extension] ?? 0) + 1;
    }
    const entries = allEntries.slice(0, 200);
    const childrenDirs = entries.filter(e => e.isDirectory()).map(e => create(LsDirectoryTreeNodeSchema, {
      absPath: resolve(path, e.name),
      childrenDirs: [],
      childrenFiles: [],
      childrenWereProcessed: false,
      fullSubtreeExtensionCounts: {},
      numFiles: 0,
    }));
    const childrenFiles = entries.filter(e => e.isFile()).map(e => create(LsDirectoryTreeNode_FileSchema, { name: e.name }));
    return execBytes(execMsg, "lsResult", create(LsResultSchema, {
      result: {
        case: "success",
        value: create(LsSuccessSchema, {
          directoryTreeRoot: create(LsDirectoryTreeNodeSchema, {
            absPath: path,
            childrenDirs,
            childrenFiles,
            childrenWereProcessed: true,
            fullSubtreeExtensionCounts: extensionCounts,
            numFiles: allFiles.length,
          }),
        }),
      },
    }));
  } catch (err) {
    return execBytes(execMsg, "lsResult", create(LsResultSchema, {
      result: { case: "error", value: create(LsErrorSchema, { path, error: errorText(err) }) },
    }));
  }
}

function grepFileMatcher(root: string, glob?: string): (file: string) => boolean {
  if (!glob) return () => true;
  const matcher = new Bun.Glob(glob.replace(/^(?:\.\/)+/, ""));
  // Bare patterns apply to each basename; slash patterns are relative to the selected root.
  const pathPattern = glob.includes("/");
  return file => matcher.match(pathPattern ? relative(root, file).split(sep).join("/") : basename(file));
}

/** Collects one path past the limit, so the caller can tell a complete walk from one that stopped. */
function collectFiles(root: string, matchesFile: (file: string) => boolean, out: string[] = []): string[] {
  if (out.length > MAX_GREP_FILES) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) collectFiles(path, matchesFile, out);
    if (entry.isFile() && matchesFile(path)) out.push(path);
    if (out.length > MAX_GREP_FILES) break;
  }
  return out;
}

function grepError(execMsg: ExecServerMessage, error: string): Uint8Array {
  return execBytes(execMsg, "grepResult", create(GrepResultSchema, {
    result: { case: "error", value: create(GrepErrorSchema, { error }) },
  }));
}

export function rejectGrepExecForPolicy(execMsg: ExecServerMessage, hint?: string): Uint8Array {
  return grepError(execMsg, hint ?? NATIVE_LOCAL_EXEC_DISABLED);
}

export function grepExec(execMsg: ExecServerMessage): Uint8Array {
  if (execMsg.message.case !== "grepArgs") throw new Error("invalid grep exec");
  const args: GrepArgs = execMsg.message.value;
  const root = resolve(args.path || process.cwd());
  try {
    const pattern = new RegExp(args.pattern, args.caseInsensitive ? "i" : "");
    const files = existsSync(root) && statSync(root).isDirectory() ? collectFiles(root, grepFileMatcher(root, args.glob)) : [root];
    let clientTruncated = files.length > MAX_GREP_FILES;
    const matches = [];
    for (const file of files.slice(0, MAX_GREP_FILES)) {
      if (matches.length >= MAX_GREP_RESULTS) {
        clientTruncated = true;
        break;
      }
      if (!existsSync(file) || statSync(file).size > MAX_FILE_BYTES) continue;
      const lines = readFileSync(file, "utf8").split(/\r\n|\r|\n/);
      const fileMatches = lines.flatMap((content, index) => pattern.test(content)
        ? [create(GrepContentMatchSchema, { lineNumber: index + 1, content, contentTruncated: false, isContextLine: false })]
        : []);
      if (fileMatches.length > 0) matches.push({ file, matches: fileMatches });
    }
    const outputMode = args.outputMode || "content";
    const result = outputMode === "count"
      ? create(GrepUnionResultSchema, {
        result: {
          case: "count",
          value: create(GrepCountResultSchema, {
            counts: matches.map(m => create(GrepFileCountSchema, { file: m.file, count: m.matches.length })),
            totalFiles: matches.length,
            totalMatches: matches.reduce((sum, m) => sum + m.matches.length, 0),
            clientTruncated,
            ripgrepTruncated: false,
          }),
        },
      })
      : outputMode === "files_with_matches"
        ? create(GrepUnionResultSchema, {
          result: {
            case: "files",
            value: create(GrepFilesResultSchema, {
              files: matches.map(m => m.file),
              totalFiles: matches.length,
              clientTruncated,
              ripgrepTruncated: false,
            }),
          },
        })
        : create(GrepUnionResultSchema, {
          result: {
            case: "content",
            value: create(GrepContentResultSchema, {
              matches: matches.map(m => create(GrepFileMatchSchema, { file: m.file, matches: m.matches })),
              totalLines: matches.reduce((sum, m) => sum + m.matches.length, 0),
              totalMatchedLines: matches.reduce((sum, m) => sum + m.matches.length, 0),
              clientTruncated,
              ripgrepTruncated: false,
            }),
          },
        });
    return execBytes(execMsg, "grepResult", create(GrepResultSchema, {
      result: {
        case: "success",
        value: create(GrepSuccessSchema, {
          pattern: args.pattern,
          path: root,
          outputMode,
          workspaceResults: { [relative(process.cwd(), root) || root]: result },
        }),
      },
    }));
  } catch (err) {
    return grepError(execMsg, errorText(err));
  }
}
