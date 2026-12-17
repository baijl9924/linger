import type { ChromeApi } from "./chrome-types.js";

const OVERLAY_WORLD_NAME = "linger-control-overlay";
const HOST_ID = "__linger_agent_control_overlay__";
const HEARTBEAT_INTERVAL_MS = 800;
const WATCHDOG_TIMEOUT_MS = 2_000;
const CURSOR_REST_MS = 5_000;
const CURSOR_ARRIVAL_TIMEOUT_MS = 1_500;
const OVERLAY_EVAL_TIMEOUT_MS = 300;
const OBSERVE_THROTTLE_MS = 450;
const EVAL_TIMED_OUT = Symbol("overlay-eval-timed-out");

export type CursorActionState =
  | "idle"
  | "observe"
  | "click"
  | "drag"
  | "scroll"
  | "text"
  | "key"
  | "navigate";

export interface MouseOverlayOptions {
  readonly deltaY?: number;
  readonly dragging?: boolean;
}

export interface OverlayViewportMetrics {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly dpr: number;
}

const OVERLAY_CSS = `
:host {
  all: initial;
  --lg-primary: #8A56D6;
  --lg-body-a: #A57AF2;
  --lg-body-b: #7A45D0;
  --lg-orb: #8A56D6;
  --lg-orb-bright: #A57AF2;
  --lg-orb-deep: #7A45D0;
  --lg-halo: #FFFFFF;
  --lg-rim: rgba(25, 10, 50, 0.34);
  --lg-glow: rgba(138, 86, 214, 0.4);
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483647;
  opacity: 1;
  transition: opacity 200ms ease-out;
}
@media print {
  :host {
    display: none;
  }
}
.frame {
  position: fixed;
  inset: 0;
  pointer-events: none;
  box-shadow:
    inset 0 0 0 3px #8A56D6,
    inset 0 0 0 4px rgba(255, 255, 255, 0.24);
}
.glow {
  position: fixed;
  inset: 0;
  pointer-events: none;
  box-shadow: inset 0 0 26px 4px rgb(138 86 214 / 0.4);
  animation: linger-breathe 2.4s ease-in-out infinite;
}
@keyframes linger-breathe {
  0%, 100% { opacity: 0.62; }
  50% { opacity: 1; }
}
.cursor {
  position: fixed;
  top: 0;
  left: 0;
  pointer-events: none;
  opacity: 0;
  transform-origin: 0 0;
  will-change: transform, opacity, filter;
}
.lg-pointer {
  position: relative;
  width: 24px;
  height: 24px;
  transform-origin: 0 0;
  will-change: transform;
}
.lg-svg {
  display: block;
  width: 24px;
  height: 24px;
  overflow: visible;
  transform-origin: 0 0;
  transform: rotate(44deg);
}
.lg-stop-a {
  stop-color: var(--lg-body-a);
}
.lg-stop-b {
  stop-color: var(--lg-body-b);
}
.lg-cursor {
  transform-origin: 0 0;
  filter:
    drop-shadow(0 0.6px 0.7px var(--lg-rim))
    drop-shadow(0 1.4px 2px rgba(25, 10, 50, 0.26))
    drop-shadow(0 0 8px var(--lg-glow));
  transition: transform 220ms cubic-bezier(0.34, 1.56, 0.64, 1);
}
.lg-cursor[data-press] {
  animation: lg-click-squish 340ms cubic-bezier(0.25, 0.85, 0.35, 1) forwards;
}
.cursor[data-action="drag"] .lg-cursor {
  transform: scale(0.94) rotate(-3deg);
  transition: transform 140ms ease-out;
}
.cursor[data-action="scroll"] .lg-cursor {
  animation: lg-scroll-bob 720ms ease-in-out infinite;
}
.cursor[data-action="navigate"] .lg-cursor {
  transform: rotate(4.5deg);
  transition: transform 240ms ease-out;
}
@keyframes lg-click-squish {
  0% { transform: scale(1); }
  28% { transform: scale(0.86); }
  72% { transform: scale(1.02); }
  100% { transform: scale(1); }
}
@keyframes lg-scroll-bob {
  0%, 100% { transform: translateY(0); }
  28% { transform: translateY(-1.4px); }
  74% { transform: translateY(1.4px); }
}
.lg-body {
  fill: url(#lg-body);
  stroke: var(--lg-halo);
  stroke-width: 3;
  stroke-linejoin: round;
  paint-order: stroke fill;
}
.lg-facet {
  fill: var(--lg-body-a);
  fill-opacity: 0.42;
}
.lg-bevel {
  fill: none;
  stroke: rgba(255, 255, 255, 0.58);
  stroke-width: 0.95;
  stroke-linecap: round;
}
.lg-orb-group {
  transform-origin: 14.2px 15.2px;
  animation: lg-orb-breathe 1.6s ease-in-out infinite;
}
.lg-orb {
  fill: var(--lg-orb);
  stroke: var(--lg-halo);
  stroke-width: 2.5;
  paint-order: stroke fill;
  transition: fill 160ms ease;
}
.lg-orb-spec {
  fill: rgba(255, 255, 255, 0.44);
  pointer-events: none;
}
.lg-cursor[data-press] .lg-orb-group {
  animation: lg-orb-click 300ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
.cursor[data-action="observe"] .lg-orb {
  fill: var(--lg-orb-bright);
}
.cursor[data-action="observe"] .lg-orb-group {
  animation: lg-orb-observe 1s ease-in-out infinite;
}
.cursor[data-action="drag"] .lg-orb {
  fill: var(--lg-orb-deep);
}
.cursor[data-action="drag"] .lg-orb-group {
  animation: none;
}
.cursor[data-action="key"] .lg-orb-group {
  animation: lg-orb-key 380ms cubic-bezier(0.2, 0.8, 0.2, 1) infinite;
}
@keyframes lg-orb-breathe {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.06); }
}
@keyframes lg-orb-click {
  0% { transform: scale(1); }
  35% { transform: scale(1.36); }
  100% { transform: scale(1); }
}
@keyframes lg-orb-observe {
  0%, 100% { transform: scale(1); }
  35% { transform: scale(1.14); }
}
@keyframes lg-orb-key {
  0%, 100% { transform: scale(1); }
  35% { transform: scale(1.2); }
}
.lg-orb-ring,
.lg-orb-ring-halo,
.lg-drag-ring {
  fill: none;
  opacity: 0;
  transform-origin: 14.2px 15.2px;
  pointer-events: none;
}
.lg-orb-ring-halo {
  stroke: var(--lg-halo);
  stroke-width: 2.05;
}
.lg-orb-ring {
  stroke: var(--lg-orb-bright);
  stroke-width: 1.15;
}
.lg-drag-ring {
  stroke: var(--lg-orb-deep);
  stroke-width: 1.15;
}
.cursor[data-action="observe"] .lg-orb-ring {
  animation: lg-ring-observe 1s ease-out infinite;
}
.cursor[data-action="observe"] .lg-orb-ring-halo {
  animation: lg-ring-observe-halo 1s ease-out infinite;
}
.cursor[data-action="key"] .lg-orb-ring {
  animation: lg-ring-key 460ms ease-out infinite;
}
.cursor[data-action="key"] .lg-orb-ring-halo {
  animation: lg-ring-key-halo 460ms ease-out infinite;
}
.cursor[data-action="navigate"] .lg-orb-ring {
  stroke: #B98EFF;
  animation: lg-ring-observe 920ms ease-out infinite;
}
.cursor[data-action="navigate"] .lg-orb-ring-halo {
  animation: lg-ring-observe-halo 920ms ease-out infinite;
}
.cursor[data-action="drag"] .lg-drag-ring {
  animation: lg-ring-drag 960ms ease-in-out infinite;
}
@keyframes lg-ring-observe {
  0% { transform: scale(0.52); opacity: 0; }
  18% { opacity: 0.88; }
  85% { transform: scale(1.22); opacity: 0; }
  100% { transform: scale(1.3); opacity: 0; }
}
@keyframes lg-ring-observe-halo {
  0% { transform: scale(0.52); opacity: 0; }
  18% { opacity: 0.56; }
  85% { transform: scale(1.22); opacity: 0; }
  100% { transform: scale(1.3); opacity: 0; }
}
@keyframes lg-ring-key {
  0% { transform: scale(0.68); opacity: 0.25; }
  25% { opacity: 0.92; }
  75% { transform: scale(1.12); opacity: 0.1; }
  100% { transform: scale(0.68); opacity: 0; }
}
@keyframes lg-ring-key-halo {
  0% { transform: scale(0.68); opacity: 0.15; }
  25% { opacity: 0.58; }
  75% { transform: scale(1.12); opacity: 0; }
  100% { transform: scale(0.68); opacity: 0; }
}
@keyframes lg-ring-drag {
  0%, 100% { transform: scale(0.92); opacity: 0.78; }
  50% { transform: scale(1.06); opacity: 0.9; }
}
.lg-scroll-pill {
  position: absolute;
  left: 23px;
  top: 15px;
  width: 3.5px;
  height: 9px;
  border-radius: 999px;
  background: var(--lg-primary);
  box-shadow:
    0 0 0 1.25px var(--lg-halo),
    0 0.8px 2px var(--lg-rim);
  opacity: 0;
  transform: scale(0.8);
  transition: opacity 140ms ease, transform 140ms ease;
  pointer-events: none;
}
.cursor[data-action="scroll"] .lg-scroll-pill {
  opacity: 1;
  transform: scale(1);
}
.lg-scroll-thumb {
  position: absolute;
  left: 0.75px;
  top: 1.5px;
  width: 2px;
  height: 2px;
  border-radius: 50%;
  background: #FFFFFF;
}
.cursor[data-action="scroll"] .lg-scroll-thumb {
  animation: lg-scroll-thumb-down 720ms ease-in-out infinite;
}
.cursor[data-action="scroll"][data-scroll-dir="up"] .lg-scroll-thumb {
  animation: lg-scroll-thumb-up 720ms ease-in-out infinite;
}
@keyframes lg-scroll-thumb-down {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(4px); }
}
@keyframes lg-scroll-thumb-up {
  0%, 100% { transform: translateY(4px); }
  50% { transform: translateY(0); }
}
.lg-text-caret {
  position: absolute;
  left: 23.5px;
  top: 14px;
  width: 2.2px;
  height: 10px;
  border-radius: 999px;
  background: var(--lg-orb-bright);
  box-shadow:
    0 0 0 1.2px var(--lg-halo),
    0 0.8px 2px var(--lg-rim);
  opacity: 0;
  transform: scaleY(0.8);
  transition: opacity 140ms ease, transform 140ms ease;
  pointer-events: none;
}
.cursor[data-action="text"] .lg-text-caret {
  opacity: 1;
  transform: scaleY(1);
  animation: lg-caret-pulse 900ms ease-in-out infinite;
}
@keyframes lg-caret-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.28; }
}
.lg-ripple,
.lg-ripple::after {
  position: fixed;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  box-sizing: border-box;
  pointer-events: none;
}
.lg-ripple {
  border: 1.6px solid var(--lg-primary);
  box-shadow:
    0 0 0 1.4px rgba(255, 255, 255, 0.85),
    0 0 3px var(--lg-rim);
  animation: lg-ring 420ms cubic-bezier(0.2, 0.7, 0.3, 1) forwards;
}
.lg-ripple::after {
  content: "";
  position: absolute;
  left: -1.6px;
  top: -1.6px;
  background: var(--lg-orb-bright);
  animation: lg-core 220ms ease-out forwards;
}
.lg-ripple.lg-ripple-2 {
  opacity: 0;
  animation-delay: 70ms;
}
@keyframes lg-ring {
  0% { transform: scale(0.2); opacity: 0.95; }
  100% { transform: scale(1.04); opacity: 0; }
}
@keyframes lg-core {
  0% { transform: scale(0.28); opacity: 0.62; }
  100% { transform: scale(0.55); opacity: 0; }
}
@media (prefers-color-scheme: dark) {
  :host {
    --lg-primary: #B98EFF;
    --lg-body-a: #D2B4FF;
    --lg-body-b: #A677F6;
    --lg-orb: #B98EFF;
    --lg-orb-bright: #D2B4FF;
    --lg-orb-deep: #8A56D6;
    --lg-rim: rgba(25, 10, 50, 0.42);
    --lg-glow: rgba(185, 142, 255, 0.34);
  }
  .frame {
    box-shadow:
      inset 0 0 0 3px #B98EFF,
      inset 0 0 0 4px rgba(255, 255, 255, 0.24);
  }
  .glow {
    box-shadow: inset 0 0 28px 3px rgb(185 142 255 / 0.34);
  }
}
@media (prefers-reduced-motion: reduce) {
  .glow,
  .lg-orb-group,
  .lg-orb-ring,
  .lg-orb-ring-halo,
  .lg-drag-ring,
  .lg-scroll-thumb,
  .lg-text-caret {
    animation: none;
  }
  .glow {
    opacity: 0.78;
  }
  .lg-cursor,
  .lg-cursor[data-press],
  .cursor[data-action="scroll"] .lg-cursor {
    animation: none;
    transform: none;
    transition: none;
  }
  .cursor[data-action="observe"] .lg-orb-ring,
  .cursor[data-action="key"] .lg-orb-ring,
  .cursor[data-action="navigate"] .lg-orb-ring {
    opacity: 0.7;
    transform: scale(0.95);
  }
  .cursor[data-action="drag"] .lg-drag-ring {
    opacity: 0.78;
  }
  .lg-ripple {
    animation: lg-fade 200ms linear forwards;
    transform: scale(0.6);
  }
  .lg-ripple::after {
    animation: none;
    opacity: 0;
  }
  @keyframes lg-fade {
    from { opacity: 0.8; }
    to { opacity: 0; }
  }
}
`;

