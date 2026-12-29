import {
  type RefObject,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChevronDown, ChevronLeft } from "lucide-react";
import type { InferredSelection } from "./adapters";
import { renderActionIcon } from "@/lib/action-icons";
import type { ActionHandler } from "./actions";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import { GlassSurface } from "./liquid-glass";
import { Orb } from "./orb";

export type MenuView = "main" | "tone" | "length" | "menu";

export type MenuItem =
  | { type: "action"; action: ActionHandler }
  | { type: "open_menu" }
  | { type: "open_tone" }
  | { type: "open_length" }
  | { type: "back"; target: "main"; restoreFocusId?: "open_menu" | "open_tone" | "open_length" };

interface ShortcutBadge {
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta?: boolean;
  action?: string;
}

export interface FloatingActionMenuProps {
  menuRef: RefObject<HTMLDivElement | null>;
  top: number;
  left: number;
  shortcut: ShortcutBadge | null;
  quickShortcut: ShortcutBadge | null;
  actions: ActionHandler[];
  menuView: MenuView;
  onSetMenuView: (view: MenuView, focusIdx?: number) => void;
  menuItems: MenuItem[];
  focusedActionIdx: number;
  onFocusAction: (idx: number) => void;
  onTriggerAction: (actionId: string, override?: InferredSelection, extraParams?: Record<string, string>) => void;
  hasAdapter: boolean;
  onMouseDownCapture: (e: React.MouseEvent) => void;
  onMouseDown: (e: React.MouseEvent) => void;
  getInferenceOverride: () => InferredSelection | undefined;

  // Card props (loading pill, result preview, diff)
  cardResultText?: string;
  cardDiff?: Array<{ type: "equal" | "add" | "remove"; value: string }> | null;
  isCardLoading?: boolean;
  loadingActionId?: string | null;
  cardActionId?: string | null;
  onApplyCard?: () => void;
  onCancelCard?: () => void;

  // Inline confirmation props
  confirmState?: {
    action: string;
    actionLabel: string;
  } | null;
  onConfirmAction?: () => void;
  onCancelConfirm?: () => void;

  isCardOnly: boolean;
  pendingActionOverride?: { actionId: string; override?: InferredSelection } | null;
  onCancelPending?: () => void;
}

const COMPACT_BUILTIN_LABELS: Record<string, { matches: string[]; label: string }> = {
  improve: { matches: ["improve writing"], label: "Improve" },
  paraphrase: { matches: ["paraphrase text"], label: "Paraphrase" },
  fix_spelling: {
    matches: [
      "fix spellings and grammer with ai",
      "fix spelling and grammar with ai",
      "fix spelling & grammar",
    ],
    label: "Spelling",
  },
};

function getStripLabel(action: ActionHandler): string {
  if (action.type === "builtin") {
    const entry = COMPACT_BUILTIN_LABELS[action.id];
    if (entry && entry.matches.includes(action.name.trim().toLowerCase())) {
      return entry.label;
    }
  }
  return action.name;
}

function formatShortcut(s: ShortcutBadge): string {
  const parts: string[] = [];
  if (s.meta) parts.push("⌘");
  if (s.ctrl) parts.push("⌃");
  if (s.alt) parts.push("⌥");
  if (s.shift) parts.push("⇧");
  if (s.key) parts.push(s.key.length === 1 ? s.key.toUpperCase() : s.key);
  return parts.join("");
}

function PaletteIcon() {
  return (
    <svg
      className="hone-pill-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" />
      <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
      <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
      <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" />
      <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z" />
    </svg>
  );
}

function RulerIcon() {
  return (
    <svg
      className="hone-pill-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z" />
      <path d="m14.5 12.5 2-2" />
      <path d="m11.5 9.5 2-2" />
      <path d="m8.5 6.5 2-2" />
      <path d="m17.5 15.5 2-2" />
    </svg>
  );
}

interface MorphSpring {
  value: number;
  speed: number;
  target: number;
}

