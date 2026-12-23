import { Call, Events } from "@wailsio/runtime";

/** What Go tells the window: internal/ui/bridge.go. All words come ready from there. */
export interface State {
  version: string;
  subject: string;
  preset: string;
  /** Only the beginning of the code. */
  ticket: string;
  asksForCode: boolean;
  status: string;
  tone: "idle" | "work" | "ok" | "fail";
  busy: boolean;
  /** «Сбой сейчас» is being recorded. It works while the window is busy with something else. */
  fault: boolean;
  /** Step of the VPN comparison, 0 when there is none. */
  step: number;
  /** The comparison waits for the VPN: the same button takes the second step by hand. */
  stepWait: boolean;
  wizardButton: string;
  /** The comparison offers to try our VPN tunnel; the wizard's own button skips it. */
  tunnelButton: string;
  extras: Extra[];
  delivery: string;
  /** The newest first. */
  journal: { at: string; lines: string[] }[];
  /** Reports of this window, the newest first. */
  reports: Ready[];
  update: string;
}

export interface Ready {
  id: string;
  title: string;
  /** What became of it. */
  where: string;
  sha256: string;
}

export interface Extra {
  id: string;
  title: string;
  /** A question to answer with yes first. */
  ask: string;
  enabled: boolean;
}

/** Methods that return a string return words to show, or nothing. */
export interface Bridge {
  State(): Promise<State>;
  Report(id: string): Promise<{ id: string; source: string }>;
  Check(): Promise<void>;
  Fault(): Promise<void>;
  CompareVPN(): Promise<void>;
  TryTunnel(): Promise<void>;
  RunExtra(id: string, agreed: boolean): Promise<string>;
  UseCode(text: string): Promise<string>;
  PasteCode(): Promise<string>;
  CopyJSON(id: string): Promise<string>;
  SaveJSON(id: string): Promise<string>;
  OpenUpdate(): Promise<string>;
  /** Calls back after every change; returns how to stop. */
  onChange(call: () => void): () => void;
}

const go = (method: string) => (...args: unknown[]) => Call.ByName(`connection-doctor/internal/ui.Bridge.${method}`, ...args);

export const wails: Bridge = {
  State: go("State"),
  Report: go("Report"),
  Check: go("Check"),
  Fault: go("Fault"),
  CompareVPN: go("CompareVPN"),
  TryTunnel: go("TryTunnel"),
  RunExtra: go("RunExtra"),
  UseCode: go("UseCode"),
  PasteCode: go("PasteCode"),
  CopyJSON: go("CopyJSON"),
  SaveJSON: go("SaveJSON"),
  OpenUpdate: go("OpenUpdate"),
  onChange: (call) => Events.On("changed", call),
};
