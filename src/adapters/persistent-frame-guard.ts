import type { AdapterEvent, OcxUsage } from "../types";
import { persistentProtocolError } from "./anthropic-persistent";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export class PersistentFrameGuard {
  private errorEvent = false;
  constructor(readonly managed: boolean) {}

  skip(line: string): "continue" {
    this.errorEvent ||= /^event:\s*error\s*$/.test(line);
    return "continue";
  }

  issue(frame: unknown, usage: OcxUsage | undefined) {
    if (!this.managed) return;
    if (record(frame)) {
      if (record(frame.response) && frame.response.error) return persistentProtocolError("Error inside a provider response", usage);
      if (!this.errorEvent || (frame.error ?? frame.last_error) != null) return;
    } else if (frame === null && !this.errorEvent) return;
    return persistentProtocolError("Malformed provider stream frame", usage);
  }

  /** Throws when a managed stream ends inside a character. */
  closeText(decoder: TextDecoder): void {
    if (this.managed) decoder.decode();
  }

  end(event: AdapterEvent, clear: boolean, usage: OcxUsage | undefined): AdapterEvent {
    if (!this.managed || clear && !this.errorEvent) return event;
    return persistentProtocolError("The stream ended without a confirmed finish", usage);
  }
}
