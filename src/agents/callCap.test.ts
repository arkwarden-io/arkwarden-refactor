import { describe, expect, it } from "vitest";
import {
  CallCapExceededError,
  createCallCap,
  RUN_CALL_CAP_INPUT,
  resolveRunCallCap,
} from "#app/agents/callCap";

describe("createCallCap", () => {
  it("is not reached below the limit and reached on the limit-th call", () => {
    const cap = createCallCap(3);
    expect(cap.observe()).toBe(false);
    expect(cap.observe()).toBe(false);
    expect(cap.exhausted()).toBe(false);
    expect(cap.observe()).toBe(true);
    expect(cap.used()).toBe(3);
    expect(cap.exhausted()).toBe(true);
  });

  it("counts a call with an id once, however often the runtime repeats it", () => {
    const cap = createCallCap(2);
    expect(cap.observe("msg_1")).toBe(false);
    expect(cap.observe("msg_1")).toBe(false);
    expect(cap.used()).toBe(1);
    expect(cap.observe("msg_2")).toBe(true);
  });

  it("counts every call that has no id", () => {
    const cap = createCallCap(5);
    cap.observe();
    cap.observe();
    expect(cap.used()).toBe(2);
  });

  it("says what stopped the run and how to change it", () => {
    const cap = createCallCap(1);
    cap.observe();
    expect(cap.gap()).toContain("1 of 1 model calls");
    expect(cap.gap()).toContain("INCOMPLETE");
    expect(cap.gap()).toContain(`\`${RUN_CALL_CAP_INPUT}\``);
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses %s rather than build a cap that never trips", (n) => {
    expect(() => createCallCap(n)).toThrow(RangeError);
  });

  it("is an Error carrying a stable code", () => {
    const err = new CallCapExceededError("x");
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("CALL_CAP_EXCEEDED");
  });
});

describe("resolveRunCallCap", () => {
  it("is no cap when the input is unset, which is the default", () => {
    expect(resolveRunCallCap(undefined)).toBeUndefined();
  });

  it("is no cap for 0, the explicit way to leave it off", () => {
    expect(resolveRunCallCap(0)).toBeUndefined();
  });

  it("is a cap of the stated size otherwise", () => {
    expect(resolveRunCallCap(40)?.limit).toBe(40);
  });
});
