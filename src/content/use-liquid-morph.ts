import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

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

/**
 * Keeps a fixed glass shell sized to its content stage: width, height and
 * corner radius spring toward the stage's measured box whenever the content
 * morphs (view switch, new fixes, loading → result, …). A capsule shell uses
 * a half-height radius; every other shell settles at 15px.
 */
export function useLiquidMorph(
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

    const measureStage = () => {
      // The shell animates to the last measured stage box and clips overflow.
      // offsetWidth can then report that clipped box, which would lock the
      // shell shut. scrollWidth and the content children keep the natural size.
      const style = getComputedStyle(stage);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      const gap = parseFloat(style.rowGap || style.gap) || 0;
      let innerW = 0;
      let innerH = 0;
      const kids = stage.children;
      for (let i = 0; i < kids.length; i++) {
        const child = kids[i] as HTMLElement;
        innerW = Math.max(innerW, child.offsetWidth, child.scrollWidth);
        innerH += Math.max(child.offsetHeight, child.scrollHeight);
        if (i > 0) innerH += gap;
      }
      return {
        nextW: Math.max(stage.offsetWidth, stage.scrollWidth, innerW + padX),
        nextH: Math.max(stage.offsetHeight, stage.scrollHeight, innerH + padY),
      };
    };

    const syncTarget = () => {
      const { nextW, nextH } = measureStage();
      if (!nextW || !nextH) return;
      const nextR = isCapsuleRef.current ? nextH / 2 : 15;
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const springs = springsRef.current;

      // A padded empty stage is about 8px. Never freeze the shell to that box.
      if (nextW <= 12 || nextH <= 12) return;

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