// Trusted-Types-safe, CSP-safe viewport border and sculpted Linger virtual
// cursor matching the native cua-driver theme (`com.heylinger.cursor.purple`)
// with a dual-mode spring/Bezier motion engine inside an isolated CDP world.
const OVERLAY_MOUNT_SOURCE = `(() => {
  if (window !== window.top) return;
  const HOST_ID = ${JSON.stringify(HOST_ID)};
  const CSS = ${JSON.stringify(OVERLAY_CSS)};
  const WATCHDOG_MS = ${String(WATCHDOG_TIMEOUT_MS)};
  const CURSOR_REST_MS = ${String(CURSOR_REST_MS)};
  const ARRIVAL_TIMEOUT_MS = ${String(CURSOR_ARRIVAL_TIMEOUT_MS)};

  const REST_ANGLE = -44;
  const BEZIER_DAMPING = 0.9;
  const MAX_RESPONSE = 2.2;
  const MIN_RESPONSE = 0.12;
  const RESPONSE_SCALE = 0.7;
  const PATH_CONFIG = {
    arcFlow: 0.5783555327868779,
    arcSize: 0.2765523188064277,
    boundsMargin: 20,
    candidateCount: 20,
    clickAngleDegrees: REST_ANGLE,
    endpointHandle: 0.15,
    startHandle: 0.41960295031576633,
  };
  const BLUR_MAX = 5;
  const HIDDEN_SCALE = 0.4;
  const THINK_DURATION = 1.41;
  const THINK_PERIOD = 0.66;
  const THINK_AMPLITUDE = 10;
  const DEFAULT_X_RATIO = 0.58;
  const DEFAULT_Y_RATIO = 0.55;
  const FRAME_DT = 1 / 60;
  const FIXED_DT = 1 / 240;
  const MAX_SIM_LAG = 1;
  const SETTLE_EPS = 0.06;
  const ARRIVAL_DIST = 0.85;
  const ARRIVAL_VEL = 12;
  const SCOOT_THRESHOLD = 196;
  const SCOOT_MAX_TILT = 70;
  const SCOOT_STRETCH_WEIGHT = 0.15;

  const SPRING_STRETCH = { dampingFraction: 0.85, response: 0.2 };
  const SPRING_VISIBILITY = { dampingFraction: 0.86, response: 0.42 };
  const SPRING_SCOOT_PROGRESS = { dampingFraction: 0.94, response: 0.19 };
  const SPRING_POSITION = { dampingFraction: 0.9, response: 0.19 };
  const SPRING_ROTATION = { dampingFraction: 0.9, response: 0.12 };
  const SPRING_SCOOT_TILT = { dampingFraction: 0.82, response: 0.055 };
  const SPRING_SCOOT_STRETCH = { dampingFraction: 0.86, response: 0.12 };

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const round3 = (v) => Math.round(v * 1000) / 1000;
  const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  const wrapDeg = (d) => {
    const r = d % 360;
    return r < 0 ? r + 360 : r;
  };
  const deltaDeg = (from, to) => {
    let d = to - from;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    return d;
  };
  const deltaRad = (from, to) => {
    let d = to - from;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    return d;
  };
  const unitVec = (v) => {
    const len = Math.hypot(v.x, v.y);
    return len < 0.001 ? { x: 1, y: 0 } : { x: v.x / len, y: v.y / len };
  };
  const angleVec = (deg) => {
    const rad = deg * (Math.PI / 180);
    return { x: Math.sin(rad), y: -Math.cos(rad) };
  };
  const tangentToDeg = (v) => {
    if (Math.hypot(v.x, v.y) < 0.001) return wrapDeg(REST_ANGLE);
    const u = unitVec(v);
    return wrapDeg((Math.atan2(u.y, u.x) * 180) / Math.PI + 90);
  };
  const clampHandle = (bounds, origin, dir, maxLen) => {
    let len = maxLen;
    if (dir.x < 0) len = Math.min(len, origin.x / -dir.x);
    if (dir.x > 0) len = Math.min(len, (bounds.width - origin.x) / dir.x);
    if (dir.y < 0) len = Math.min(len, origin.y / -dir.y);
    if (dir.y > 0) len = Math.min(len, (bounds.height - origin.y) / dir.y);
    const clamped = Math.max(0, len);
    return { x: origin.x + dir.x * clamped, y: origin.y + dir.y * clamped };
  };
  const evalCubic = (p0, p1, p2, p3, t) => {
    const u = 1 - t;
    const u3 = u * u * u;
    const u2t = 3 * u * u * t;
    const ut2 = 3 * u * t * t;
    const t3 = t * t * t;
    return {
      x: p0.x * u3 + p1.x * u2t + p2.x * ut2 + p3.x * t3,
      y: p0.y * u3 + p1.y * u2t + p2.y * ut2 + p3.y * t3,
    };
  };
  const evalCubicTangent = (p0, seg, t) => {
    const u = 1 - t;
    return {
      x:
        3 * u * u * (seg.control1.x - p0.x) +
        6 * u * t * (seg.control2.x - seg.control1.x) +
        3 * t * t * (seg.end.x - seg.control2.x),
      y:
        3 * u * u * (seg.control1.y - p0.y) +
        6 * u * t * (seg.control2.y - seg.control1.y) +
        3 * t * t * (seg.end.y - seg.control2.y),
    };
  };
  const inBounds = (pt, bounds, margin) =>
    pt.x >= margin &&
    pt.x <= bounds.width - margin &&
    pt.y >= margin &&
    pt.y <= bounds.height - margin;

  const measurePath = (path, bounds, config) => {
    let length = 0;
    let angleChangeEnergy = 0;
    let maxAngleChange = 0;
    let totalTurn = 0;
    let prevAngle = null;
    let staysInBounds =
      bounds == null || config == null
        ? true
        : inBounds(path.start, bounds, config.boundsMargin);
    let segStart = path.start;
    let prevPt = path.start;
    for (const seg of path.segments) {
      for (let i = 1; i <= 24; i += 1) {
        const pt = evalCubic(segStart, seg.control1, seg.control2, seg.end, i / 24);
        length += dist(prevPt, pt);
        if (bounds != null && config != null) {
          staysInBounds = staysInBounds && inBounds(pt, bounds, config.boundsMargin);
        }
        const dx = pt.x - prevPt.x;
        const dy = pt.y - prevPt.y;
        if (Math.hypot(dx, dy) > 0.01) {
          const angle = Math.atan2(dy, dx);
          if (prevAngle != null) {
            const turn = deltaRad(prevAngle, angle);
            angleChangeEnergy += turn * turn;
            maxAngleChange = Math.max(maxAngleChange, Math.abs(turn));
            totalTurn += Math.abs(turn);
          }
          prevAngle = angle;
        }
        prevPt = pt;
      }
      segStart = seg.end;
    }
    return { angleChangeEnergy, length, maxAngleChange, staysInBounds, totalTurn };
  };

  const backwardPenalty = (path) => {
    const clickDir = angleVec(REST_ANGLE);
    const dir = unitVec({ x: path.end.x - path.start.x, y: path.end.y - path.start.y });
    return clamp((-(dir.x * clickDir.x + dir.y * clickDir.y) - 0.08) / 0.92, 0, 1);
  };

  const scorePath = (path, metrics) => {
    const chord = Math.max(1, dist(path.start, path.end));
    const overshoot = Math.max(0, metrics.length / chord - 1);
    const arcCost = path.arc == null ? 0 : 45;
    return (
      metrics.length +
      overshoot * 320 +
      metrics.angleChangeEnergy * 140 +
      metrics.maxAngleChange * 180 +
      metrics.totalTurn * 18 +
      backwardPenalty(path) * 90 +
      arcCost
    );
  };

  const buildBezierPath = (start, end, bounds) => {
    const cfg = PATH_CONFIG;
    const clickTangent = angleVec(cfg.clickAngleDegrees);
    const chord = dist(start, end);
    const delta = { x: end.x - start.x, y: end.y - start.y };
    const chordDir = unitVec(delta);
    const startLen = Math.max(48, Math.min(640, chord * cfg.startHandle, chord * 0.9));
    const endLen = Math.max(48, Math.min(640, chord * cfg.endpointHandle, chord * 0.9));
    const revClick = { x: -clickTangent.x, y: -clickTangent.y };
    const startControl = clampHandle(bounds, start, clickTangent, startLen);
    const endControl = clampHandle(bounds, end, revClick, endLen);
    const perp = { x: -chordDir.y, y: chordDir.x };
    const sign = perp.x * clickTangent.x + perp.y * clickTangent.y >= 0 ? 1 : -1;
    const naturalNormal = { x: perp.x * sign, y: perp.y * sign };
    const midpoint = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    const softStart = clampHandle(bounds, start, clickTangent, startLen * 0.65);
    const softEnd = clampHandle(bounds, end, revClick, endLen * 0.65);
    const arcDistBase = Math.max(50, Math.min(520, chord * cfg.arcSize));
    const arcHandleBase = Math.max(38, Math.min(440, chord * cfg.arcFlow));

    const candidates = [
      {
        arc: null,
        end,
        start,
        segments: [{ control1: startControl, control2: endControl, end }],
      },
      {
        arc: null,
        end,
        start,
        segments: [{ control1: softStart, control2: softEnd, end }],
      },
    ];
    const addArc = (normal, distScale, handleScale) => {
      const h = arcDistBase * distScale;
      const flow = arcHandleBase * handleScale;
      const arc = {
        x: midpoint.x + normal.x * h + clickTangent.x * startLen * 0.16,
        y: midpoint.y + normal.y * h + clickTangent.y * startLen * 0.16,
      };
      const arcIn = { x: arc.x - chordDir.x * flow, y: arc.y - chordDir.y * flow };
      const arcOut = { x: arc.x + chordDir.x * flow, y: arc.y + chordDir.y * flow };
      candidates.push({
        arc,
        end,
        start,
        segments: [
          { control1: startControl, control2: arcIn, end: arc },
          { control1: arcOut, control2: endControl, end },
        ],
      });
    };
    for (const dScale of [0.55, 0.8, 1.05]) {
      for (const hScale of [0.65, 1, 1.35]) {
        addArc(naturalNormal, dScale, hScale);
        addArc({ x: -naturalNormal.x, y: -naturalNormal.y }, dScale, hScale);
      }
    }
    const list = candidates.slice(0, cfg.candidateCount);
    let bestInBounds = list[0];
    let bestInBoundsScore = Number.POSITIVE_INFINITY;
    let bestAny = list[0];
    let bestAnyScore = Number.POSITIVE_INFINITY;
    for (const candidate of list) {
      const metrics = measurePath(candidate, bounds, cfg);
      const score = scorePath(candidate, metrics);
      if (score < bestAnyScore) {
        bestAny = candidate;
        bestAnyScore = score;
      }
      if (metrics.staysInBounds && score < bestInBoundsScore) {
        bestInBounds = candidate;
        bestInBoundsScore = score;
      }
    }
    return bestInBoundsScore === Number.POSITIVE_INFINITY ? bestAny : bestInBounds;
  };

  const samplePath = (path, progress) => {
    const p = clamp(progress, 0, 1);
    const scaled = p === 1 ? path.segments.length - 1 : p * path.segments.length;
    const idx = Math.floor(scaled);
    const seg = path.segments[idx];
    const startPt = idx === 0 ? path.start : path.segments[idx - 1].end;
    const localT = p === 1 ? 1 : scaled - idx;
    return {
      point: evalCubic(startPt, seg.control1, seg.control2, seg.end, localT),
      tangent: evalCubicTangent(startPt, seg, localT),
    };
  };

  const computeBezierSpring = (path) => {
    const metrics = measurePath(path, null, null);
    const chord = Math.max(1, dist(path.start, path.end));
    const overshoot = Math.max(0, metrics.length / chord - 1);
    const lenFactor = clamp((metrics.length - 180) / 760, 0, 1);
    const ovFactor = clamp(overshoot / 0.55, 0, 1);
    const turnFactor = clamp(metrics.totalTurn / (Math.PI * 1.4), 0, 1);
    const energyFactor = clamp(metrics.angleChangeEnergy / 1.25, 0, 1);
    const curveFactor = clamp(ovFactor * 0.42 + turnFactor * 0.38 + energyFactor * 0.2, 0, 1);
    const back = backwardPenalty(path);
    const arcBonus = path.arc == null ? 0 : 0.04;
    const arcScale = path.arc == null ? 1 : 0.9;
    const response = clamp(
      (0.42 + lenFactor * 0.22 + curveFactor * 0.12 + back * 0.28 + arcBonus) *
        RESPONSE_SCALE *
        arcScale,
      MIN_RESPONSE,
      MAX_RESPONSE,
    );
    return { dampingFraction: BEZIER_DAMPING, response };
  };

  const makeSpring = (val, target, cfg) => ({
    dampingFraction: cfg.dampingFraction,
    force: 0,
    response: cfg.response,
    simulationTime: 0,
    scriptTime: 0,
    target,
    value: val,
    velocity: 0,
  });

  const resetSpring = (sp, val) => {
    sp.force = 0;
    sp.simulationTime = 0;
    sp.scriptTime = 0;
    sp.target = val;
    sp.value = val;
    sp.velocity = 0;
  };

  const isSpringSettled = (sp) => {
    if (Math.max(sp.velocity * sp.velocity, sp.force * sp.force) > SETTLE_EPS * SETTLE_EPS) {
      return false;
    }
    const tol = sp.target * 0.01;
    const err = sp.target - sp.value;
    return tol === 0 || err * err <= tol * tol;
  };

  const stepSpring = (sp, dt) => {
    const resp = Math.max(0.001, sp.response);
    const maxK = 1 / (2 * FIXED_DT * FIXED_DT);
    const stiffness = Math.min(((Math.PI * 2) ** 2) / (resp * resp), maxK);
    const damping = Math.sqrt(stiffness) * 2 * sp.dampingFraction;
    sp.scriptTime += Math.max(0, dt);
    if (sp.scriptTime - sp.simulationTime > MAX_SIM_LAG) {
      sp.simulationTime = sp.scriptTime - FRAME_DT;
    }
    while (sp.simulationTime < sp.scriptTime) {
      const half = FIXED_DT / 2;
      const vHalf = sp.velocity + sp.force * half;
      sp.value += vHalf * FIXED_DT;
      sp.force = vHalf * -damping + (sp.target - sp.value) * stiffness;
      sp.velocity = vHalf + sp.force * half;
      sp.simulationTime += FIXED_DT;
    }
    if (isSpringSettled(sp)) {
      sp.value = sp.target;
    }
  };

  const isSpringDone = (sp) => sp.value === sp.target && isSpringSettled(sp);
  const setAngleTarget = (sp, deg) => {
    sp.target = sp.value + deltaDeg(sp.value, deg);
  };
  const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const getViewport = () => ({
    width: window.visualViewport ? window.visualViewport.width : window.innerWidth,
    height: window.visualViewport ? window.visualViewport.height : window.innerHeight,
  });

  const scheduleCleanup = (host) => {
    const prev = globalThis.__lingerOverlayTimer;
    if (prev !== undefined) clearTimeout(prev);
    globalThis.__lingerOverlayTimer = setTimeout(() => {
      if (!host.isConnected) return;
      host.style.opacity = "0";
      setTimeout(() => host.remove(), 220);
    }, WATCHDOG_MS);
  };

  const mount = () => {
    const parent = document.documentElement || document.body;
    if (!parent) return;
    // Keep our own isolated-world DOM reference so we never touch or remove a
    // website's element that happens to reuse the same id attribute.
    const existing = globalThis.__lingerOverlayHost;
    if (existing && existing.isConnected) {
      existing.style.opacity = "1";
      scheduleCleanup(existing);
      return;
    }

    const host = document.createElement("div");
    host.id = HOST_ID;
    host.setAttribute("aria-hidden", "true");
    host.setAttribute("role", "presentation");
    host.setAttribute("data-linger-overlay", "true");
    globalThis.__lingerOverlayHost = host;
    const shadow = host.attachShadow({ mode: "closed" });

    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const style = document.createElement("style");
      style.textContent = CSS;
      shadow.appendChild(style);
    }

    const glow = document.createElement("div");
    glow.className = "glow";
    const frame = document.createElement("div");
    frame.className = "frame";

    const cursor = document.createElement("div");
    cursor.className = "cursor";
    cursor.setAttribute("data-action", "idle");

    const pointer = document.createElement("div");
    pointer.className = "lg-pointer";

    const svgNs = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("class", "lg-svg");
    svg.setAttribute("viewBox", "0 0 22 22");
    svg.setAttribute("width", "24");
    svg.setAttribute("height", "24");
    svg.setAttribute("overflow", "visible");
    svg.setAttribute("aria-hidden", "true");

    const defs = document.createElementNS(svgNs, "defs");
    const grad = document.createElementNS(svgNs, "linearGradient");
    grad.setAttribute("id", "lg-body");
    grad.setAttribute("x1", "0");
    grad.setAttribute("y1", "0");
    grad.setAttribute("x2", "14");
    grad.setAttribute("y2", "17");
    grad.setAttribute("gradientUnits", "userSpaceOnUse");

    const stopA = document.createElementNS(svgNs, "stop");
    stopA.setAttribute("offset", "0");
    stopA.setAttribute("class", "lg-stop-a");
    const stopB = document.createElementNS(svgNs, "stop");
    stopB.setAttribute("offset", "1");
    stopB.setAttribute("class", "lg-stop-b");
    grad.appendChild(stopA);
    grad.appendChild(stopB);
    defs.appendChild(grad);
    svg.appendChild(defs);

    const ringLayer = document.createElementNS(svgNs, "g");
    ringLayer.setAttribute("class", "lg-ring-layer");

    const orbRingHalo = document.createElementNS(svgNs, "circle");
    orbRingHalo.setAttribute("class", "lg-orb-ring-halo");
    orbRingHalo.setAttribute("cx", "14.2");
    orbRingHalo.setAttribute("cy", "15.2");
    orbRingHalo.setAttribute("r", "6.2");

    const orbRing = document.createElementNS(svgNs, "circle");
    orbRing.setAttribute("class", "lg-orb-ring");
    orbRing.setAttribute("cx", "14.2");
    orbRing.setAttribute("cy", "15.2");
    orbRing.setAttribute("r", "6.2");

    const dragRing = document.createElementNS(svgNs, "circle");
    dragRing.setAttribute("class", "lg-drag-ring");
    dragRing.setAttribute("cx", "14.2");
    dragRing.setAttribute("cy", "15.2");
    dragRing.setAttribute("r", "3.8");

    ringLayer.appendChild(orbRingHalo);
    ringLayer.appendChild(orbRing);
    ringLayer.appendChild(dragRing);

    const group = document.createElementNS(svgNs, "g");
    group.setAttribute("class", "lg-cursor");

    const bodyPath = document.createElementNS(svgNs, "path");
    bodyPath.setAttribute("class", "lg-body");
    bodyPath.setAttribute(
      "d",
      "M0 0 L17.4 7.3 C18.9 7.9 18.9 9.0 17.5 9.4 Q9.8 11.2 7.6 18.6 C7.1 20.1 5.8 20.2 5.4 18.7 Z",
    );

    const facetPath = document.createElementNS(svgNs, "path");
    facetPath.setAttribute("class", "lg-facet");
    facetPath.setAttribute(
      "d",
      "M0.8 0.5 L16.6 7.2 C17.0 7.4 16.0 8.2 15.6 8.6 C13.8 9.0 11.0 9.2 9.2 9.6 C7.6 8.8 3.5 6.4 3.5 6.4 Z",
    );

    const bevelPath = document.createElementNS(svgNs, "path");
    bevelPath.setAttribute("class", "lg-bevel");
    bevelPath.setAttribute("d", "M2.4 2.9 L12.8 7.3");

    const orbGroup = document.createElementNS(svgNs, "g");
    orbGroup.setAttribute("class", "lg-orb-group");

    const orb = document.createElementNS(svgNs, "circle");
    orb.setAttribute("class", "lg-orb");
    orb.setAttribute("cx", "14.2");
    orb.setAttribute("cy", "15.2");
    orb.setAttribute("r", "2");

    const orbSpec = document.createElementNS(svgNs, "circle");
    orbSpec.setAttribute("class", "lg-orb-spec");
    orbSpec.setAttribute("cx", "13.7");
    orbSpec.setAttribute("cy", "14.7");
    orbSpec.setAttribute("r", "0.72");

    orbGroup.appendChild(orb);
    orbGroup.appendChild(orbSpec);

    group.appendChild(bodyPath);
    group.appendChild(facetPath);
    group.appendChild(bevelPath);
    group.appendChild(orbGroup);
    svg.appendChild(ringLayer);
    svg.appendChild(group);
    pointer.appendChild(svg);

    const scrollPill = document.createElement("div");
    scrollPill.className = "lg-scroll-pill";
    const scrollThumb = document.createElement("div");
    scrollThumb.className = "lg-scroll-thumb";
    scrollPill.appendChild(scrollThumb);

    const textCaret = document.createElement("div");
    textCaret.className = "lg-text-caret";

    cursor.appendChild(pointer);
    cursor.appendChild(scrollPill);
    cursor.appendChild(textCaret);

    shadow.appendChild(glow);
    shadow.appendChild(frame);
    shadow.appendChild(cursor);
    parent.appendChild(host);

    let engine = null;
    let rafId = null;
    let lastTickMs = nowMs();
    let freshMotionFrame = false;
    let resting = false;
    let restTimer;
    let pressTimer;
    let actionTimer;
    let currentAction = "idle";
    let pendingArrival = null;

    const resolvePendingArrival = () => {
      if (!pendingArrival) return;
      const item = pendingArrival;
      pendingArrival = null;
      if (item.timer !== undefined) clearTimeout(item.timer);
      item.resolve();
    };

    const applyAction = (action, durationMs, scrollDir) => {
      if (actionTimer !== undefined) {
        clearTimeout(actionTimer);
        actionTimer = undefined;
      }
      currentAction = action;
      cursor.setAttribute("data-action", action);
      if (action === "scroll" && scrollDir) {
        cursor.setAttribute("data-scroll-dir", scrollDir);
      } else {
        cursor.removeAttribute("data-scroll-dir");
      }
      if (action !== "idle" && action !== "drag" && durationMs > 0) {
        actionTimer = setTimeout(() => {
          actionTimer = undefined;
          if (currentAction === action) {
            currentAction = "idle";
            cursor.setAttribute("data-action", "idle");
            cursor.removeAttribute("data-scroll-dir");
          }
        }, durationMs);
      }
    };

    const createEngine = (pt, visible) => {
      const restAngle = wrapDeg(REST_ANGLE);
      const vis = visible ? 1 : 0;
      return {
        motion: null,
        point: pt,
        positionXSpring: makeSpring(pt.x, pt.x, SPRING_POSITION),
        positionYSpring: makeSpring(pt.y, pt.y, SPRING_POSITION),
        rotation: restAngle,
        rotationSpring: makeSpring(restAngle, restAngle, SPRING_ROTATION),
        scootAxisRotation: 0,
        scootAxisSpring: makeSpring(0, 0, SPRING_ROTATION),
        scootRotationSpring: makeSpring(0, 0, SPRING_SCOOT_TILT),
        scootStretchSpring: makeSpring(1, 1, SPRING_SCOOT_STRETCH),
        stretchSpring: makeSpring(1, 1, SPRING_STRETCH),
        thinkStartedAt: null,
        visibilitySpring: makeSpring(vis, vis, SPRING_VISIBILITY),
      };
    };

    const snapPosition = (st, pt) => {
      st.point = pt;
      resetSpring(st.positionXSpring, pt.x);
      resetSpring(st.positionYSpring, pt.y);
    };

    const resetScoot = (st) => {
      resetSpring(st.scootAxisSpring, 0);
      resetSpring(st.scootRotationSpring, 0);
      resetSpring(st.scootStretchSpring, 1);
      st.scootAxisRotation = 0;
    };

    const snapAll = (st, pt) => {
      st.motion = null;
      snapPosition(st, pt);
      resetSpring(st.rotationSpring, wrapDeg(REST_ANGLE));
      st.rotation = st.rotationSpring.value;
      resetScoot(st);
      resetSpring(st.stretchSpring, 1);
    };

    const setPositionSpringTuning = (st, response, dampingFraction) => {
      st.positionXSpring.response = response;
      st.positionYSpring.response = response;
      st.positionXSpring.dampingFraction = dampingFraction;
      st.positionYSpring.dampingFraction = dampingFraction;
    };

    const stepPositionAndAngles = (st, dt) => {
      const prev = st.point;
      stepSpring(st.positionXSpring, dt);
      stepSpring(st.positionYSpring, dt);
      stepSpring(st.rotationSpring, dt);
      stepSpring(st.scootAxisSpring, dt);
      const next = { x: st.positionXSpring.value, y: st.positionYSpring.value };
      const speed = dist(prev, next) / Math.max(dt, FIXED_DT);
      st.point = next;
      st.rotation = st.rotationSpring.value;
      st.scootAxisRotation = st.scootAxisSpring.value;
      return { point: next, speed };
    };

    const hasSettledAt = (st, target) =>
      dist(st.point, target) <= ARRIVAL_DIST &&
      Math.abs(st.positionXSpring.velocity) <= ARRIVAL_VEL &&
      Math.abs(st.positionYSpring.velocity) <= ARRIVAL_VEL;

    const projectAlongSegment = (pt, start, end) => {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const lenSq = dx * dx + dy * dy;
      return lenSq < 0.001
        ? 1
        : clamp(((pt.x - start.x) * dx + (pt.y - start.y) * dy) / lenSq, 0, 1);
    };

    const startMotion = (st, target, bounds) => {
      st.thinkStartedAt = null;
      const from = { x: st.point.x, y: st.point.y };
      if (dist(from, target) <= SCOOT_THRESHOLD) {
        const dir = unitVec({ x: target.x - from.x, y: target.y - from.y });
        const axisRotation =
          Math.hypot(dir.x, dir.y) < 0.001
            ? 0
            : (Math.atan2(dir.y, dir.x) * 180) / Math.PI;
        const rotationTarget = clamp(dir.x * 0.75 + -dir.y * 0.62, -1, 1) * SCOOT_MAX_TILT;
        setPositionSpringTuning(st, SPRING_POSITION.response, SPRING_POSITION.dampingFraction);
        st.positionXSpring.target = target.x;
        st.positionYSpring.target = target.y;
        setAngleTarget(st.rotationSpring, wrapDeg(REST_ANGLE));
        setAngleTarget(st.scootAxisSpring, axisRotation);
        st.motion = {
          axisRotation,
          end: target,
          mode: "scoot",
          progressSpring: makeSpring(0, 1, SPRING_SCOOT_PROGRESS),
          rotationTarget,
          start: from,
        };
        return;
      }
      const path = buildBezierPath(from, target, bounds);
      const springCfg = computeBezierSpring(path);
      setPositionSpringTuning(
        st,
        clamp(springCfg.response * 0.18, 0.035, 0.12),
        springCfg.dampingFraction,
      );
      st.motion = {
        mode: "bezier",
        path,
        progressSpring: makeSpring(0, 1, springCfg),
      };
    };

    const stepMotion = (st, dt, ts) => {
      if (st.motion == null) {
        st.stretchSpring.target = 1;
        st.scootStretchSpring.target = 1;
        st.scootRotationSpring.target = 0;
        return false;
      }
      const safeDt = Math.max(0, dt);
      st.thinkStartedAt = null;
      if (st.motion.mode === "scoot") {
        const m = st.motion;
        stepSpring(m.progressSpring, safeDt);
        st.positionXSpring.target = m.end.x;
        st.positionYSpring.target = m.end.y;
        setAngleTarget(st.scootAxisSpring, m.axisRotation);
        setAngleTarget(st.rotationSpring, wrapDeg(REST_ANGLE));
        const moved = stepPositionAndAngles(st, safeDt);
        const prog = projectAlongSegment(moved.point, m.start, m.end);
        const wave = Math.sin(Math.min(1, prog) * Math.PI);
        st.stretchSpring.target = 1;
        st.scootStretchSpring.target = lerp(1, 1 - wave, SCOOT_STRETCH_WEIGHT);
        st.scootRotationSpring.target = m.rotationTarget * wave;
        if (
          prog >= 0.999 &&
          Math.abs(m.progressSpring.velocity) < 0.01 &&
          hasSettledAt(st, m.end)
        ) {
          snapPosition(st, m.end);
          resetSpring(st.rotationSpring, wrapDeg(REST_ANGLE));
          st.rotation = st.rotationSpring.value;
          resetScoot(st);
          resetSpring(st.stretchSpring, 1);
          st.motion = null;
          st.thinkStartedAt = ts;
          return true;
        }
        return false;
      }
      const m = st.motion;
      st.scootStretchSpring.target = 1;
      st.scootRotationSpring.target = 0;
      stepSpring(m.progressSpring, safeDt);
      const prog = clamp(m.progressSpring.value, 0, 1);
      const sample = samplePath(m.path, prog);
      st.positionXSpring.target = sample.point.x;
      st.positionYSpring.target = sample.point.y;
      setAngleTarget(st.rotationSpring, tangentToDeg(sample.tangent));
      setAngleTarget(st.scootAxisSpring, 0);
      const moved = stepPositionAndAngles(st, safeDt);
      st.stretchSpring.target = clamp(1 - moved.speed / 5500, 0.65, 1);
      if (
        prog >= 0.999 &&
        Math.abs(m.progressSpring.velocity) < 0.01 &&
        hasSettledAt(st, sample.point)
      ) {
        const finalSample = samplePath(m.path, 1);
        const finalAngle = tangentToDeg(finalSample.tangent);
        snapPosition(st, finalSample.point);
        resetSpring(st.rotationSpring, finalAngle);
        st.rotation = finalAngle;
        resetSpring(st.scootAxisSpring, 0);
        st.scootAxisRotation = 0;
        resetSpring(st.stretchSpring, 1);
        st.motion = null;
        st.thinkStartedAt = ts;
        return true;
      }
      return false;
    };

    const stepAll = (st, dt, ts) => {
      const arrived = stepMotion(st, dt, ts);
      stepSpring(st.visibilitySpring, dt);
      stepSpring(st.stretchSpring, dt);
      stepSpring(st.scootStretchSpring, dt);
      stepSpring(st.scootRotationSpring, dt);
      return arrived;
    };

    const needsFrames = (st) =>
      st.motion != null ||
      st.thinkStartedAt != null ||
      !isSpringDone(st.positionXSpring) ||
      !isSpringDone(st.positionYSpring) ||
      !isSpringDone(st.rotationSpring) ||
      !isSpringDone(st.scootAxisSpring) ||
      !isSpringDone(st.scootRotationSpring) ||
      !isSpringDone(st.scootStretchSpring) ||
      !isSpringDone(st.stretchSpring) ||
      !isSpringDone(st.visibilitySpring);

    const thinkRotation = (st, ts) => {
      if (st.thinkStartedAt == null) return st.rotation;
      const elapsed = (ts - st.thinkStartedAt) / 1000;
      if (elapsed < 0) return st.rotation;
      const frac = Math.min(1, elapsed / THINK_DURATION);
      if (frac >= 1) {
        st.thinkStartedAt = null;
        return st.rotation;
      }
      const env = Math.sin(frac * Math.PI);
      const osc = Math.sin((elapsed / THINK_PERIOD) * Math.PI * 2) * env;
      return st.rotation + osc * THINK_AMPLITUDE;
    };

    const render = (st, ts) => {
      const vis = clamp(st.visibilitySpring.value, 0, 1);
      const visScale = lerp(HIDDEN_SCALE, 1, vis);
      const blur = lerp(BLUR_MAX, 0, vis);
      const opacity = resting ? vis * 0.78 : vis;
      cursor.style.transform =
        "translate3d(" +
        round3(st.point.x) +
        "px," +
        round3(st.point.y) +
        "px,0) scale(" +
        round3(visScale) +
        ")";
      cursor.style.opacity = String(round3(opacity));
      cursor.style.filter = blur > 0.05 ? "blur(" + round3(blur) + "px)" : "none";

      const rot = thinkRotation(st, ts);
      const scootAxis = st.scootAxisRotation;
      const scootStretch = clamp(st.scootStretchSpring.value, 0, 1);
      const pointerTransforms = [];
      if (Math.abs(deltaDeg(0, scootAxis)) > 0.001 || Math.abs(scootStretch - 1) > 0.001) {
        pointerTransforms.push(
          "rotate(" + round3(scootAxis) + "deg)",
          "scale(1," + round3(scootStretch) + ")",
          "rotate(" + round3(-scootAxis) + "deg)",
        );
      }
      pointerTransforms.push(
        "rotate(" + round3(wrapDeg(rot + st.scootRotationSpring.value)) + "deg)",
        "scale(" + round3(st.stretchSpring.value) + ",1)",
      );
      pointer.style.transform = pointerTransforms.join(" ");
    };

    const scheduleFrame = () => {
      if (rafId !== null || engine === null || !host.isConnected) return;
      rafId = requestAnimationFrame((ts) => {
        rafId = null;
        if (engine === null || !host.isConnected) {
          resolvePendingArrival();
          return;
        }
        const dt = freshMotionFrame ? FRAME_DT : Math.max(FRAME_DT, (ts - lastTickMs) / 1000);
        freshMotionFrame = false;
        lastTickMs = ts;
        const arrived = stepAll(engine, dt, ts);
        render(engine, ts);
        if (arrived) {
          resolvePendingArrival();
        }
        if (needsFrames(engine)) {
          scheduleFrame();
        }
      });
    };

    const bumpActivity = () => {
      resting = false;
      if (restTimer !== undefined) clearTimeout(restTimer);
      restTimer = setTimeout(() => {
        resting = true;
        if (engine) render(engine, nowMs());
      }, CURSOR_REST_MS);
    };

    const triggerPress = () => {
      group.removeAttribute("data-press");
      // Force restart of the click squish keyframe on rapid consecutive clicks.
      void group.getBoundingClientRect();
      group.setAttribute("data-press", "");
      if (pressTimer !== undefined) clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        group.removeAttribute("data-press");
      }, 340);
    };

    const releasePress = () => {
      if (pressTimer !== undefined) {
        clearTimeout(pressTimer);
        pressTimer = undefined;
      }
      group.removeAttribute("data-press");
    };

    const spawnRipples = (x, y) => {
      const left = Math.round(x) - 16 + "px";
      const top = Math.round(y) - 16 + "px";
      const r1 = document.createElement("div");
      r1.className = "lg-ripple";
      r1.style.left = left;
      r1.style.top = top;
      const r2 = document.createElement("div");
      r2.className = "lg-ripple lg-ripple-2";
      r2.style.left = left;
      r2.style.top = top;
      shadow.appendChild(r1);
      shadow.appendChild(r2);
      setTimeout(() => {
        r1.remove();
        r2.remove();
      }, 540);
    };

    const reducedMotion = () =>
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const clampPoint = (bounds, x, y) => ({
      x: clamp(x != null ? x : Math.round(bounds.width * DEFAULT_X_RATIO), 0, bounds.width),
      y: clamp(y != null ? y : Math.round(bounds.height * DEFAULT_Y_RATIO), 0, bounds.height),
    });

    globalThis.__lingerCursorSync = (x, y, show) => {
      if (!host.isConnected) return;
      const bounds = getViewport();
      const target = clampPoint(bounds, x, y);
      if (engine === null) {
        engine = createEngine(target, Boolean(show));
        if (show && x == null) {
          engine.thinkStartedAt = nowMs();
        }
      } else {
        engine.visibilitySpring.target = show ? 1 : 0;
        if (x != null && y != null) {
          snapAll(engine, target);
          if (show) resetSpring(engine.visibilitySpring, 1);
        }
      }
      render(engine, nowMs());
      if (needsFrames(engine)) scheduleFrame();
    };

    globalThis.__lingerCursorMove = (x, y, animate, dragging) => {
      resolvePendingArrival();
      if (!host.isConnected) return Promise.resolve();
      const bounds = getViewport();
      const target = clampPoint(bounds, x, y);
      if (engine === null) {
        const startPt = clampPoint(bounds, null, null);
        engine = createEngine(startPt, true);
      }
      engine.visibilitySpring.target = 1;
      resetSpring(engine.visibilitySpring, 1);
      engine.thinkStartedAt = null;
      if (dragging) {
        applyAction("drag", 0);
      } else if (currentAction === "drag" || currentAction === "observe") {
        applyAction("idle", 0);
      }
      bumpActivity();

      const distance = dist(engine.point, target);
      if (!animate || reducedMotion() || distance < 0.5) {
        snapAll(engine, target);
        render(engine, nowMs());
        return Promise.resolve();
      }

      startMotion(engine, target, bounds);
      freshMotionFrame = true;
      lastTickMs = nowMs();
      render(engine, lastTickMs);

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pendingArrival && pendingArrival.resolve === resolve) {
            pendingArrival = null;
            if (engine) {
              snapAll(engine, target);
              render(engine, nowMs());
            }
            resolve();
          }
        }, ARRIVAL_TIMEOUT_MS);
        pendingArrival = { resolve, timer };
        scheduleFrame();
      });
    };

    globalThis.__lingerCursorClick = (type, x, y, deltaY) => {
      if (!host.isConnected) return;
      const bounds = getViewport();
      const target = clampPoint(bounds, x, y);
      if (engine === null) {
        engine = createEngine(target, true);
      } else if (dist(engine.point, target) >= 0.5) {
        snapAll(engine, target);
      }
      resetSpring(engine.visibilitySpring, 1);
      render(engine, nowMs());
      if (type === "mousePressed") {
        applyAction("click", 360);
        triggerPress();
        spawnRipples(target.x, target.y);
      } else if (type === "mouseReleased") {
        releasePress();
        if (currentAction === "drag") {
          applyAction("idle", 0);
        }
      } else if (type === "mouseWheel") {
        const dir = typeof deltaY === "number" && deltaY < 0 ? "up" : "down";
        applyAction("scroll", 750, dir);
      }
      bumpActivity();
    };

    globalThis.__lingerCursorAction = (action, durationMs) => {
      if (!host.isConnected) return;
      const bounds = getViewport();
      if (engine === null) {
        engine = createEngine(clampPoint(bounds, null, null), true);
      }
      if (
        action === "observe" &&
        (currentAction === "click" ||
          currentAction === "drag" ||
          currentAction === "scroll" ||
          currentAction === "text" ||
          currentAction === "key")
      ) {
        return;
      }
      engine.visibilitySpring.target = 1;
      resetSpring(engine.visibilitySpring, 1);
      applyAction(action, typeof durationMs === "number" ? durationMs : 950);
      bumpActivity();
      render(engine, nowMs());
      if (needsFrames(engine)) scheduleFrame();
    };

    globalThis.__lingerCursorKeepAwake = () => {
      if (!host.isConnected || engine === null) return;
      engine.visibilitySpring.target = 1;
      bumpActivity();
      render(engine, nowMs());
      if (needsFrames(engine)) scheduleFrame();
    };

    globalThis.__lingerOverlayPing = () => {
      if (host.isConnected) scheduleCleanup(host);
    };
    scheduleCleanup(host);
    if (globalThis.__lingerPendingSync) {
      const pending = globalThis.__lingerPendingSync;
      globalThis.__lingerPendingSync = undefined;
      globalThis.__lingerCursorSync(pending.x, pending.y, pending.show);
    }
  };

  if (document.documentElement) {
    mount();
  } else {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  }
})();`;