const SIZE_SPRING = { response: 0.28, damping: 0.82, threshold: 0.25 };
const RADIUS_SPRING = { response: 0.24, damping: 0.9, threshold: 0.05 };

function chaseSpring(
  s: MorphSpring,
  target: number,
  { response, damping, threshold }: { response: number; damping: number; threshold: number },
  dt: number,
): boolean {
  const rate = (2 * Math.PI) / response;
  const away = s.value - target;
  const firm = Math.exp(-rate * damping * dt);
  s.target = target;
  if (damping >= 1) {
    const push = s.speed + rate * away;
    const left = firm * (away + push * dt);
    s.value = target + left;
    s.speed = firm * push - rate * left;
  } else {
    const swing = rate * Math.sqrt(1 - damping * damping);
    const push = (s.speed + damping * rate * away) / swing;
    const cos = Math.cos(swing * dt);
    const sin = Math.sin(swing * dt);
    const left = firm * (away * cos + push * sin);
    s.value = target + left;
    s.speed = firm * swing * (push * cos - away * sin) - damping * rate * left;
  }
  if (Math.hypot(s.value - target, (damping * s.speed * response) / Math.PI) < threshold) {
    s.value = target;
    s.speed = 0;
    return false;
  }
  return true;
}

function useLiquidMorph(
  shellRef: RefObject<HTMLDivElement | null>,
  stageRef: RefObject<HTMLDivElement | null>,
  morphKey: string,
  isCapsule: boolean,
) {
  const initializedRef = useRef(false);
  const isCapsuleRef = useRef(isCapsule);
  const rafRef = useRef<number | null>(null);
  const lastTimeRef = useRef(0);
  const springsRef = useRef<{ w: MorphSpring; h: MorphSpring; r: MorphSpring }>({
    w: { value: 0, speed: 0, target: 0 },
    h: { value: 0, speed: 0, target: 0 },
    r: { value: 15, speed: 0, target: 15 },
  });

  useLayoutEffect(() => {
    isCapsuleRef.current = isCapsule;
  }, [isCapsule]);

  useLayoutEffect(() => {
    const shell = shellRef.current;
    const stage = stageRef.current;
    if (!shell || !stage) return;

    const apply = (w: number, h: number, r: number) => {
      shell.style.width = `${w.toFixed(2)}px`;
      shell.style.height = `${h.toFixed(2)}px`;
      shell.style.borderRadius = `${r.toFixed(2)}px`;
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - lastTimeRef.current) / 1000));
      lastTimeRef.current = now;
      const springs = springsRef.current;
      const busyW = chaseSpring(springs.w, springs.w.target, SIZE_SPRING, dt);
      const busyH = chaseSpring(springs.h, springs.h.target, SIZE_SPRING, dt);
      const busyR = chaseSpring(springs.r, springs.r.target, RADIUS_SPRING, dt);
      apply(Math.max(1, springs.w.value), Math.max(1, springs.h.value), Math.max(0, springs.r.value));
      if (busyW || busyH || busyR) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    const syncTarget = () => {
      const nextW = stage.offsetWidth;
      const nextH = stage.offsetHeight;
      if (!nextW || !nextH) return;
      const nextR = isCapsuleRef.current ? Math.min(nextH / 2, 16) : 15;
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const springs = springsRef.current;

      if (!initializedRef.current || reducedMotion) {
        initializedRef.current = true;
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        springs.w = { value: nextW, speed: 0, target: nextW };
        springs.h = { value: nextH, speed: 0, target: nextH };
        springs.r = { value: nextR, speed: 0, target: nextR };
        apply(nextW, nextH, nextR);
        return;
      }

      springs.w.target = nextW;
      springs.h.target = nextH;
      springs.r.target = nextR;

      if (rafRef.current === null) {
        lastTimeRef.current = performance.now();
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    syncTarget();
    const ro = new ResizeObserver(syncTarget);
    ro.observe(stage);

    return () => {
      ro.disconnect();
    };
  }, [shellRef, stageRef, morphKey, isCapsule]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);
}

