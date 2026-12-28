import { describe, expect, it } from "vitest";
import { systemdQuote, xmlEscape } from "../utils/service-quoting.js";

describe("service quoting", () => {
  it("escapes every XML special character for a plist string", () => {
    expect(xmlEscape(`a&b<c>d"e'f`)).toBe("a&amp;b&lt;c&gt;d&quot;e&apos;f");
  });

  it("quotes one systemd word, doubling % and, in ExecStart, $", () => {
    expect(systemdQuote("/mnt/c/Program Files/x\\y\"z%")).toBe("\"/mnt/c/Program Files/x\\\\y\\\"z%%\"");
    expect(systemdQuote("$HOME", true)).toBe("\"$$HOME\"");
    expect(systemdQuote("$HOME")).toBe("\"$HOME\"");
  });
});