const OVERLAY_PING_SOURCE = `(() => {
  if (typeof globalThis.__lingerOverlayPing === "function") {
    globalThis.__lingerOverlayPing();
  }
})();`;

const CURSOR_AWAKE_SOURCE = `(() => {
  if (typeof globalThis.__lingerCursorKeepAwake === "function") {
    globalThis.__lingerCursorKeepAwake();
  }
})();`;

const OVERLAY_UNMOUNT_SOURCE = `(() => {
  if (globalThis.__lingerOverlayTimer !== undefined) {
    clearTimeout(globalThis.__lingerOverlayTimer);
    globalThis.__lingerOverlayTimer = undefined;
  }
  const el = globalThis.__lingerOverlayHost;
  globalThis.__lingerOverlayHost = undefined;
  if (!el || !el.isConnected) return;
  el.style.opacity = "0";
  setTimeout(() => el.remove(), 200);
})();`;

const HIDE_AND_MEASURE_SOURCE = `(() => {
  const el = globalThis.__lingerOverlayHost;
  if (el && el.isConnected) el.style.display = "none";
  const vv = window.visualViewport;
  return {
    x: vv ? vv.pageLeft : window.scrollX,
    y: vv ? vv.pageTop : window.scrollY,
    width: vv ? vv.width : window.innerWidth,
    height: vv ? vv.height : window.innerHeight,
    scale: vv ? vv.scale : 1,
    dpr: window.devicePixelRatio || 1,
  };
})();`;

