import { describe, expect, test } from "bun:test";
import { setWindowsElevationProbeForTests, WindowsSchtasksError, WINDOWS_SCHTASKS_CREATE_ACCESS_DENIED_MARKER } from "../../src/lib/windows-elevation";
import { rollbackWindowsSchedulerTaskOwnedByAttempt, schtasks, schtasksErrorDetail, startWindowsSchedulerService, windowsSchedulerStartRecovery, type WindowsSchedulerTaskProbe } from "../../src/service/windows-scheduler";
import { isWindowsSchedulerEndBenign } from "../../src/service/windows-ops";
import { buildWindowsTaskXml } from "../../src/service/windows-taskxml";

const task = "opencodex-proxy";
// Literal CP949 bytes; UTF-8 decoding corrupts the child's diagnostic before formatting.
const stderr = Buffer.from("bfa1b7af3a20bed7bcbcbdbab0a120b0c5baceb5c7befabdc0b4cfb4d92e", "hex");
const deleteArgs = ["/delete", "/tn", task, "/f"];

function failure(status = 1, output = stderr) {
  return Object.assign(new Error(`Command failed: schtasks.exe\n${output.toString("utf8")}`), {
    status, stderr: output, stdout: Buffer.alloc(0),
  });
}

function failedCommand(args: string[], error: Error, state: WindowsSchedulerTaskProbe = { status: "present" }) {
  try {
    schtasks(args, { run: () => { throw error; }, probeTask: () => state });
  } catch (cause) {
    expect(cause).toBeInstanceOf(WindowsSchtasksError);
    return cause as WindowsSchtasksError;
  }
  throw new Error("Expected Task Scheduler failure");
}

describe("Task Scheduler failure diagnostics (#7772)", () => {
  test("delete exit 1 with a surviving task gives the exact elevated command without child stderr", () => {
    const error = failedCommand(deleteArgs, failure());
    expect(error.reason).toBe("access-denied");
    expect(error.message).toBe("Windows access denied while running Task Scheduler. Run this command from an elevated terminal (Run as administrator): schtasks /delete /tn opencodex-proxy /f");
    expect(error.message).not.toContain("\uFFFD");
    expect(error.machineMarker).toBeNull();
  });

  for (const operation of ["/delete", "/run", "/end"]) {
    test(`${operation} explicit denial names elevation rather than install recovery`, () => {
      const args = [operation, "/tn", task, ...(operation === "/delete" ? ["/f"] : [])];
      const error = failedCommand(args, failure(1, Buffer.from("ERROR: Access is denied.")));
      expect(error.reason).toBe("access-denied");
      expect(error.message).toContain("from an elevated terminal (Run as administrator)");
      expect(error.message).toContain(`schtasks ${args.join(" ")}`);
      expect(error.message).not.toContain("normally registers without elevation");
      expect(error.message).not.toContain(WINDOWS_SCHTASKS_CREATE_ACCESS_DENIED_MARKER);
    });
  }

  for (const state of [{ status: "absent" }, { status: "unknown", detail: "query failed" }] as const) {
    test(`delete exit 1 with task ${state.status} fails without claiming access denial`, () => {
      const error = failedCommand(deleteArgs, failure(), state);
      expect(error.reason).toBe("other");
      expect(error.message).toBe("Task Scheduler command failed (exit code 1): schtasks /delete /tn opencodex-proxy /f");
    });
  }

  test("non-permission failures across install/start/stop/query suppress child stderr", () => {
    for (const operation of ["/create", "/run", "/end", "/query", "/delete"]) {
      const error = failedCommand([operation, "/tn", task], failure(2));
      expect(error.reason).toBe("other");
      expect(error.message).toBe(`Task Scheduler command failed (exit code 2): schtasks ${operation} /tn ${task}`);
    }
  });

  test("foreign tasks never receive the owned-delete exit-code fallback", () => {
    expect(failedCommand(["/delete", "/tn", "other-task", "/f"], failure()).reason).toBe("other");
  });

  test("a failed presence probe cannot replace the original delete failure", () => {
    expect(() => schtasks(deleteArgs, {
      run: () => { throw failure(); },
      probeTask: () => { throw new Error("probe unavailable"); },
    })).toThrow("Task Scheduler command failed (exit code 1)");
  });

  test("already-stopped end remains benign without echoing the child diagnostic", () => {
    const error = failedCommand(["/end", "/tn", task], failure(1, Buffer.from("ERROR: There is no running instance of the task. (0x41330)")));
    expect(isWindowsSchedulerEndBenign(error)).toBe(true);
    expect(error.message).not.toContain("Command failed");
  });

  test("successful operations do not run a presence probe", () => {
    expect(schtasks(deleteArgs, {
      run: args => { expect(args).toEqual(deleteArgs); return "ok"; },
      probeTask: () => { throw new Error("unexpected probe"); },
    })).toBe("ok");
  });

  test("presence-probe diagnostics also suppress raw child stderr", () => {
    expect(schtasksErrorDetail(failure())).toBe("Task Scheduler command failed (exit code 1): schtasks /query");
  });

  test("a replacing create recognizes the same Korean CP949 denial as a fresh one, whatever the token state (#9253)", () => {
    const replaceArgs = ["/create", "/tn", task, "/xml", "C:\\stage\\task.xml", "/f"];
    // The complete CP949 denial the fresh create already recognizes (#9278), CRLF-terminated as schtasks writes it.
    const koreanDenial = Buffer.from("bfc0b7f93a20bed7bcbcbdbab0a120b0c5baceb5c7befabdc0b4cfb4d92e0d0d0a", "hex");
    // Unknown token state: the exit status alone proves nothing, so only the diagnostic itself can.
    setWindowsElevationProbeForTests(() => null);
    try {
      expect(failedCommand(replaceArgs, failure(1, koreanDenial)).reason).toBe("access-denied");
      expect(failedCommand(replaceArgs, failure(1, Buffer.from("ERROR: The task XML is malformed."))).reason).toBe("other");
    } finally {
      setWindowsElevationProbeForTests(null);
    }
  });
});

