import { describe, expect, it } from "vitest";
import { parseFEvent } from "./fevents";

describe("parseFEvent", () => {
  const now = new Date("2026-12-14T15:00:00Z");
  it("accepts known types and stamps the arrival time", () => {
    expect(parseFEvent({ type: "open", id: "F1", at: "fake" }, now)).toMatchObject({ type: "open", id: "F1", at: "2026-12-14T15:00:00.000Z" });
  });
  it("rejects unknown types, arrays and huge bodies", () => {
    expect(typeof parseFEvent({ type: "hack" }, now)).toBe("string");
    expect(typeof parseFEvent([1], now)).toBe("string");
    expect(typeof parseFEvent({ type: "status", pad: "x".repeat(5000) }, now)).toBe("string");
  });
});
