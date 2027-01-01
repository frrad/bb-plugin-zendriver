import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const DIRECTIVE_NAME = "zendriver-preview";
export const VIEWPORT_WIDTH = 1280;
export const VIEWPORT_HEIGHT = 720;

export const threadIdSchema = z.string().min(1).max(160);
export const sessionIdSchema = z.string().uuid();
export const hostIdSchema = z.string().min(1).max(160);
export const profileNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, "Profile name must be alphanumeric with . _ -");

export const controlModeSchema = z.enum(["agent", "human"]);
export const triggerRulesSchema = z.array(z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
  when: z.strictObject({
    hostname: z.string().max(253).regex(/^[a-z0-9.-]+$/),
    pathPrefix: z.string().max(1024).startsWith("/").optional(),
    visibleSelector: z.string().trim().min(1).max(512),
  }),
  action: z.literal("takeover"),
})).max(32).refine(
  (rules) => new Set(rules.map((rule) => rule.id)).size === rules.length,
  "Trigger IDs must be unique",
);
const triggerEventSchema = z.strictObject({
  id: z.string().uuid(),
  ruleId: z.string().min(1).max(64),
  action: z.literal("takeover"),
});
export const controlStateSchema = z.strictObject({
  controlMode: controlModeSchema,
  controlRevision: z.number().int().nonnegative(),
  trigger: triggerEventSchema.nullable(),
});
export type ControlState = z.infer<typeof controlStateSchema>;
export const sessionStateSchema = z.enum(["ready", "stopped", "closed"]);
export const previewSizeSchema = z.enum(["thumbnail", "full"]);

export const sessionSchema = z
  .object({
    id: sessionIdSchema,
    threadId: threadIdSchema,
    hostId: hostIdSchema,
    profile: z.string().min(1).max(80),
    ephemeral: z.boolean(),
    state: sessionStateSchema,
    controlMode: controlModeSchema,
    controlRevision: controlStateSchema.shape.controlRevision.optional(),
    trigger: triggerEventSchema.nullable().optional(),
    createdAt: z.number().int(),
    expiresAt: z.number().int(),
  })
  .strict();

export type SessionInfo = z.infer<typeof sessionSchema>;

export const previewFrameSchema = z
  .object({
    sequence: z.number().int().positive(),
    mimeType: z.literal("image/jpeg"),
    data: z.string().min(1).max(900_000),
    width: z.number().positive(),
    height: z.number().positive(),
    url: z.string().max(2000),
    title: z.string().max(300),
  })
  .strict();

export type PreviewFrame = z.infer<typeof previewFrameSchema>;

export const tabInfoSchema = z
  .object({
    index: z.number().int().nonnegative(),
    active: z.boolean(),
    url: z.string().max(2000),
    title: z.string().max(300),
  })
  .strict();

export const screenshotResultSchema = z
  .object({
    path: z.string().min(1),
    mimeType: z.literal("image/jpeg"),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();

export const actionResultSchema = z
  .object({
    ok: z.boolean(),
    url: z.string().max(2000),
    title: z.string().max(300),
    text: z.string().max(200_000).optional(),
    screenshot: screenshotResultSchema.optional(),
    tabs: z.array(tabInfoSchema).max(64).optional(),
    interruption: z.strictObject({
      trigger: triggerEventSchema.nullable(),
      commandRan: z.boolean(),
    }).optional(),
  })
  .strict();

export type ActionResult = z.infer<typeof actionResultSchema>;

export const recordedKeystrokeSchema = z
  .object({
    key: z.string().min(1).max(64),
    code: z.string().max(64).optional(),
    text: z.string().max(32).optional(),
    modifiers: z.number().int().min(0).max(15).optional(),
    delayMs: z.number().min(0).max(2000),
    holdMs: z.number().min(0).max(2000).optional(),
  })
  .strict();

export type RecordedKeystroke = z.infer<typeof recordedKeystrokeSchema>;

export const humanInputActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("click"),
      x: z.number().min(0).max(4096),
      y: z.number().min(0).max(4096),
      button: z.enum(["left", "right", "middle"]).default("left"),
      clickCount: z.number().int().min(1).max(3).default(1),
      holdMs: z.number().min(0).max(5000).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("drag"),
      fromX: z.number().min(0).max(4096),
      fromY: z.number().min(0).max(4096),
      toX: z.number().min(0).max(4096),
      toY: z.number().min(0).max(4096),
      button: z.enum(["left", "right", "middle"]).default("left"),
      steps: z.number().int().min(2).max(40).default(12),
    })
    .strict(),
  z
    .object({
      kind: z.literal("wheel"),
      x: z.number().min(0).max(4096),
      y: z.number().min(0).max(4096),
      deltaX: z.number().min(-4000).max(4000),
      deltaY: z.number().min(-4000).max(4000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("text"),
      text: z.string().min(1).max(4096),
      submit: z.boolean().default(false),
      instant: z.boolean().default(false),
      keystrokes: z.array(recordedKeystrokeSchema).max(512).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("key"),
      key: z.string().min(1).max(64),
      code: z.string().max(64).optional(),
      text: z.string().max(32).optional(),
      modifiers: z.number().int().min(0).max(15).optional(),
      holdMs: z.number().min(0).max(5000).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("goto"),
      url: z.string().min(1).max(2048),
    })
    .strict(),
  z.object({ kind: z.literal("back") }).strict(),
  z.object({ kind: z.literal("forward") }).strict(),
  z.object({ kind: z.literal("reload") }).strict(),
]);

export type HumanInputAction = z.infer<typeof humanInputActionSchema>;