const SHOW_OVERLAY_SOURCE = `(() => {
  const el = globalThis.__lingerOverlayHost;
  if (el && el.isConnected) el.style.display = "";
})();`;

function cursorSyncSource(
  pos: { readonly x: number; readonly y: number } | undefined,
): string {
  const xArg = pos ? String(pos.x) : "null";
  const yArg = pos ? String(pos.y) : "null";
  return `(() => {
    if (typeof globalThis.__lingerCursorSync === "function") {
      globalThis.__lingerCursorSync(${xArg}, ${yArg}, true);
    } else {
      globalThis.__lingerPendingSync = { x: ${xArg}, y: ${yArg}, show: true };
    }
  })();`;
}

function cursorMoveSource(
  x: number,
  y: number,
  animate: boolean,
  dragging = false,
): string {
  const dragArg = dragging ? ", true" : "";
  return `(() => {
    if (typeof globalThis.__lingerCursorMove === "function") {
      return globalThis.__lingerCursorMove(${String(x)}, ${String(y)}, ${animate ? "true" : "false"}${dragArg});
    }
  })();`;
}

function cursorClickSource(
  type: string,
  x: number,
  y: number,
  deltaY?: number,
): string {
  const deltaArg =
    typeof deltaY === "number" && Number.isFinite(deltaY)
      ? `, ${String(deltaY)}`
      : "";
  return `(() => {
    if (typeof globalThis.__lingerCursorClick === "function") {
      globalThis.__lingerCursorClick(${JSON.stringify(type)}, ${String(x)}, ${String(y)}${deltaArg});
    }
  })();`;
}

