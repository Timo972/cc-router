import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { installProcessGuards } from "../proxy/process-guards.js";

describe("installProcessGuards", () => {
  it("logs an unhandled rejection instead of letting it end the process", () => {
    const proc = new EventEmitter();
    const log = vi.fn();
    installProcessGuards(proc, log);

    proc.emit("unhandledRejection", new TypeError("Cannot read properties of undefined (reading 'map')"), Promise.resolve());

    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toContain("TypeError: Cannot read properties of undefined (reading 'map')");
  });

  it("describes a rejection reason that is not an Error", () => {
    const proc = new EventEmitter();
    const log = vi.fn();
    installProcessGuards(proc, log);

    proc.emit("unhandledRejection", "plain string reason", Promise.resolve());
    proc.emit("unhandledRejection", undefined, Promise.resolve());

    expect(log.mock.calls[0]![0]).toContain("plain string reason");
    expect(log.mock.calls[1]![0]).toContain("undefined");
  });

  it("installs its listener only once per process", () => {
    const proc = new EventEmitter();
    const log = vi.fn();
    installProcessGuards(proc, log);
    installProcessGuards(proc, log);

    expect(proc.listenerCount("unhandledRejection")).toBe(1);
  });

  it("leaves the real process alone until it is asked to guard it", () => {
    expect(process.listeners("unhandledRejection").some(listener => listener.name === "logUnhandledRejection")).toBe(false);
  });
});
