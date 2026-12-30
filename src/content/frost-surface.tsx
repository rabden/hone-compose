import {
  useEffect,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

export interface FrostSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode;
  width?: number | string;
  height?: number | string;
  tintOpacity?: number;
  shine?: number;
  shadow?: number;
  elasticity?: number;
  interactive?: boolean;
}

interface PressSpring {
  value: number;
  speed: number;
  target: number;
}

const PRESS_SPRING = { response: 0.22, damping: 0.72 };

function chase(spring: PressSpring, dt: number) {
  const rate = (2 * Math.PI) / PRESS_SPRING.response;
  const away = spring.value - spring.target;
  const firm = Math.exp(-rate * PRESS_SPRING.damping * dt);
  const swing = rate * Math.sqrt(1 - PRESS_SPRING.damping * PRESS_SPRING.damping);
  const push = (spring.speed + PRESS_SPRING.damping * rate * away) / swing;
  const cos = Math.cos(swing * dt);
  const sin = Math.sin(swing * dt);
  const left = firm * (away * cos + push * sin);
  spring.value = spring.target + left;
  spring.speed = firm * swing * (push * cos - away * sin) - PRESS_SPRING.damping * rate * left;
  if (Math.hypot(spring.value - spring.target, spring.speed * 0.02) < 0.001) {
    spring.value = spring.target;
    spring.speed = 0;
    return false;
  }
  return true;
}

/**
 * Stable frosted stand-in for the page-sampled glass surface.
 * Fill, rim, sheen, shadow, and press live in CSS/DOM so the menu keeps
 * those effects on sites the sampler cannot read.
 */
export function FrostSurface({
  children,
  width = "100%",
  height = "100%",
  tintOpacity = 1,
  shine = 1,
  shadow = 0.5,
  elasticity = 0.3,
  interactive = true,
  className = "",
  style,
  onPointerDown,
  ...rest
}: FrostSurfaceProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const elasticityRef = useRef(elasticity);
  const interactiveRef = useRef(interactive);
  const pressRef = useRef({
    held: false,
    sx: { value: 1, speed: 0, target: 1 },
    sy: { value: 1, speed: 0, target: 1 },
    tx: { value: 0, speed: 0, target: 0 },
    ty: { value: 0, speed: 0, target: 0 },
    raf: 0,
    last: 0,
  });

  useEffect(() => {
    elasticityRef.current = elasticity;
    interactiveRef.current = interactive;
  }, [elasticity, interactive]);

  useEffect(() => {
    const press = pressRef.current;

    const paint = () => {
      const content = contentRef.current;
      const host = hostRef.current;
      if (!content || !host) return;
      const moving =
        Math.abs(press.sx.value - 1) > 0.001 ||
        Math.abs(press.sy.value - 1) > 0.001 ||
        Math.hypot(press.tx.value, press.ty.value) > 0.05;
      content.style.transform = moving
        ? `translate(${press.tx.value.toFixed(2)}px, ${press.ty.value.toFixed(2)}px) scale(${press.sx.value.toFixed(4)}, ${press.sy.value.toFixed(4)})`
        : "";
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - press.last) / 1000));
      press.last = now;
      const busyX = chase(press.sx, dt);
      const busyY = chase(press.sy, dt);
      const busyTx = chase(press.tx, dt);
      const busyTy = chase(press.ty, dt);
      const busy = busyX || busyY || busyTx || busyTy;
      paint();
      press.raf = busy ? requestAnimationFrame(tick) : 0;
    };

    const startTick = () => {
      if (press.raf) return;
      press.last = performance.now();
      press.raf = requestAnimationFrame(tick);
    };

    const rest = () => {
      press.held = false;
      press.sx.target = 1;
      press.sy.target = 1;
      press.tx.target = 0;
      press.ty.target = 0;
      startTick();
    };

    const onUp = () => {
      if (!press.held) return;
      rest();
    };

    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (press.raf) cancelAnimationFrame(press.raf);
      press.raf = 0;
    };
  }, []);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    onPointerDown?.(event);
    if (!interactiveRef.current || event.button !== 0 || event.defaultPrevented) return;
    const host = hostRef.current;
    const press = pressRef.current;
    if (!host) return;
    press.held = true;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const soft = elasticityRef.current;
    if (reduced || soft <= 0) return;
    const rect = host.getBoundingClientRect();
    const nx = rect.width ? (event.clientX - rect.left) / rect.width - 0.5 : 0;
    const ny = rect.height ? (event.clientY - rect.top) / rect.height - 0.5 : 0;
    const squash = 0.045 * soft;
    press.sx.target = 1 - squash * (0.55 + Math.abs(nx));
    press.sy.target = 1 - squash * (0.55 + Math.abs(ny));
    press.tx.target = nx * rect.width * squash * 0.9;
    press.ty.target = ny * rect.height * squash * 0.9;
    if (!press.raf) {
      press.last = performance.now();
      const step = (now: number) => {
        const dt = Math.min(0.05, Math.max(0, (now - press.last) / 1000));
        press.last = now;
        const busyX = chase(press.sx, dt);
        const busyY = chase(press.sy, dt);
        const busyTx = chase(press.tx, dt);
        const busyTy = chase(press.ty, dt);
        const busy = busyX || busyY || busyTx || busyTy;
        const content = contentRef.current;
        if (content) {
          const moving =
            Math.abs(press.sx.value - 1) > 0.001 ||
            Math.abs(press.sy.value - 1) > 0.001 ||
            Math.hypot(press.tx.value, press.ty.value) > 0.05;
          content.style.transform = moving
            ? `translate(${press.tx.value.toFixed(2)}px, ${press.ty.value.toFixed(2)}px) scale(${press.sx.value.toFixed(4)}, ${press.sy.value.toFixed(4)})`
            : "";
        }
        press.raf = busy ? requestAnimationFrame(step) : 0;
      };
      press.raf = requestAnimationFrame(step);
    }
  };

  const frostStyle = {
    width,
    height,
    borderRadius: "inherit",
    ["--hone-frost-tint" as string]: String(tintOpacity),
    ["--hone-frost-shine" as string]: String(shine),
    ["--hone-frost-shadow" as string]: String(shadow),
    ...style,
  } as CSSProperties;

  return (
    <div
      {...rest}
      ref={hostRef}
      className={`hone-frost ${className}`.trim()}
      style={frostStyle}
      onPointerDown={handlePointerDown}
    >
      <div ref={contentRef} className="hone-frost-content">
        {children}
      </div>
    </div>
  );
}