function cursorActionSource(
  action: CursorActionState,
  durationMs: number,
): string {
  return `(() => {
    if (typeof globalThis.__lingerCursorAction === "function") {
      globalThis.__lingerCursorAction(${JSON.stringify(action)}, ${String(durationMs)});
    }
  })();`;
}

/**
 * Renders the Linger purple (`#8A56D6` / `#B98EFF`) inset viewport border and
 * sculpted virtual cursor matching the native Computer Use theme
 * (`com.heylinger.cursor.purple`) across idle, observe, click, drag, scroll,
 * text, key, and navigate states inside an isolated CDP world.
 */
export class TabOverlay {
  readonly #api: ChromeApi;
  readonly #tabId: number;
  readonly #worldContextIdsBySession = new Map<
    string | undefined,
    Set<number>
  >();
  #scriptIdentifier: string | undefined;
  #mainFrameId: string | undefined;
  #activeContextId: number | undefined;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #lastCursor: { readonly x: number; readonly y: number } | undefined;
  #lastObserveAt = 0;
  #installEpoch = 0;
  #screenshotHideDepth = 0;
  #visible: boolean;
  #dialogOpen = false;
  #lastHideTimedOut = false;

  constructor(api: ChromeApi, tabId: number, initialVisible = false) {
    this.#api = api;
    this.#tabId = tabId;
    this.#visible = initialVisible;
  }