export const agentCommandSchema = z.discriminatedUnion("cmd", [
  z.object({ cmd: z.literal("goto"), url: z.string().min(1).max(2048) }).strict(),
  z.object({ cmd: z.literal("back") }).strict(),
  z.object({ cmd: z.literal("forward") }).strict(),
  z.object({ cmd: z.literal("reload") }).strict(),
  z
    .object({
      cmd: z.literal("snapshot"),
      maxNodes: z.number().int().min(20).max(2000).default(400),
    })
    .strict(),
  z
    .object({
      cmd: z.literal("click"),
      ref: z.string().min(1).max(64).optional(),
      selector: z.string().min(1).max(500).optional(),
      text: z.string().min(1).max(200).optional(),
      x: z.number().min(0).max(4096).optional(),
      y: z.number().min(0).max(4096).optional(),
    })
    .strict(),
  z
    .object({
      cmd: z.literal("type"),
      ref: z.string().min(1).max(64).optional(),
      selector: z.string().min(1).max(500).optional(),
      text: z.string().max(16_000),
      clear: z.boolean().default(false),
      submit: z.boolean().default(false),
      instant: z.boolean().default(false),
    })
    .strict(),
  z.object({ cmd: z.literal("press"), key: z.string().min(1).max(64) }).strict(),
  z
    .object({
      cmd: z.literal("scroll"),
      direction: z.enum(["up", "down", "left", "right"]).default("down"),
      amount: z.number().int().min(50).max(4000).default(500),
    })
    .strict(),
  z.object({ cmd: z.literal("wait"), ms: z.number().int().min(50).max(30_000).default(1000) }).strict(),
  z.object({ cmd: z.literal("eval"), expression: z.string().min(1).max(32_000) }).strict(),
  z
    .object({
      cmd: z.literal("screenshot"),
      quality: z.number().int().min(20).max(95).default(75),
      maxEdge: z.number().int().min(320).max(1920).default(1280),
    })
    .strict(),
  z.object({ cmd: z.literal("tabs") }).strict(),
  z.object({ cmd: z.literal("new_tab"), url: z.string().min(1).max(2048).default("about:blank") }).strict(),
  z.object({ cmd: z.literal("switch_tab"), index: z.number().int().nonnegative() }).strict(),
]);

export type AgentCommand = z.infer<typeof agentCommandSchema>;

/** Server <-> Host daemon RPC contract */
export const hostContract = defineRpcContract({
  prepare: {
    input: z
      .object({
        browserPath: z.string().max(512).optional(),
      })
      .strict(),
    output: z
      .object({
        ready: z.literal(true),
        pythonPath: z.string(),
        chromePath: z.string(),
        xvfbPath: z.string().nullable(),
      })
      .strict(),
  },
  open: {
    input: z
      .object({
        sessionId: sessionIdSchema,
        profile: z.string().min(1).max(80),
        ephemeral: z.boolean(),
        browserPath: z.string().max(512).optional(),
        useXvfb: z.boolean().default(true),
        ignoreGpuBlocklist: z.boolean().default(true),
        triggers: triggerRulesSchema.default([]),
      })
      .strict(),
    output: z
      .object({
        url: z.string().max(2000),
        title: z.string().max(300),
      })
      .strict(),
  },
  command: {
    input: z
      .object({
        sessionId: sessionIdSchema,
        action: agentCommandSchema,
        timeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
      })
      .strict(),
    output: actionResultSchema,
  },
  humanInput: {
    input: z
      .object({
        sessionId: sessionIdSchema,
        action: humanInputActionSchema,
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        url: z.string().max(2000),
        title: z.string().max(300),
        copiedText: z.string().max(100_000).optional(),
      })
      .strict(),
  },
  controlState: {
    input: z.object({ sessionId: sessionIdSchema }).strict(),
    output: controlStateSchema,
  },
  setControlMode: {
    input: z.strictObject({
      sessionId: sessionIdSchema,
      controlMode: controlModeSchema,
      expectedTriggerId: z.string().uuid().optional(),
    }),
    output: controlStateSchema,
  },
  preview: {
    input: z
      .object({
        sessionId: sessionIdSchema,
        afterSequence: z.number().int().nonnegative(),
        afterControlRevision: z.number().int().nonnegative().optional(),
        waitMs: z.number().int().min(0).max(10_000),
        size: previewSizeSchema,
      })
      .strict(),
    output: z
      .object({
        frame: previewFrameSchema.nullable(),
        control: controlStateSchema.optional(),
      })
      .strict(),
  },
  close: {
    input: z.object({ sessionId: sessionIdSchema }).strict(),
    output: z.null(),
  },
});

/** Frontend <-> Server RPC contract */
export const appRpcContract = defineRpcContract({
  preview: {
    input: z
      .object({
        threadId: threadIdSchema,
        sessionId: sessionIdSchema,
        afterSequence: z.number().int().nonnegative().default(0),
        afterControlRevision: z.number().int().nonnegative().optional(),
        size: previewSizeSchema.default("thumbnail"),
      })
      .strict(),
    output: z
      .object({
        session: sessionSchema,
        frame: previewFrameSchema.nullable(),
      })
      .strict(),
  },
  setControlMode: {
    input: z
      .object({
        threadId: threadIdSchema,
        sessionId: sessionIdSchema,
        controlMode: controlModeSchema,
        expectedTriggerId: z.string().uuid().optional(),
      })
      .strict(),
    output: sessionSchema,
  },
  humanInput: {
    input: z
      .object({
        threadId: threadIdSchema,
        sessionId: sessionIdSchema,
        action: humanInputActionSchema,
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        url: z.string().max(2000),
        title: z.string().max(300),
        copiedText: z.string().max(100_000).optional(),
      })
      .strict(),
  },
  close: {
    input: z
      .object({
        threadId: threadIdSchema,
        sessionId: sessionIdSchema,
      })
      .strict(),
    output: sessionSchema,
  },
});