export function FloatingActionMenu({
  menuRef,
  top,
  left,
  shortcut,
  quickShortcut,
  actions,
  menuView,
  onSetMenuView,
  menuItems,
  focusedActionIdx,
  onFocusAction,
  onTriggerAction,
  hasAdapter,
  onMouseDownCapture,
  onMouseDown,
  getInferenceOverride,
  cardResultText = "",
  cardDiff = null,
  isCardLoading = false,
  loadingActionId = null,
  cardActionId = null,
  onApplyCard,
  confirmState = null,
  onConfirmAction,
  onCancelConfirm,
  onCancelCard,
  isCardOnly,
  pendingActionOverride = null,
  onCancelPending,
}: FloatingActionMenuProps) {
  const override = getInferenceOverride();
  const menuScrollRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [gradeValue, setGradeValue] = useState([6]);

  const setShellRef = useCallback(
    (node: HTMLDivElement | null) => {
      shellRef.current = node;
      menuRef.current = node;
    },
    [menuRef],
  );

  const primaryActions = useMemo(() => actions.filter((a) => a.category === "primary"), [actions]);
  const customActions = useMemo(() => actions.filter((a) => a.category === "custom"), [actions]);
  const toneActions = useMemo(() => actions.filter((a) => a.category === "tone"), [actions]);
  const lengthActions = useMemo(() => actions.filter((a) => a.category === "length"), [actions]);

  const hasExtraActions = customActions.length > 0;
  const hasStripActions = primaryActions.length > 0 || toneActions.length > 0 || lengthActions.length > 0;

  const isGradePicker = pendingActionOverride?.actionId === "tone_reading_level";
  const showLoadingPill = isCardLoading && !cardResultText && !confirmState && !isGradePicker && isCardOnly;
  const showResultCard = !isGradePicker && !confirmState && !showLoadingPill && !!cardActionId && isCardOnly;
  const isCardView = isGradePicker || !!confirmState || showResultCard;

  const effectiveView: MenuView = !hasStripActions && hasExtraActions ? "menu" : menuView;
  const isMenuListView = !isCardView && !showLoadingPill && hasAdapter && effectiveView === "menu";
  const isCapsule = showLoadingPill || (!isCardView && !isMenuListView && !hasExtraActions);

  const loadingText =
    loadingActionId === "fix_spelling" ? "Checking spelling & grammar" : "Honing your text";

  const canApply =
    !isCardLoading &&
    !!cardResultText &&
    (!cardDiff || cardDiff.some((token) => token.type !== "equal"));

  // Keep keyboard-focused row visible when scrolling long extra-actions lists.
  useEffect(() => {
    if (!isMenuListView) return;
    const scroller = menuScrollRef.current;
    if (!scroller) return;
    const activeEl = scroller.querySelector<HTMLElement>(`[data-action-idx="${focusedActionIdx}"]`);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [isMenuListView, focusedActionIdx]);

  const getFocusIdx = (predicate: (item: MenuItem) => boolean): number => {
    return menuItems.findIndex(predicate);
  };

  const handleGradeSubmit = () => {
    onTriggerAction(
      "tone_reading_level",
      pendingActionOverride?.override || override,
      { grade_level: String(gradeValue[0]) },
    );
    onCancelPending?.();
  };

  const handleBackToMain = (restoreFocusId?: "open_menu" | "open_tone" | "open_length") => {
    if (!hasStripActions) {
      onSetMenuView("menu", 0);
      return;
    }
    let idx = hasExtraActions ? 1 : 0;
    if (restoreFocusId === "open_menu" && hasExtraActions) {
      idx = 0;
    } else if (restoreFocusId === "open_tone") {
      idx = (hasExtraActions ? 1 : 0) + primaryActions.length;
    } else if (restoreFocusId === "open_length") {
      idx = (hasExtraActions ? 1 : 0) + primaryActions.length + (toneActions.length > 0 ? 1 : 0);
    }
    onSetMenuView("main", idx);
  };

  const shellRole = showLoadingPill
    ? "status"
    : isCardView
      ? "region"
      : isMenuListView
        ? "menu"
        : "toolbar";

  const shellAriaLabel = showLoadingPill
    ? loadingText
    : isGradePicker
      ? "Target grade level"
      : confirmState
        ? "Confirm action"
        : showResultCard
          ? "AI suggestion preview"
          : isMenuListView
            ? "More Hone actions"
            : "Hone compose quick actions";

  const morphKey = isGradePicker
    ? "grade"
    : confirmState
      ? "confirm"
      : showLoadingPill
        ? "loading"
        : showResultCard
          ? "result"
          : !hasAdapter
            ? "readonly"
            : effectiveView;

  useLiquidMorph(shellRef, stageRef, morphKey, isCapsule);

  const targetRadius = isCapsule ? 16 : 15;

  return (
    <div
      ref={setShellRef}
      role={shellRole}
      aria-label={shellAriaLabel}
      aria-live={showLoadingPill ? "polite" : undefined}
      onMouseDownCapture={onMouseDownCapture}
      onMouseDown={onMouseDown}
      className="hone-pill-shell hone-fade-in"
      style={{
        position: "fixed",
        top: `${top}px`,
        left: `${left}px`,
      }}
    >
      <GlassSurface
        width="100%"
        height="100%"
        borderRadius={targetRadius}
        tint="auto"
        tintOpacity={0.9}
        frost={14}
        refraction={0.75}
        depth={16}
        dispersion={0.12}
        saturation={1.2}
        shine={0.85}
        lightAngle={0}
        shadow={0.5}
        elasticity={0.25}
        interactive={!isCardView}
        followPointer={false}
        adaptive={false}
        intro={false}
        className="hone-pill-glass"
      >
        <div className="hone-pill-clip">
          <div
            ref={stageRef}
            key={morphKey}
            className={cn(
              "hone-pill-stage",
              isMenuListView && "is-menu",
              showLoadingPill && "is-loading",
              isCardView && "is-result",
            )}
          >
      {isGradePicker ? (
        <div className="hone-pill-result-view">
          <div className="flex flex-col gap-2">
            <span
              className="text-[10px] font-semibold uppercase tracking-widest"
              style={{ color: "var(--hone-pill-text-muted)" }}
            >
              Target Grade Level
            </span>
            <p
              className="text-xs leading-relaxed"
              style={{ color: "var(--hone-pill-text)" }}
            >
              Choose the reading grade level to rewrite the text to (Grade 1 to 12).
            </p>
            <div className="pt-7 pb-3 px-2">
              <Slider
                min={1}
                max={12}
                step={1}
                value={gradeValue}
                onValueChange={setGradeValue}
                showTooltip
                formatLabel={String}
              />
            </div>
            <p
              className="text-xs font-semibold text-center"
              style={{ color: "var(--hone-pill-text-body)" }}
            >
              Currently targeting: Grade {gradeValue[0]}
            </p>
          </div>
          <div className="hone-pill-result-actions">
            <button
              type="button"
              className="hone-pill-btn-cancel"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onCancelPending}
            >
              Cancel
            </button>
            <button
              type="button"
              className="hone-pill-btn-apply"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleGradeSubmit}
            >
              <span>Apply</span>
              <span className="hone-pill-btn-apply-key" aria-hidden="true">↵</span>
            </button>
          </div>
        </div>
      ) : confirmState ? (
        <div className="hone-pill-result-view">
          <p className="hone-pill-result-body">
            {confirmState.action === "cancel_generation"
              ? "Are you sure you want to cancel the AI generation?"
              : `An action is already running. Abort it and run "${confirmState.actionLabel}"?`}
          </p>
          <div className="hone-pill-result-actions">
            <button
              type="button"
              className="hone-pill-btn-cancel"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onCancelConfirm}
            >
              No
            </button>
            <button
              type="button"
              className="hone-pill-btn-apply"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onConfirmAction}
            >
              <span>Yes</span>
              <span className="hone-pill-btn-apply-key" aria-hidden="true">↵</span>
            </button>
          </div>
        </div>
      ) : showLoadingPill ? (
        <div className="hone-pill-loading-view">
          <span aria-hidden="true" className="inline-flex shrink-0">
            <Orb variant="G5" size={20} />
          </span>
          <span className="hone-pill-loading-text">{loadingText}</span>
        </div>
      ) : showResultCard ? (
        <div className="hone-pill-result-view">
          <div className="hone-pill-result-body">
            {cardDiff && cardDiff.length > 0 ? (
              cardDiff.length > 1 || cardDiff[0].type !== "equal" ? (
                <span>
                  {cardDiff.map((token, i) => {
                    if (token.type === "remove") {
                      return (
                        <span key={i} className="hone-pill-diff-del">
                          {token.value}
                        </span>
                      );
                    }
                    if (token.type === "add") {
                      return (
                        <span key={i} className="hone-pill-diff-add">
                          {token.value}
                        </span>
                      );
                    }
                    return <span key={i}>{token.value}</span>;
                  })}
                </span>
              ) : (
                <span className="hone-pill-muted-note">
                  {cardActionId === "fix_spelling"
                    ? "No spelling or grammar errors detected. Text is perfect!"
                    : "AI response matches original text. No changes needed."}
                </span>
              )
            ) : cardResultText ? (
              <span>{cardResultText}</span>
            ) : (
              <span className="hone-pill-muted-note">
                No spelling or grammar errors detected. Text is perfect!
              </span>
            )}
          </div>
          <div className="hone-pill-result-actions">
            <button
              type="button"
              className="hone-pill-btn-cancel"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onCancelCard}
            >
              Cancel
            </button>
            <button
              type="button"
              className="hone-pill-btn-apply"
              disabled={!canApply}
              onMouseDown={(e) => e.preventDefault()}
              onClick={onApplyCard}
            >
              {isCardLoading ? (
                <span aria-hidden="true" className="inline-flex shrink-0">
                  <Orb variant="G5" size={14} />
                </span>
              ) : null}
              <span>Apply</span>
              {!isCardLoading && (
                <span className="hone-pill-btn-apply-key" aria-hidden="true">
                  {isCardOnly ? "↵" : "Alt+↵"}
                </span>
              )}
            </button>
          </div>
        </div>
      ) : !hasAdapter ? (
        <div className="hone-pill-group px-2 py-1">
          <span className="hone-pill-sub-label">Text selected (read-only)</span>
        </div>
      ) : effectiveView === "menu" ? (
        <div className="hone-pill-menu-view">
          <div className="hone-pill-menu-header">
            <div className="hone-pill-menu-header-left">
              {hasStripActions && (
                <button
                  type="button"
                  data-action-idx={getFocusIdx((item) => item.type === "back")}
                  data-focused={
                    focusedActionIdx === getFocusIdx((item) => item.type === "back")
                      ? "true"
                      : undefined
                  }
                  className="hone-pill-circle-btn"
                  aria-label="Back to main strip"
                  title="Back"
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => {
                    const idx = getFocusIdx((item) => item.type === "back");
                    if (idx >= 0) onFocusAction(idx);
                  }}
                  onClick={() => handleBackToMain("open_menu")}
                >
                  <ChevronLeft className="size-3" strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              <span className="hone-pill-menu-title">
                {hasStripActions ? "Back" : "More actions"}
              </span>
            </div>
            {shortcut?.key ? (
              <span className="hone-pill-kbd tabular-nums">
                {formatShortcut(shortcut)}
              </span>
            ) : null}
          </div>

          <div ref={menuScrollRef} className="hone-pill-menu-scroll">
            {customActions.map((ca) => {
              const idx = getFocusIdx(
                (item) => item.type === "action" && item.action.id === ca.id,
              );
              const isFocused = focusedActionIdx === idx;
              const actionShortcut =
                quickShortcut?.action === ca.id ? quickShortcut : ca.shortcut;
              return (
                <MenuListRow
                  key={ca.id}
                  idx={idx}
                  focused={isFocused}
                  icon={renderActionIcon(ca.icon, {
                    size: 11.5,
                    color: ca.color || undefined,
                  })}
                  label={ca.name}
                  shortcut={actionShortcut}
                  onFocus={() => {
                    if (idx >= 0) onFocusAction(idx);
                  }}
                  onSelect={() => onTriggerAction(ca.id, override)}
                />
              );
            })}
          </div>
        </div>
      ) : effectiveView === "tone" ? (
        <div className="hone-pill-group">
          <button
            type="button"
            data-action-idx={getFocusIdx((item) => item.type === "back")}
            data-focused={
              focusedActionIdx === getFocusIdx((item) => item.type === "back")
                ? "true"
                : undefined
            }
            className="hone-pill-circle-btn"
            aria-label="Back to main strip"
            title="Back"
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => {
              const idx = getFocusIdx((item) => item.type === "back");
              if (idx >= 0) onFocusAction(idx);
            }}
            onClick={() => handleBackToMain("open_tone")}
          >
            <ChevronLeft className="size-3" strokeWidth={2} aria-hidden="true" />
          </button>
          <span className="hone-pill-sub-label">Tone</span>
          {toneActions.map((item) => {
            const idx = getFocusIdx(
              (m) => m.type === "action" && m.action.id === item.id,
            );
            const isFocused = focusedActionIdx === idx;
            return (
              <button
                key={item.id}
                type="button"
                data-action-idx={idx}
                data-focused={isFocused ? "true" : undefined}
                title={item.description || item.name}
                className="hone-pill-btn"
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => {
                  if (idx >= 0) onFocusAction(idx);
                }}
                onClick={() => onTriggerAction(item.id, override)}
              >
                {item.type !== "builtin" && (
                  <span className="hone-pill-icon">
                    {renderActionIcon(item.icon, {
                      size: 11.5,
                      color: item.color || undefined,
                    })}
                  </span>
                )}
                <span>{item.name}</span>
              </button>
            );
          })}
        </div>
      ) : effectiveView === "length" ? (
        <div className="hone-pill-group">
          <button
            type="button"
            data-action-idx={getFocusIdx((item) => item.type === "back")}
            data-focused={
              focusedActionIdx === getFocusIdx((item) => item.type === "back")
                ? "true"
                : undefined
            }
            className="hone-pill-circle-btn"
            aria-label="Back to main strip"
            title="Back"
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => {
              const idx = getFocusIdx((item) => item.type === "back");
              if (idx >= 0) onFocusAction(idx);
            }}
            onClick={() => handleBackToMain("open_length")}
          >
            <ChevronLeft className="size-3" strokeWidth={2} aria-hidden="true" />
          </button>
          <span className="hone-pill-sub-label">Length</span>
          {lengthActions.map((item) => {
            const idx = getFocusIdx(
              (m) => m.type === "action" && m.action.id === item.id,
            );
            const isFocused = focusedActionIdx === idx;
            return (
              <button
                key={item.id}
                type="button"
                data-action-idx={idx}
                data-focused={isFocused ? "true" : undefined}
                title={item.description || item.name}
                className="hone-pill-btn"
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => {
                  if (idx >= 0) onFocusAction(idx);
                }}
                onClick={() => onTriggerAction(item.id, override)}
              >
                <span className="hone-pill-icon">
                  {renderActionIcon(item.icon, {
                    size: 11.5,
                    color: item.type === "builtin" ? undefined : item.color || undefined,
                  })}
                </span>
                <span>{item.name}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="hone-pill-group">
          {hasExtraActions && (
            <button
              type="button"
              data-action-idx={getFocusIdx((item) => item.type === "open_menu")}
              data-focused={
                focusedActionIdx === getFocusIdx((item) => item.type === "open_menu")
                  ? "true"
                  : undefined
              }
              aria-expanded={false}
              aria-haspopup="menu"
              aria-label="Open full actions menu"
              title="More actions"
              className="hone-pill-circle-btn hone-pill-accordion-btn"
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => {
                const idx = getFocusIdx((item) => item.type === "open_menu");
                if (idx >= 0) onFocusAction(idx);
              }}
              onClick={() => onSetMenuView("menu", hasStripActions ? 1 : 0)}
            >
              <ChevronDown className="size-[11px]" strokeWidth={2.2} aria-hidden="true" />
            </button>
          )}

          {primaryActions.map((item) => {
            const idx = getFocusIdx(
              (m) => m.type === "action" && m.action.id === item.id,
            );
            const isFocused = focusedActionIdx === idx;
            const label = getStripLabel(item);
            return (
              <button
                key={item.id}
                type="button"
                data-action-idx={idx}
                data-focused={isFocused ? "true" : undefined}
                title={item.name}
                className="hone-pill-btn"
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => {
                  if (idx >= 0) onFocusAction(idx);
                }}
                onClick={() => onTriggerAction(item.id, override)}
              >
                <span className="hone-pill-icon">
                  {renderActionIcon(item.icon, {
                    size: 11.5,
                    color: item.type === "builtin" ? undefined : item.color || undefined,
                  })}
                </span>
                <span>{label}</span>
              </button>
            );
          })}

          {toneActions.length > 0 && (
            <button
              type="button"
              data-action-idx={getFocusIdx((item) => item.type === "open_tone")}
              data-focused={
                focusedActionIdx === getFocusIdx((item) => item.type === "open_tone")
                  ? "true"
                  : undefined
              }
              aria-expanded={false}
              className="hone-pill-btn"
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => {
                const idx = getFocusIdx((item) => item.type === "open_tone");
                if (idx >= 0) onFocusAction(idx);
              }}
              onClick={() => onSetMenuView("tone", 1)}
            >
              <PaletteIcon />
              <span>Tone</span>
              <ChevronDown className="hone-pill-chevron" strokeWidth={2} aria-hidden="true" />
            </button>
          )}

          {lengthActions.length > 0 && (
            <button
              type="button"
              data-action-idx={getFocusIdx((item) => item.type === "open_length")}
              data-focused={
                focusedActionIdx === getFocusIdx((item) => item.type === "open_length")
                  ? "true"
                  : undefined
              }
              aria-expanded={false}
              className="hone-pill-btn"
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => {
                const idx = getFocusIdx((item) => item.type === "open_length");
                if (idx >= 0) onFocusAction(idx);
              }}
              onClick={() => onSetMenuView("length", 1)}
            >
              <RulerIcon />
              <span>Length</span>
              <ChevronDown className="hone-pill-chevron" strokeWidth={2} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
          </div>
        </div>
      </GlassSurface>
    </div>
  );
}

function MenuListRow({
  idx,
  focused,
  icon,
  label,
  shortcut,
  onFocus,
  onSelect,
}: {
  idx: number;
  focused: boolean;
  icon: ReactNode;
  label: string;
  shortcut?: {
    key: string;
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
    meta?: boolean;
  } | null;
  onFocus: () => void;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      data-action-idx={idx}
      data-focused={focused ? "true" : undefined}
      className="hone-pill-menu-row"
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={onFocus}
      onClick={onSelect}
    >
      <span className="hone-pill-menu-row-left">
        <span className="hone-pill-icon">{icon}</span>
        <span className="truncate">{label}</span>
      </span>
      {focused ? (
        <span className="hone-pill-kbd hone-pill-kbd-return" aria-hidden="true">
          ↵
        </span>
      ) : shortcut?.key ? (
        <span className="hone-pill-kbd tabular-nums">
          {formatShortcut(shortcut)}
        </span>
      ) : null}
    </button>
  );
}
