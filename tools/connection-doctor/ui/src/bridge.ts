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
  /** Step of the VPN comparison, 0 when there is none. */
  step: number;
  /** The comparison waits for the VPN: the same button takes the second step by hand. */
  stepWait: boolean;
  wizardButton: string;
  extras: Extra[];
  delivery: string;
  /** The newest first. */
  journal: { at: string; lines: string[] }[];
  /** Number of the last report, 0 before the first one. */
  report: number;
  update: string;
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
  Report(): Promise<{ number: number; source: string }>;
  Check(): Promise<void>;
  Fault(): Promise<void>;
  CompareVPN(): Promise<void>;
  RunExtra(id: string, agreed: boolean): Promise<string>;
  UseCode(text: string): Promise<string>;
  PasteCode(): Promise<string>;
  Copy(): Promise<string>;
  Save(): Promise<string>;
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
  RunExtra: go("RunExtra"),
  UseCode: go("UseCode"),
  PasteCode: go("PasteCode"),
  Copy: go("Copy"),
  Save: go("Save"),
  OpenUpdate: go("OpenUpdate"),
  onChange: (call) => Events.On("changed", call),
};