  get lastHideTimedOut(): boolean {
    return this.#lastHideTimedOut;
  }

  setVisible(visible: boolean): void {
    this.#visible = visible;
  }

  setDialogOpen(open: boolean): void {
    this.#dialogOpen = open;
  }

  async install(): Promise<void> {
    const epoch = ++this.#installEpoch;
    const target = { tabId: this.#tabId };
    const added = await this.#api.debugger
      .sendCommand(target, "Page.addScriptToEvaluateOnNewDocument", {
        source: OVERLAY_MOUNT_SOURCE,
        worldName: OVERLAY_WORLD_NAME,
      })
      .catch(() => undefined);
    const identifier =
      typeof added === "object" &&
      added !== null &&
      typeof (added as { identifier?: unknown }).identifier === "string"
        ? (added as { identifier: string }).identifier
        : undefined;
    if (epoch !== this.#installEpoch) {
      if (identifier) {
        await this.#api.debugger
          .sendCommand(target, "Page.removeScriptToEvaluateOnNewDocument", {
            identifier,
          })
          .catch(() => {});
      }
      return;
    }
    this.#scriptIdentifier = identifier;

    await this.ensureMounted(epoch);
    if (epoch !== this.#installEpoch) return;
    this.#startHeartbeat();
  }

  async ensureMounted(expectedEpoch = this.#installEpoch): Promise<boolean> {
    if (this.#dialogOpen) return false;
    const target = { tabId: this.#tabId };
    const tree = await this.#api.debugger
      .sendCommand(target, "Page.getFrameTree")
      .catch(() => undefined);
    if (expectedEpoch !== this.#installEpoch || this.#dialogOpen) return false;
    const frameId = extractMainFrameId(tree);
    if (!frameId) return false;
    this.#mainFrameId = frameId;

    const world = await this.#api.debugger
      .sendCommand(target, "Page.createIsolatedWorld", {
        frameId,
        worldName: OVERLAY_WORLD_NAME,
        grantUniveralAccess: false,
      })
      .catch(() => undefined);
    if (expectedEpoch !== this.#installEpoch || this.#dialogOpen) return false;
    const contextId =
      typeof world === "object" &&
      world !== null &&
      typeof (world as { executionContextId?: unknown }).executionContextId ===
        "number"
        ? (world as { executionContextId: number }).executionContextId
        : undefined;
    if (contextId === undefined) return false;

    this.#trackWorldContext(undefined, contextId);
    this.#activeContextId = contextId;
    const mounted = await this.#evalOverlayRaw({
      contextId,
      expression: OVERLAY_MOUNT_SOURCE,
      silent: true,
    });
    if (
      expectedEpoch !== this.#installEpoch ||
      this.#dialogOpen ||
      mounted === EVAL_TIMED_OUT
    ) {
      return false;
    }
    await this.#syncCursor(contextId);
    return true;
  }

  async handleMouseEvent(
    type: string,
    x: number,
    y: number,
    options?: MouseOverlayOptions,
  ): Promise<void> {
    if (this.#dialogOpen || !Number.isFinite(x) || !Number.isFinite(y)) return;
    if (this.#activeContextId === undefined) {
      const mounted = await this.ensureMounted();
      if (!mounted) return;
    }
    const contextId = this.#activeContextId;
    if (contextId === undefined) return;

    if (type === "mouseMoved") {
      const prev = this.#lastCursor;
      if (prev && Math.hypot(x - prev.x, y - prev.y) < 0.5) {
        return;
      }
      this.#lastCursor = { x, y };
      await this.#moveCursor(
        contextId,
        x,
        y,
        this.#visible,
        Boolean(options?.dragging),
      );
      return;
    }

    if (type === "mousePressed") {
      const prev = this.#lastCursor;
      if (!prev || Math.hypot(x - prev.x, y - prev.y) >= 2) {
        this.#lastCursor = { x, y };
        void this.#moveCursor(contextId, x, y, false, false);
      } else {
        this.#lastCursor = { x, y };
      }
      // Trigger the press ripple fire-and-forget so real clicks never stall.
      void this.#evalOverlay({
        contextId,
        expression: cursorClickSource("mousePressed", x, y),
        silent: true,
      });
      return;
    }

    if (type === "mouseReleased" || type === "mouseWheel") {
      this.#lastCursor = { x, y };
      void this.#evalOverlay({
        contextId,
        expression: cursorClickSource(type, x, y, options?.deltaY),
        silent: true,
      });
    }
  }

