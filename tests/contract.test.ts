import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  actionResultSchema,
  agentCommandSchema,
  appRpcContract,
  hostContract,
  humanInputActionSchema,
} from "../src/contract.ts";

describe("humanInputActionSchema", () => {
  it("accepts click with measured holdMs", () => {
    const parsed = humanInputActionSchema.parse({
      kind: "click",
      x: 420,
      y: 256,
      button: "left",
      clickCount: 1,
      holdMs: 83,
    });
    assert.equal(parsed.kind, "click");
    if (parsed.kind === "click") {
      assert.equal(parsed.holdMs, 83);
    }
  });

  it("rejects out-of-range holdMs", () => {
    assert.throws(() =>
      humanInputActionSchema.parse({
        kind: "click",
        x: 10,
        y: 10,
        holdMs: 9999,
      }),
    );
  });

  it("accepts desktop keystroke with code, text, modifiers, and holdMs", () => {
    const parsed = humanInputActionSchema.parse({
      kind: "key",
      key: "a",
      code: "KeyA",
      modifiers: 2,
    });
    assert.equal(parsed.kind, "key");
    if (parsed.kind === "key") {
      assert.equal(parsed.modifiers, 2);
      assert.equal(parsed.text, undefined);
    }
  });

  it("accepts text with recorded keystrokes and instant flag", () => {
    const parsed = humanInputActionSchema.parse({
      kind: "text",
      text: "hi",
      submit: false,
      instant: false,
      keystrokes: [
        { key: "h", code: "KeyH", text: "h", modifiers: 0, delayMs: 0, holdMs: 62 },
        { key: "i", code: "KeyI", text: "i", modifiers: 0, delayMs: 94, holdMs: 55 },
      ],
    });
    assert.equal(parsed.kind, "text");
    if (parsed.kind === "text") {
      assert.equal(parsed.keystrokes?.length, 2);
      assert.equal(parsed.instant, false);
    }
  });

  it("defaults instant to false on text action", () => {
    const parsed = humanInputActionSchema.parse({
      kind: "text",
      text: "hello",
    });
    assert.equal(parsed.kind, "text");
    if (parsed.kind === "text") {
      assert.equal(parsed.instant, false);
      assert.equal(parsed.submit, false);
    }
  });
});

describe("agentCommandSchema", () => {
  it("defaults type.instant to false and accepts instant: true", () => {
    const def = agentCommandSchema.parse({ cmd: "type", text: "abc" });
    assert.equal(def.cmd, "type");
    if (def.cmd === "type") assert.equal(def.instant, false);

    const inst = agentCommandSchema.parse({ cmd: "type", text: "abc", instant: true });
    assert.equal(inst.cmd, "type");
    if (inst.cmd === "type") assert.equal(inst.instant, true);
  });
});

describe("humanInput output schemas", () => {
  it("allows optional copiedText in hostContract and appRpcContract", () => {
    const payload = { ok: true, url: "https://example.com", title: "Example", copiedText: "secret" };
    assert.equal(hostContract.humanInput.output.parse(payload).copiedText, "secret");
    assert.equal(appRpcContract.humanInput.output.parse(payload).copiedText, "secret");
  });
});

describe("actionResultSchema challenge detection", () => {
  it("accepts an optional anti-bot challenge with a known vendor", () => {
    const parsed = actionResultSchema.parse({
      ok: true,
      url: "https://www.chewy.com/",
      title: "",
      challenge: { vendor: "kasada", status: 429 },
    });
    assert.equal(parsed.challenge?.vendor, "kasada");
    assert.equal(hostContract.command.output.safeParse(parsed).success, true);
  });

  it("omits challenge on ordinary pages and rejects unknown vendors", () => {
    assert.equal(actionResultSchema.safeParse({ ok: true, url: "https://example.com", title: "x" }).success, true);
    assert.equal(
      actionResultSchema.safeParse({ ok: true, url: "u", title: "", challenge: { vendor: "acme", status: 1 } }).success,
      false,
    );
  });
});
