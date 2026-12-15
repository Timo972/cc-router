import { afterEach, describe, expect, it, vi } from "vitest";
import { validateToken } from "../utils/token-validator.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A fetch that never answers: it settles only when its signal aborts. */
function hangingFetch() {
  return vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
}

describe("validateToken", () => {
  it("bounds the validation request with a 15s timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200 }) as Response);
    vi.stubGlobal("fetch", fetchMock);

    await expect(validateToken("sk-ant-oat01-x")).resolves.toEqual({ valid: true });
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(fetchMock.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("gives up on a hanging API with a clear timeout reason", async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(5));
    vi.stubGlobal("fetch", hangingFetch());

    const result = await validateToken("sk-ant-oat01-x");
    expect(result.valid).toBe(false);
    if (result.valid) return;
    expect(result.reason).toBe("Timed out after 15s waiting for api.anthropic.com");
    expect(result.diagnostic.classification).toMatchObject({ stage: "token_validation", reason: "timeout" });
  });

  it("still reports other network failures as network errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }));

    const result = await validateToken("sk-ant-oat01-x");
    expect(result).toMatchObject({ valid: false, reason: "Network error: fetch failed" });
  });
});
