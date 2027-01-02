import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent as ReactClipboardEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import * as Tooltip from "@radix-ui/react-tooltip";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { appRpcContract } from "./server";
import type {
  HumanInputAction,
  PreviewFrame,
  RecordedKeystroke,
  SessionInfo,
} from "./src/contract";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { cn } from "@/lib/utils";

const DIRECTIVE_NAME = "zendriver-preview";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PreviewStatus = "connecting" | "live" | "ended" | "unavailable";

interface OverlayTarget {
  threadId: string;
  sessionId: string;
  initialFrame: PreviewFrame | null;
  initialSession: SessionInfo | null;
}

// Simple module-level store for the expanded preview overlay
let activeOverlay: OverlayTarget | null = null;
const overlayListeners = new Set<() => void>();
const presentedTriggers = new Map<string, string>();

function rememberPresentedTrigger(sessionId: string, triggerId: string) {
  presentedTriggers.delete(sessionId);
  presentedTriggers.set(sessionId, triggerId);
  const oldest = presentedTriggers.keys().next().value;
  if (presentedTriggers.size > 128 && oldest) presentedTriggers.delete(oldest);
}

function setOverlay(target: OverlayTarget | null) {
  activeOverlay = target;
  for (const listener of Array.from(overlayListeners)) listener();
}

function subscribeOverlay(listener: () => void) {
  overlayListeners.add(listener);
  return () => {
    overlayListeners.delete(listener);
  };
}

function useOverlayTarget(): OverlayTarget | null {
  return useSyncExternalStore(
    subscribeOverlay,
    () => activeOverlay,
    () => null,
  );
}

function subscribeVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState !== "hidden",
    () => true,
  );
}

function useInViewport(): [(el: HTMLElement | null) => void, boolean] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    if (!el || typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver((entries) => {
      for (const entry of entries) setVisible(entry.isIntersecting);
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [el]);
  return [setEl, visible];
}

function formatShortUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
    }
    return raw;
  } catch {
    return raw.slice(0, 80);
  }
}

function displayTitle(frame: PreviewFrame | null): string {
  const t = frame?.title.trim() ?? "";
  return t === "" || t === frame?.url ? "Zendriver Chrome" : t;
}