describe("Windows Scheduler start recovery (#9038)", () => {
  const runFailure = () => failedCommand(["/run", "/tn", task], failure(1, Buffer.from("ERROR: The system cannot find the file specified.")));

  test("proven absence returns install guidance after the start attempt fails", () => {
    expect(windowsSchedulerStartRecovery(runFailure(), () => ({ status: "absent" })))
      .toBe("Service is not installed (Task Scheduler). Run 'ocx service install' first.");
  });

  for (const state of [{ status: "present" }, { status: "unknown", detail: "query failed" }] as const) {
    test(`gives no install advice when the registration is ${state.status}`, () => {
      expect(windowsSchedulerStartRecovery(runFailure(), () => state)).toBeNull();
    });
  }

  test("explicit permission and other command failures do not query registration", () => {
    const probe = () => { throw new Error("unexpected registration probe"); };
    const denied = failedCommand(["/run", "/tn", task], failure(1, Buffer.from("ERROR: Access is denied.")));
    expect(windowsSchedulerStartRecovery(denied, probe)).toBeNull();
    expect(windowsSchedulerStartRecovery(failedCommand(["/end", "/tn", task], failure()), probe)).toBeNull();
  });

  test("the start runs once and only a confirmed missing registration becomes advice", () => {
    let starts = 0;
    const missing = runFailure();
    const advice = startWindowsSchedulerService(() => { starts++; throw missing; }, error => windowsSchedulerStartRecovery(error, () => ({ status: "absent" })));
    expect(advice).toBe("Service is not installed (Task Scheduler). Run 'ocx service install' first.");
    expect(starts).toBe(1);
    expect(startWindowsSchedulerService(() => { starts++; })).toBeNull();
    expect(starts).toBe(2);
    // A present or unreadable registration rethrows the original Scheduler error, unchanged.
    for (const state of [{ status: "present" }, { status: "unknown", detail: "query failed" }] as const) {
      expect(() => startWindowsSchedulerService(() => { throw missing; }, error => windowsSchedulerStartRecovery(error, () => state)))
        .toThrow(missing);
    }
  });
});

describe("fresh scheduler rollback without UAC (#9038)", () => {
  for (const residual of [{ status: "present" }, { status: "unknown", detail: "unreadable" }, { status: "absent" }] as const) {
    test(`reads back a failed ordinary deletion when the residual task is ${residual.status}`, async () => {
      const calls: string[] = [];
      const nonce = "rollback-attempt";
      const result = await rollbackWindowsSchedulerTaskOwnedByAttempt(nonce, task, {
        queryXml: () => buildWindowsTaskXml("wrapper.cmd", "launcher.vbs", nonce, "S-1-5-21-111-222-333-1001"),
        deleteTask: args => {
          expect(args).toEqual(deleteArgs);
          calls.push("delete");
          throw new Error("delete denied");
        },
        elevateDeleteTask: async () => { calls.push("UAC"); },
        probe: () => { calls.push("probe"); return residual; },
      });

      expect(calls).toEqual(["delete", "probe"]);
      if (residual.status === "absent") {
        expect(result).toBeNull();
      } else {
        expect(result).toContain("Rollback deletion failed: delete denied");
        expect(result).toContain(residual.status === "present" ? "still present after rollback" : "task presence is unknown");
      }
    });
  }
});
