import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { GlassSurface } from "./liquid-glass";
import { useLiquidMorph } from "./use-liquid-morph";
import type { ProofreadFix, ProofreadIssue } from "./proofread-issues";

export interface SuggestionCardProps {
  issue: ProofreadIssue;
  /** The flagged source text (dictionary row label). */
  flagged: string;
  top: number;
  left: number;
  cardRef: (el: HTMLElement | null) => void;
  onPointerEnterCard: () => void;
  onPointerLeaveCard: () => void;
  onApplyFix: (fix: ProofreadFix) => void;
  onIgnore: () => void;
  onAddToDictionary?: () => void;
}

/**
 * QuillBot-style card anchored under an underlined issue: just the fixes
 * Harper offers (click to apply), plus dictionary/ignore. No error-type
 * header — the options speak for themselves. Rendered as the same Liquid
 * Glass surface as the floating action menu.
 */
export function SuggestionCard({
  issue,
  flagged,
  top,
  left,
  cardRef,
  onPointerEnterCard,
  onPointerLeaveCard,
  onApplyFix,
  onIgnore,
  onAddToDictionary,
}: SuggestionCardProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    cardRef(rootRef.current);
    return () => cardRef(null);
  }, [cardRef]);

  const morphKey = `${issue.start}:${issue.end}:${issue.fixes.length}:${issue.kind}`;
  useLiquidMorph(rootRef, stageRef, morphKey, false);

  return (
    <div
      ref={rootRef}
      role="menu"
      aria-label={`Suggestions for ${issue.category}: ${flagged.trim()}`}
      className="hone-pill-shell hone-suggest-shell hone-fade-in"
      style={{
        top: `${top}px`,
        left: `${left}px`,
        pointerEvents: "auto",
        zIndex: 2147483646,
      }}
      onPointerEnter={onPointerEnterCard}
      onPointerLeave={onPointerLeaveCard}
      onMouseDown={(e) => {
        // Keep the field focused so applying a fix needs no focus dance.
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <GlassSurface
        width="100%"
        height="100%"
        borderRadius={15}
        tint="auto"
        tintOpacity={0.88}
        frost={10}
        refraction={1}
        depth={20}
        dispersion={0.28}
        saturation={1.2}
        brightness={1}
        shine={1}
        lightAngle={0}
        shadow={0.5}
        elasticity={0.3}
        interactive
        followPointer={false}
        adaptive={false}
        intro={false}
        className="hone-pill-glass"
      >
        <div className="hone-pill-clip">
          <div ref={stageRef} className="hone-suggest-stage">
            {issue.fixes.length === 0 ? (
              <p className="hone-suggest-empty">{issue.message || "No suggestions"}</p>
            ) : (
              <div className="hone-suggest-scroll">
                {issue.fixes.map((fix, i) => (
                  <FixRow key={`${fix.label}-${i}`} onClick={() => onApplyFix(fix)}>
                    {fix.label}
                  </FixRow>
                ))}
              </div>
            )}

            <div className="hone-suggest-divider" />

            {issue.kind === "spelling" && onAddToDictionary && (
              <FixRow muted onClick={onAddToDictionary}>
                Add “{flagged.trim()}” to dictionary
              </FixRow>
            )}
            <FixRow muted onClick={onIgnore}>
              Ignore
            </FixRow>
          </div>
        </div>
      </GlassSurface>
    </div>
  );
}

function FixRow({
  children,
  onClick,
  muted = false,
}: {
  children: ReactNode;
  onClick: () => void;
  muted?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn("hone-suggest-row", muted && "is-muted")}
    >
      <span className="truncate">{children}</span>
    </button>
  );
}