  setAction(action: CursorActionState, durationMs = 950): void {
    const contextId = this.#activeContextId;
    if (contextId === undefined || this.#dialogOpen) return;
    void this.#evalOverlay({
      contextId,
      expression: cursorActionSource(action, durationMs),
      silent: true,
    });
  }

  notifyObserveActivity(): void {
    const now = Date.now();
    if (now - this.#lastObserveAt < OBSERVE_THROTTLE_MS) return;
    this.#lastObserveAt = now;
    this.setAction("observe", 1_050);
  }

  notifyKeyboardActivity(): void {
    const contextId = this.#activeContextId;
    if (contextId === undefined || this.#dialogOpen) return;
    void this.#evalOverlay({
      contextId,
      expression: CURSOR_AWAKE_SOURCE,
      silent: true,
    });
  }

  async hideForScreenshot(): Promise<OverlayViewportMetrics | undefined> {
    this.#lastHideTimedOut = false;
    if (this.#dialogOpen) return undefined;
    this.#screenshotHideDepth += 1;
    if (this.#activeContextId === undefined) {
      const mounted = await this.ensureMounted();
      if (!mounted) {
        this.#lastHideTimedOut = true;
        return undefined;
      }
    }
    const contextId = this.#activeContextId;
    if (contextId === undefined) return undefined;
    // Measure viewport inside the isolated overlay world so page scripts
    // cannot spoof window.visualViewport or observe Runtime.evaluate calls.
    const result = await this.#evalOverlayRaw({
      contextId,
      expression: HIDE_AND_MEASURE_SOURCE,
      returnByValue: true,
      silent: true,
    });
    if (result === EVAL_TIMED_OUT) {
      this.#lastHideTimedOut = true;
      return undefined;
    }
    return extractViewportMetrics(result);
  }

  showAfterScreenshot(): void {
    this.#screenshotHideDepth = Math.max(0, this.#screenshotHideDepth - 1);
    if (this.#screenshotHideDepth > 0 || this.#dialogOpen) return;
    const contextId = this.#activeContextId;
    if (contextId === undefined) return;
    void this.#evalOverlay({
      contextId,
      expression: SHOW_OVERLAY_SOURCE,
      silent: true,
    });
  }

  stopHeartbeat(): void {
    this.#installEpoch += 1;
    this.#screenshotHideDepth = 0;
    this.#worldContextIdsBySession.clear();
    this.#clearHeartbeatTimer();
  }

  async uninstall(): Promise<void> {
    this.stopHeartbeat();
    const target = { tabId: this.#tabId };
    const identifier = this.#scriptIdentifier;
    const contextId = this.#activeContextId;
    const dialogOpen = this.#dialogOpen;
    this.#scriptIdentifier = undefined;
    this.#mainFrameId = undefined;
    this.#activeContextId = undefined;
    this.#lastCursor = undefined;
    this.#lastObserveAt = 0;
    this.#dialogOpen = false;
    this.#worldContextIdsBySession.clear();
    if (identifier) {
      await this.#api.debugger
        .sendCommand(target, "Page.removeScriptToEvaluateOnNewDocument", {
          identifier,
        })
        .catch(() => {});
    }
    if (contextId !== undefined && !dialogOpen) {
      await this.#evalOverlay({
        contextId,
        expression: OVERLAY_UNMOUNT_SOURCE,
        silent: true,
      });
    }
  }

  /**
   * Consumes isolated-world lifecycle events so they are never forwarded to
   * the Playwright relay, and syncs the persisted cursor immediately onto new
   * top-frame documents after navigation (ignoring child iframes).
   */
  interceptEvent(method: string, params: unknown, sessionId?: string): boolean {
    const sessionKey =
      sessionId !== undefined && sessionId.length > 0 ? sessionId : undefined;
    if (method === "Runtime.executionContextCreated") {
      const context =
        typeof params === "object" && params !== null
          ? (
              params as {
                context?: {
                  id?: unknown;
                  name?: unknown;
                  auxData?: { frameId?: unknown };
                };
              }
            ).context
          : undefined;
      if (
        context?.name === OVERLAY_WORLD_NAME &&
        typeof context.id === "number"
      ) {
        this.#trackWorldContext(sessionKey, context.id);
        const frameId =
          typeof context.auxData?.frameId === "string"
            ? context.auxData.frameId
            : undefined;
        // Only adopt top-level main-frame contexts on the primary tab session
        // so dynamically inserted iframes never steal overlay heartbeats.
        if (
          sessionKey === undefined &&
          (this.#mainFrameId === undefined ||
            frameId === undefined ||
            frameId === this.#mainFrameId)
        ) {
          this.#activeContextId = context.id;
          void this.#syncCursor(context.id);
        }
        return true;
      }
      return false;
    }
    if (method === "Runtime.executionContextDestroyed") {
      const id =
        typeof params === "object" && params !== null
          ? (params as { executionContextId?: unknown }).executionContextId
          : undefined;
      const sessionContexts = this.#worldContextIdsBySession.get(sessionKey);
      if (typeof id === "number" && sessionContexts?.delete(id)) {
        if (sessionContexts.size === 0) {
          this.#worldContextIdsBySession.delete(sessionKey);
        }
        if (sessionKey === undefined && this.#activeContextId === id) {
          this.#activeContextId = undefined;
        }
        return true;
      }
      return false;
    }
    if (method === "Runtime.executionContextsCleared") {
      this.#worldContextIdsBySession.delete(sessionKey);
      if (sessionKey === undefined) {
        this.#activeContextId = undefined;
      }
      return false;
    }
    if (method === "Target.detachedFromTarget") {
      const detachedSessionId =
        typeof params === "object" && params !== null
          ? (params as { sessionId?: unknown }).sessionId
          : undefined;
      if (
        typeof detachedSessionId === "string" &&
        detachedSessionId.length > 0
      ) {
        this.#worldContextIdsBySession.delete(detachedSessionId);
      }
      return false;
    }
    return false;
  }

  #trackWorldContext(sessionKey: string | undefined, contextId: number): void {
    let sessionContexts = this.#worldContextIdsBySession.get(sessionKey);
    if (sessionContexts === undefined) {
      sessionContexts = new Set<number>();
      this.#worldContextIdsBySession.set(sessionKey, sessionContexts);
    }
    sessionContexts.add(contextId);
  }

  async #moveCursor(
    contextId: number,
    x: number,
    y: number,
    animate: boolean,
    dragging: boolean,
  ): Promise<void> {
    // Never await animation arrival during drags or on non-visible tabs.
    const shouldAnimate = animate && !dragging;
    const evalPromise = this.#evalOverlay({
      contextId,
      expression: cursorMoveSource(x, y, shouldAnimate, dragging),
      awaitPromise: shouldAnimate,
      silent: true,
    });
    if (!shouldAnimate) {
      void evalPromise;
      return;
    }
    await evalPromise;
  }

  async #syncCursor(contextId: number): Promise<void> {
    await this.#evalOverlay({
      contextId,
      expression: cursorSyncSource(this.#lastCursor),
      silent: true,
    });
  }

  async #evalOverlay(
    params: Record<string, unknown>,
    timeoutMs = OVERLAY_EVAL_TIMEOUT_MS,
  ): Promise<unknown> {
    const result = await this.#evalOverlayRaw(params, timeoutMs);
    return result === EVAL_TIMED_OUT ? undefined : result;
  }

  async #evalOverlayRaw(
    params: Record<string, unknown>,
    timeoutMs = OVERLAY_EVAL_TIMEOUT_MS,
  ): Promise<unknown> {
    if (this.#dialogOpen) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof EVAL_TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(EVAL_TIMED_OUT), timeoutMs);
    });
    try {
      return await Promise.race([
        this.#api.debugger
          .sendCommand({ tabId: this.#tabId }, "Runtime.evaluate", params)
          .catch(() => undefined),
        timeout,
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  #clearHeartbeatTimer(): void {
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
  }

  #startHeartbeat(): void {
    this.#clearHeartbeatTimer();
    this.#heartbeatTimer = setInterval(() => {
      const contextId = this.#activeContextId;
      if (contextId === undefined || this.#dialogOpen) return;
      void this.#evalOverlay({
        contextId,
        expression: OVERLAY_PING_SOURCE,
        silent: true,
      });
    }, HEARTBEAT_INTERVAL_MS);
  }
}

function extractMainFrameId(tree: unknown): string | undefined {
  if (typeof tree !== "object" || tree === null) return undefined;
  const frameTree = (tree as { frameTree?: { frame?: { id?: unknown } } })
    .frameTree;
  return typeof frameTree?.frame?.id === "string"
    ? frameTree.frame.id
    : undefined;
}

function extractViewportMetrics(
  reply: unknown,
): OverlayViewportMetrics | undefined {
  if (typeof reply !== "object" || reply === null) return undefined;
  const value = (reply as { result?: { value?: unknown } }).result?.value;
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (
    typeof v["x"] !== "number" ||
    typeof v["y"] !== "number" ||
    typeof v["width"] !== "number" ||
    typeof v["height"] !== "number" ||
    typeof v["scale"] !== "number" ||
    typeof v["dpr"] !== "number" ||
    v["width"] <= 0 ||
    v["height"] <= 0
  ) {
    return undefined;
  }
  return {
    x: v["x"],
    y: v["y"],
    width: v["width"],
    height: v["height"],
    scale: v["scale"],
    dpr: v["dpr"],
  };
}