function useLivePreview(opts: {
  threadId: string;
  sessionId: string;
  enabled: boolean;
  size: "thumbnail" | "full";
  pollFloorMs: number;
  initialFrame: PreviewFrame | null;
  initialSession: SessionInfo | null;
}) {
  const {
    threadId,
    sessionId,
    enabled,
    size,
    pollFloorMs,
    initialFrame,
    initialSession,
  } = opts;
  const rpc = useRpc<typeof appRpcContract>();
  const [frame, setFrame] = useState<PreviewFrame | null>(initialFrame);
  const [session, storeSession] = useState<SessionInfo | null>(initialSession);
  const controlRevisionRef = useRef<number | undefined>(initialSession?.controlRevision);
  const setSession = useCallback((next: SessionInfo) => {
    storeSession((previous) => {
      if (next.state !== "ready") return next;
      if (previous && (
        previous.state !== "ready" ||
        (previous.controlRevision ?? 0) > (next.controlRevision ?? 0)
      )) return previous;
      if (next.controlRevision !== undefined) {
        controlRevisionRef.current = next.controlRevision;
      }
      return next;
    });
  }, []);
  const [status, setStatus] = useState<PreviewStatus>(
    initialFrame ? "live" : "connecting",
  );
  const seqRef = useRef(initialFrame?.sequence ?? 0);
  const terminal = status === "ended" || status === "unavailable";

  useEffect(() => {
    if (!enabled || terminal) return;
    let cancelled = false;
    let timer: number | null = null;
    let failures = 0;

    const tick = async () => {
      const started = Date.now();
      let delay = pollFloorMs;
      try {
        const res = await rpc.call("preview", {
          threadId,
          sessionId,
          afterSequence: seqRef.current,
          ...(controlRevisionRef.current !== undefined
            ? { afterControlRevision: controlRevisionRef.current }
            : {}),
          size,
        });
        if (cancelled) return;
        setSession(res.session);
        if (res.session.state !== "ready") {
          setStatus("ended");
          return;
        }
        failures = 0;
        if (res.frame) {
          seqRef.current = res.frame.sequence;
          setFrame(res.frame);
          setStatus("live");
        }
        delay = Math.max(0, pollFloorMs - (Date.now() - started));
      } catch {
        if (cancelled) return;
        failures += 1;
        if (failures >= 5) {
          setStatus("unavailable");
          return;
        }
        delay = Math.min(1000 * 2 ** failures, 15_000);
      }
      timer = window.setTimeout(() => void tick(), delay);
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [enabled, pollFloorMs, rpc, sessionId, setSession, size, terminal, threadId]);

  return { frame, session, setSession, status };
}

function StatusBadge({
  status,
  controlMode,
}: {
  status: PreviewStatus;
  controlMode?: "agent" | "human";
}) {
  if (status === "live" && controlMode === "human") {
    return (
      <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
        You have control
      </span>
    );
  }
  const labels: Record<PreviewStatus, string> = {
    connecting: "Connecting",
    live: "Live",
    ended: "Ended",
    unavailable: "Unavailable",
  };
  return (
    <span className="shrink-0 text-[11px] text-muted-foreground">
      {labels[status]}
    </span>
  );
}

/** Passive inline chat card rendered for `::zendriver-preview{session="..."}`. */
function ZendriverPreviewCard({
  threadId,
  sessionId,
  source,
}: {
  threadId: string;
  sessionId: string;
  source: string;
}) {
  const docVisible = useDocumentVisible();
  const [refEl, inView] = useInViewport();
  const [expandedCard, setExpandedCard] = useState(true);
  const overlay = useOverlayTarget();
  const isOverlayOpen = overlay?.sessionId === sessionId;
  const regionId = useId();
  const buttonId = useId();

  const { frame, session, status } = useLivePreview({
    threadId,
    sessionId,
    enabled: docVisible && inView && !isOverlayOpen,
    size: "thumbnail",
    pollFloorMs: 450,
    initialFrame: null,
    initialSession: null,
  });

  useEffect(() => {
    const trigger = session?.trigger;
    if (!docVisible || !inView || overlay || activeOverlay || !trigger ||
        session.state !== "ready" || presentedTriggers.get(sessionId) === trigger.id) return;
    rememberPresentedTrigger(sessionId, trigger.id);
    setOverlay({ threadId, sessionId, initialFrame: frame, initialSession: session });
  }, [docVisible, inView, overlay, session, threadId, sessionId, frame]);

  const title = displayTitle(frame);
  const shortUrl = frame ? formatShortUrl(frame.url) : "";

  return (
    <section
      ref={refEl}
      aria-label="Zendriver browser preview"
      title={source}
      className="my-2 overflow-hidden rounded-lg border border-border bg-muted/30"
    >
      <div className="flex w-full items-stretch bg-background/70">
        <button
          type="button"
          id={buttonId}
          aria-expanded={expandedCard}
          aria-controls={regionId}
          onClick={() => setExpandedCard((prev) => !prev)}
          className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-muted/50"
        >
          <Icon name="Globe" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
            <span className="min-w-0 truncate font-medium" title={title}>
              {title}
            </span>
            {shortUrl ? (
              <span
                className="min-w-0 shrink truncate text-[11px] text-muted-foreground"
                title={frame?.url}
              >
                {shortUrl}
              </span>
            ) : null}
          </span>
          {session?.state === "ready" && session.trigger ? (
            <span className="shrink-0 text-xs text-amber-600">Takeover needed</span>
          ) : <StatusBadge status={status} controlMode={session?.controlMode} />}
          <Icon
            name="ChevronDown"
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200",
              expandedCard && "rotate-180",
            )}
          />
        </button>

        {frame || status === "live" ? (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label="Expand browser preview"
            title="Expand / Take over"
            onClick={() =>
              setOverlay({
                threadId,
                sessionId,
                initialFrame: frame,
                initialSession: session,
              })
            }
            className="flex min-h-8 w-9 shrink-0 cursor-pointer items-center justify-center border-l border-border/50 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
          >
            <Icon name="Maximize2" className="size-3.5" />
          </button>
        ) : null}
      </div>

      {expandedCard && (frame || status === "connecting") ? (
        <div
          id={regionId}
          role="region"
          aria-labelledby={buttonId}
          className="border-t border-border bg-background/40 p-2"
        >
          <div
            className="mx-auto w-full max-w-md overflow-hidden rounded-md border border-border/60 bg-background"
            style={{
              aspectRatio: frame ? `${frame.width} / ${frame.height}` : "16 / 9",
            }}
          >
            {frame ? (
              <img
                src={`data:${frame.mimeType};base64,${frame.data}`}
                alt={`Live preview of ${title}`}
                draggable={false}
                className={cn(
                  "block size-full object-contain",
                  status !== "live" && "opacity-60",
                )}
              />
            ) : (
              <div
                role="status"
                aria-busy="true"
                className="flex size-full items-center justify-center text-xs text-muted-foreground"
              >
                Connecting to Chrome…
              </div>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function ZendriverPreviewDirective({
  attributes,
  source,
  message,
}: {
  attributes: Record<string, string | undefined>;
  source: string;
  message: { threadId: string };
}) {
  const sessionId = attributes.session?.trim() ?? "";
  if (!UUID_RE.test(sessionId)) {
    return (
      <div role="alert" className="text-sm text-muted-foreground">
        {DIRECTIVE_NAME} requires a valid session UUID, e.g.{" "}
        <code>
          ::{DIRECTIVE_NAME}
          {'{session="…"}'}
        </code>
      </div>
    );
  }
  return (
    <ZendriverPreviewCard
      threadId={message.threadId}
      sessionId={sessionId}
      source={source}
    />
  );
}

function ActionTip({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  const portalScope = usePortalScopeProps();
  return (
    <Tooltip.Root delayDuration={250}>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          {...portalScope}
          side="bottom"
          sideOffset={6}
          className="z-[60] rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md"
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/** Fullscreen / mobile-drawer overlay with optional Take over interactive fallback. */
function OverlayBody({
  target,
  open,
}: {
  target: OverlayTarget;
  open: boolean;
}) {
  const rpc = useRpc<typeof appRpcContract>();
  const docVisible = useDocumentVisible();
  const [urlDraft, setUrlDraft] = useState(target.initialFrame?.url ?? "");
  const [textDraft, setTextDraft] = useState("");
  const [zoomed, setZoomed] = useState(false);
  const [touchMode, setTouchMode] = useState<"scroll" | "drag">("scroll");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tapDot, setTapDot] = useState<{ xPct: number; yPct: number } | null>(
    null,
  );
  const [dragLine, setDragLine] = useState<{
    x1Pct: number;
    y1Pct: number;
    x2Pct: number;
    y2Pct: number;
  } | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const inputQueueRef = useRef<Promise<void>>(Promise.resolve());
  const draftKeystrokesRef = useRef<
    Array<RecordedKeystroke & { downAt: number }>
  >([]);
  const draftHasPasteRef = useRef(false);
  const mouseDragRef = useRef<{
    startX: number;
    startY: number;
    startClientX: number;
    startClientY: number;
    x1Pct: number;
    y1Pct: number;
    downAt: number;
    moved: boolean;
  } | null>(null);
  const touchStartRef = useRef<{
    startX: number;
    startY: number;
    clientX: number;
    clientY: number;
    x1Pct: number;
    y1Pct: number;
    downAt: number;
    moved: boolean;
  } | null>(null);

  const isHuman = (session?: SessionInfo | null) =>
    session?.controlMode === "human" && session.state === "ready";

  const { frame, session, setSession, status } = useLivePreview({
    threadId: target.threadId,
    sessionId: target.sessionId,
    enabled: docVisible && open,
    size: "full",
    pollFloorMs: 160,
    initialFrame: target.initialFrame,
    initialSession: target.initialSession,
  });

  const interactive = isHuman(session);
  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  useEffect(() => {
    if (open && session?.trigger) rememberPresentedTrigger(target.sessionId, session.trigger.id);
  }, [open, session?.trigger, target.sessionId]);

  useEffect(() => {
    if (frame?.url && document.activeElement?.getAttribute("data-url-input") !== "true") {
      setUrlDraft(frame.url);
    }
  }, [frame?.url]);

  const sendInput = useCallback(
    (action: HumanInputAction) => {
      if (!interactive) return Promise.resolve();
      const next = inputQueueRef.current.then(async () => {
        setError(null);
        try {
          const res = await rpc.call("humanInput", {
            threadId: target.threadId,
            sessionId: target.sessionId,
            action,
          });
          if (res.copiedText && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(res.copiedText).catch(() => {});
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
      inputQueueRef.current = next.catch(() => {});
      return next;
    },
    [interactive, rpc, target.sessionId, target.threadId],
  );

  const toggleTakeover = async () => {
    if (busy || status !== "live") return;
    setBusy(true);
    setError(null);
    try {
      const next = interactive ? "agent" : "human";
      const updated = await rpc.call("setControlMode", {
        threadId: target.threadId,
        sessionId: target.sessionId,
        controlMode: next,
        ...(session?.trigger?.id
          ? { expectedTriggerId: session.trigger.id }
          : {}),
      });
      setSession(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const mapPoint = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img || !frame) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const xPct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const yPct = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return {
      x: Math.round(xPct * frame.width),
      y: Math.round(yPct * frame.height),
      xPct: xPct * 100,
      yPct: yPct * 100,
    };
  };

  const handleMouseDown = (e: ReactMouseEvent<HTMLImageElement>) => {
    if (!interactive || e.button !== 0) return;
    e.preventDefault();
    viewportRef.current?.focus({ preventScroll: true });
    const pt = mapPoint(e.clientX, e.clientY);
    if (!pt) return;
    mouseDragRef.current = {
      startX: pt.x,
      startY: pt.y,
      startClientX: e.clientX,
      startClientY: e.clientY,
      x1Pct: pt.xPct,
      y1Pct: pt.yPct,
      downAt: performance.now(),
      moved: false,
    };
  };

  const handleMouseMove = (e: ReactMouseEvent<HTMLImageElement>) => {
    const drag = mouseDragRef.current;
    if (!interactive || !drag) return;
    const dist = Math.hypot(
      e.clientX - drag.startClientX,
      e.clientY - drag.startClientY,
    );
    if (dist > 6) {
      drag.moved = true;
      const pt = mapPoint(e.clientX, e.clientY);
      if (pt) {
        setDragLine({
          x1Pct: drag.x1Pct,
          y1Pct: drag.y1Pct,
          x2Pct: pt.xPct,
          y2Pct: pt.yPct,
        });
      }
    }
  };

  const handleMouseUp = (e: ReactMouseEvent<HTMLImageElement>) => {
    const drag = mouseDragRef.current;
    mouseDragRef.current = null;
    setDragLine(null);
    if (!interactive || !drag) return;
    const pt = mapPoint(e.clientX, e.clientY);
    if (!pt) return;
    if (drag.moved) {
      void sendInput({
        kind: "drag",
        fromX: drag.startX,
        fromY: drag.startY,
        toX: pt.x,
        toY: pt.y,
        button: "left",
        steps: 12,
      });
    } else {
      const holdMs = Math.round(
        Math.max(10, Math.min(2000, performance.now() - drag.downAt)),
      );
      setTapDot({ xPct: pt.xPct, yPct: pt.yPct });
      window.setTimeout(() => setTapDot(null), 350);
      void sendInput({
        kind: "click",
        x: pt.x,
        y: pt.y,
        button: "left",
        clickCount: 1,
        holdMs,
      });
    }
  };

  const handleMouseLeave = () => {
    mouseDragRef.current = null;
    setDragLine(null);
  };

  const handleViewportWheel = (e: ReactWheelEvent<HTMLImageElement>) => {
    if (!interactive) return;
    e.preventDefault();
    const pt = mapPoint(e.clientX, e.clientY);
    if (!pt) return;
    void sendInput({
      kind: "wheel",
      x: pt.x,
      y: pt.y,
      deltaX: Math.round(e.deltaX),
      deltaY: Math.round(e.deltaY),
    });
  };

  const handleTouchStart = (e: ReactTouchEvent<HTMLImageElement>) => {
    if (!interactive || e.touches.length !== 1) return;
    const t = e.touches[0];
    const pt = mapPoint(t.clientX, t.clientY);
    if (!pt) return;
    touchStartRef.current = {
      startX: pt.x,
      startY: pt.y,
      clientX: t.clientX,
      clientY: t.clientY,
      x1Pct: pt.xPct,
      y1Pct: pt.yPct,
      downAt: performance.now(),
      moved: false,
    };
  };

  const handleTouchMove = (e: ReactTouchEvent<HTMLImageElement>) => {
    if (!interactive || !touchStartRef.current || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dist = Math.hypot(
      touchStartRef.current.clientX - t.clientX,
      touchStartRef.current.clientY - t.clientY,
    );
    if (dist > 10) {
      touchStartRef.current.moved = true;
      if (touchMode === "drag") {
        const pt = mapPoint(t.clientX, t.clientY);
        if (pt) {
          setDragLine({
            x1Pct: touchStartRef.current.x1Pct,
            y1Pct: touchStartRef.current.y1Pct,
            x2Pct: pt.xPct,
            y2Pct: pt.yPct,
          });
        }
      }
    }
  };

  const handleTouchEnd = (e: ReactTouchEvent<HTMLImageElement>) => {
    if (!interactive || !touchStartRef.current) return;
    const start = touchStartRef.current;
    touchStartRef.current = null;
    setDragLine(null);
    const t = e.changedTouches[0];
    if (!t) return;
    const pt = mapPoint(t.clientX, t.clientY);
    if (!pt) return;
    if (start.moved) {
      e.preventDefault();
      if (touchMode === "drag") {
        void sendInput({
          kind: "drag",
          fromX: start.startX,
          fromY: start.startY,
          toX: pt.x,
          toY: pt.y,
          button: "left",
          steps: 12,
        });
      } else {
        const dx = Math.round((start.clientX - t.clientX) * 2.5);
        const dy = Math.round((start.clientY - t.clientY) * 2.5);
        void sendInput({ kind: "wheel", x: pt.x, y: pt.y, deltaX: dx, deltaY: dy });
      }
    } else {
      e.preventDefault();
      const holdMs = Math.round(
        Math.max(10, Math.min(2000, performance.now() - start.downAt)),
      );
      setTapDot({ xPct: pt.xPct, yPct: pt.yPct });
      window.setTimeout(() => setTapDot(null), 350);
      void sendInput({
        kind: "click",
        x: pt.x,
        y: pt.y,
        button: "left",
        clickCount: 1,
        holdMs,
      });
    }
  };

  const handleViewportKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!interactive) return;
    if (e.nativeEvent.isComposing || e.key === "Process" || e.key === "Dead") {
      return;
    }
    // Ignore bare modifier presses
    if (
      e.key === "Shift" ||
      e.key === "Control" ||
      e.key === "Alt" ||
      e.key === "Meta" ||
      e.key === "CapsLock"
    ) {
      return;
    }
    // Let Escape close the dialog (use the Esc button below to send Escape to Chrome)
    if (e.key === "Escape") return;

    const lower = e.key.toLowerCase();
    // Handle Cmd/Ctrl+V: read user's local clipboard and paste into remote Chrome
    // (falling back to remote Chrome's own clipboard via CDP paste if clipboard read is blocked)
    if ((e.metaKey || e.ctrlKey) && !e.altKey && lower === "v") {
      e.preventDefault();
      e.stopPropagation();
      if (navigator.clipboard?.readText) {
        void navigator.clipboard
          .readText()
          .then((clip) => {
            if (clip) {
              void sendInput({ kind: "text", text: clip, submit: false, instant: true });
            } else {
              void sendInput({ kind: "key", key: "v", code: "KeyV", modifiers: 2 });
            }
          })
          .catch(() => {
            void sendInput({ kind: "key", key: "v", code: "KeyV", modifiers: 2 });
          });
      } else {
        void sendInput({ kind: "key", key: "v", code: "KeyV", modifiers: 2 });
      }
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    let modifiers =
      (e.altKey ? 1 : 0) |
      (e.ctrlKey ? 2 : 0) |
      (e.metaKey ? 4 : 0) |
      (e.shiftKey ? 8 : 0);

    // Map macOS Cmd+A/C/X/Z/Y to Ctrl for Linux Chrome editing shortcuts
    if (
      e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (lower === "a" || lower === "c" || lower === "x" || lower === "z" || lower === "y")
    ) {
      modifiers = (modifiers & ~4) | 2;
    }

    const hasShortcutMod = Boolean(modifiers & (1 | 2 | 4));
    const text = !hasShortcutMod && e.key.length === 1 ? e.key : undefined;

    void sendInput({
      kind: "key",
      key: e.key,
      ...(e.code ? { code: e.code } : {}),
      ...(text !== undefined ? { text } : {}),
      modifiers,
    });
  };

  const handleViewportPaste = (e: ReactClipboardEvent<HTMLDivElement>) => {
    if (!interactive) return;
    const text = e.clipboardData?.getData("text");
    if (!text) return;
    e.preventDefault();
    e.stopPropagation();
    void sendInput({ kind: "text", text, submit: false, instant: true });
  };

  useEffect(() => {
    if (!interactive || !open) return;
    const onWindowPaste = (e: ClipboardEvent) => {
      if (document.activeElement !== viewportRef.current) return;
      const text = e.clipboardData?.getData("text");
      if (!text) return;
      e.preventDefault();
      e.stopPropagation();
      void sendInput({ kind: "text", text, submit: false, instant: true });
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [interactive, open, sendInput]);

  const handleNavigate = (e: FormEvent) => {
    e.preventDefault();
    const next = urlDraft.trim();
    if (!next) return;
    void sendInput({ kind: "goto", url: next });
  };

  const handleDraftKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.key === "Process" || e.key === "Dead") {
      return;
    }
    if (
      e.key === "Enter" ||
      e.key === "Shift" ||
      e.key === "Control" ||
      e.key === "Alt" ||
      e.key === "Meta" ||
      e.key === "CapsLock"
    ) {
      return;
    }
    const lower = e.key.toLowerCase();
    // If user uses shortcut editing (paste/cut/undo/select-all) inside the draft box,
    // fall back to natural human-paced typing of the final draft text on submit.
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      if (lower === "v" || lower === "x" || lower === "z" || lower === "y" || lower === "a") {
        draftHasPasteRef.current = true;
      }
      return;
    }
    if (draftKeystrokesRef.current.length >= 512) {
      draftHasPasteRef.current = true;
      return;
    }

    const now = performance.now();
    const prev = draftKeystrokesRef.current[draftKeystrokesRef.current.length - 1];
    const delayMs = prev ? Math.round(Math.max(0, Math.min(600, now - prev.downAt))) : 0;
    const modifiers = (e.altKey ? 1 : 0) | (e.shiftKey ? 8 : 0);
    const text = !e.altKey && e.key.length === 1 ? e.key : undefined;

    draftKeystrokesRef.current.push({
      key: e.key,
      ...(e.code ? { code: e.code } : {}),
      ...(text !== undefined ? { text } : {}),
      modifiers,
      delayMs,
      downAt: now,
    });
  };

  const handleDraftKeyUp = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    const list = draftKeystrokesRef.current;
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (item && item.holdMs === undefined && (item.code === e.code || item.key === e.key)) {
        item.holdMs = Math.round(Math.max(10, Math.min(1000, performance.now() - item.downAt)));
        break;
      }
    }
  };

  const handleSendText = (e: FormEvent) => {
    e.preventDefault();
    if (!textDraft) return;
    const payload = textDraft;
    const recorded = draftKeystrokesRef.current;
    const hadPasteOrShortcut = draftHasPasteRef.current;
    draftKeystrokesRef.current = [];
    draftHasPasteRef.current = false;
    setTextDraft("");

    if (!hadPasteOrShortcut && recorded.length > 0) {
      const keystrokes: RecordedKeystroke[] = recorded.map(
        ({ downAt: _downAt, ...ks }) => ks,
      );
      void sendInput({
        kind: "text",
        text: payload,
        submit: false,
        instant: false,
        keystrokes,
      });
    } else {
      void sendInput({
        kind: "text",
        text: payload,
        submit: false,
        instant: false,
      });
    }
  };

  const title = displayTitle(frame);

  return (
    <Tooltip.Provider delayDuration={250}>
      <DialogHeader className="gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-sm">{title}</DialogTitle>
            <DialogDescription className="flex items-center gap-2 truncate text-xs">
              <span className="truncate">
                {frame ? formatShortUrl(frame.url) : "Starting Chrome…"}
              </span>
              <span>·</span>
              <StatusBadge status={status} controlMode={session?.controlMode} />
            </DialogDescription>
          </div>
          {status === "live" ? (
            <div className="flex items-center gap-1.5">
              {interactive ? (
                <>
                  <ActionTip
                    label={
                      touchMode === "drag"
                        ? "Touch swipe drags (click to switch to Scroll)"
                        : "Touch swipe scrolls (click to switch to Drag)"
                    }
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant={touchMode === "drag" ? "default" : "outline"}
                      onClick={() =>
                        setTouchMode((m) => (m === "scroll" ? "drag" : "scroll"))
                      }
                      aria-label="Switch touch swipe between scrolling and click+drag"
                    >
                      {touchMode === "drag" ? "Touch: Drag" : "Touch: Scroll"}
                    </Button>
                  </ActionTip>
                  <ActionTip label={zoomed ? "Reset zoom to 1×" : "Zoom viewport to 2×"}>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setZoomed((z) => !z)}
                    >
                      {zoomed ? "1×" : "2×"}
                    </Button>
                  </ActionTip>
                </>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant={interactive ? "default" : "outline"}
                disabled={busy}
                onClick={() => void toggleTakeover()}
              >
                {interactive ? "Hand back to agent" : "Take over"}
              </Button>
            </div>
          ) : null}
        </div>
      </DialogHeader>

      {session?.state === "ready" && session.trigger ? (
        <p role="status" className="text-xs">
          Complete the browser step for {session.trigger.ruleId}, then click Hand back to agent.
        </p>
      ) : null}

      {/* Optional interactive navigation bar (only shown during Take over) */}
      {interactive ? (
        <form onSubmit={handleNavigate} className="flex items-center gap-1.5">
          <ActionTip label="Back">
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="size-8 shrink-0"
              aria-label="Back"
              onClick={() => void sendInput({ kind: "back" })}
            >
              <Icon name="ArrowLeft" className="size-3.5" />
            </Button>
          </ActionTip>
          <ActionTip label="Forward">
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="size-8 shrink-0"
              aria-label="Forward"
              onClick={() => void sendInput({ kind: "forward" })}
            >
              <Icon name="ArrowRight" className="size-3.5" />
            </Button>
          </ActionTip>
          <ActionTip label="Reload page">
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="size-8 shrink-0"
              aria-label="Reload page"
              onClick={() => void sendInput({ kind: "reload" })}
            >
              <Icon name="RefreshCw" className="size-3.5" />
            </Button>
          </ActionTip>
          <Input
            data-url-input="true"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="https://…"
            className="h-8 min-w-0 flex-1 text-xs"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <Button type="submit" size="sm" variant="outline" className="h-8">
            Go
          </Button>
        </form>
      ) : null}

      {/* Live browser viewport */}
      <div
        ref={viewportRef}
        tabIndex={interactive ? 0 : -1}
        aria-label={
          interactive
            ? "Interactive Chrome viewport — click to focus and type directly"
            : "Live Chrome viewport"
        }
        onKeyDown={handleViewportKeyDown}
        onPaste={handleViewportPaste}
        className={cn(
          "relative mx-auto w-full overflow-auto rounded-md border border-border bg-background focus:outline-none",
          interactive && "ring-2 ring-amber-500/40 focus:ring-amber-500",
        )}
        style={{ maxHeight: interactive ? "62dvh" : "76dvh" }}
      >
        {frame ? (
          <div
            className="relative mx-auto"
            style={{ width: zoomed ? "200%" : "100%" }}
          >
            <img
              ref={imgRef}
              src={`data:${frame.mimeType};base64,${frame.data}`}
              alt={`Live view of ${title}`}
              draggable={false}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseLeave}
              onWheel={handleViewportWheel}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              className={cn(
                "block w-full select-none",
                interactive ? "cursor-crosshair" : "cursor-default",
                interactive && touchMode === "drag" && "touch-none",
                status !== "live" && "opacity-60",
              )}
            />
            {dragLine ? (
              <svg
                aria-hidden="true"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                className="pointer-events-none absolute inset-0 size-full"
              >
                <line
                  x1={dragLine.x1Pct}
                  y1={dragLine.y1Pct}
                  x2={dragLine.x2Pct}
                  y2={dragLine.y2Pct}
                  stroke="rgb(245 158 11)"
                  strokeWidth="0.6"
                  strokeDasharray="1.5 1"
                />
              </svg>
            ) : null}
            {tapDot ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-amber-500 bg-amber-500/25"
                style={{ left: `${tapDot.xPct}%`, top: `${tapDot.yPct}%` }}
              />
            ) : null}
          </div>
        ) : (
          <div className="flex aspect-video w-full items-center justify-center text-xs text-muted-foreground">
            Connecting to Chrome…
          </div>
        )}
      </div>

      {/* Optional mobile-friendly keyboard & quick-key bar (only shown during Take over) */}
      {interactive ? (
        <div className="flex flex-col gap-1.5">
          <form onSubmit={handleSendText} className="flex items-center gap-1.5">
            <Input
              value={textDraft}
              onChange={(e) => {
                const next = e.target.value;
                setTextDraft(next);
                if (next === "") {
                  draftKeystrokesRef.current = [];
                  draftHasPasteRef.current = false;
                }
              }}
              onKeyDown={handleDraftKeyDown}
              onKeyUp={handleDraftKeyUp}
              onPaste={() => {
                draftHasPasteRef.current = true;
              }}
              placeholder="Fallback: mobile keyboard, autofill, or typed replay (desktop can type directly on the page)…"
              className="h-9 min-w-0 flex-1 text-sm"
            />
            <Button type="submit" size="sm" className="h-9">
              Type
            </Button>
          </form>
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                ["Enter", "Enter"],
                ["Tab", "Tab"],
                ["Backspace", "⌫"],
                ["Escape", "Esc"],
                ["ArrowUp", "↑"],
                ["ArrowDown", "↓"],
              ] as const
            ).map(([key, label]) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => void sendInput({ kind: "key", key })}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </Tooltip.Provider>
  );
}

function ZendriverPreviewOverlay() {
  const target = useOverlayTarget();
  const rpc = useRpc<typeof appRpcContract>();
  const [rendered, setRendered] = useState<OverlayTarget | null>(target);

  if (target !== null && target !== rendered) {
    setRendered(target);
  }

  const handleOpenChange = (open: boolean) => {
    if (!open && target) {
      // Manual takeovers end on close. Triggered takeovers require their event ID.
      void rpc
        .call("setControlMode", {
          threadId: target.threadId,
          sessionId: target.sessionId,
          controlMode: "agent",
        })
        .catch(() => {});
      setOverlay(null);
    }
  };

  return (
    <Dialog open={target !== null} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-5xl gap-3 p-4">
        {rendered ? (
          <OverlayBody
            key={rendered.sessionId}
            target={rendered}
            open={target !== null}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export default definePluginApp((app) => {
  app.slots.messageDirective({
    id: DIRECTIVE_NAME,
    component: ZendriverPreviewDirective,
  });
  app.slots.experimental_appOverlay({
    id: "zendriver-preview-overlay",
    component: ZendriverPreviewOverlay,
  });
});
