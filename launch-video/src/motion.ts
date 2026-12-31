import { Easing, interpolate, spring } from 'remotion'
import { FPS } from './theme'

// Motion rules: nothing moves linearly. Entrances take ~0.5 s with a slight
// overshoot; exits are faster than entrances; camera moves ease in and out.
export const easeOut = Easing.bezier(0.16, 1, 0.3, 1)
export const easeIn = Easing.bezier(0.7, 0, 0.84, 0)
export const easeInOut = Easing.bezier(0.65, 0, 0.35, 1)

const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const

/** Eased interpolation between two frames, clamped. */
export function tween(frame: number, from: number, to: number, a: number, b: number, easing = easeInOut) {
  return interpolate(frame, [from, to], [a, b], { ...clamp, easing })
}

/** Keyframed value: [[frame, value], ...] with eased segments. */
export function keys(frame: number, k: [number, number][], easing = easeInOut) {
  if (frame <= k[0][0]) return k[0][1]
  for (let i = 1; i < k.length; i++) {
    if (frame <= k[i][0]) return tween(frame, k[i - 1][0], k[i][0], k[i - 1][1], k[i][1], easing)
  }
  return k[k.length - 1][1]
}

/** 0→1 entrance with a slight overshoot, starting at `start`. */
export function pop(frame: number, start: number, durationInFrames = 30) {
  return spring({ frame: frame - start, fps: FPS, durationInFrames, config: { damping: 12, stiffness: 130, mass: 0.8 } })
}

/** 0→1 entrance without overshoot. */
export function rise(frame: number, start: number, dur = 30) {
  return tween(frame, start, start + dur, 0, 1, easeOut)
}

/** 1→0 exit, faster than the entrance. */
export function fall(frame: number, start: number, dur = 18) {
  return tween(frame, start, start + dur, 1, 0, easeIn)
}

/** Count from a to b over ~1 s (60 frames) starting at `start`. */
export function count(frame: number, start: number, a: number, b: number, dur = 60) {
  return Math.round(tween(frame, start, start + dur, a, b, easeInOut))
}

/** A slow sine drift so held frames never fully stop. */
export function drift(frame: number, amount = 4, period = 240, phase = 0) {
  return Math.sin(((frame + phase) / period) * Math.PI * 2) * amount
}

export type CursorKey = { f: number; x: number; y: number; arc?: number }

/** Cursor position along arcs between keyframes (quadratic Bézier, eased). */
export function cursorAt(frame: number, k: CursorKey[]) {
  if (frame <= k[0].f) return { x: k[0].x, y: k[0].y }
  for (let i = 1; i < k.length; i++) {
    const a = k[i - 1]
    const b = k[i]
    if (frame <= b.f) {
      const t = tween(frame, a.f, b.f, 0, 1, easeInOut)
      const dx = b.x - a.x
      const dy = b.y - a.y
      const len = Math.hypot(dx, dy) || 1
      const bend = b.arc ?? 0.18
      // Control point: midpoint pushed sideways, like a wrist arc.
      const cx = (a.x + b.x) / 2 + (-dy / len) * len * bend
      const cy = (a.y + b.y) / 2 + (dx / len) * len * bend
      const u = 1 - t
      return { x: u * u * a.x + 2 * u * t * cx + t * t * b.x, y: u * u * a.y + 2 * u * t * cy + t * t * b.y }
    }
  }
  const last = k[k.length - 1]
  return { x: last.x, y: last.y }
}

/** 1 → 0.82 → 1 press around each click frame. */
export function pressScale(frame: number, clicks: number[]) {
  let s = 1
  for (const c of clicks) {
    if (frame >= c - 4 && frame <= c + 10) s = Math.min(s, keys(frame, [[c - 4, 1], [c, 0.82], [c + 10, 1]]))
  }
  return s
}

/** Small press for a button clicked at `click`. */
export function buttonPress(frame: number, click: number) {
  return keys(frame, [[click - 3, 1], [click + 1, 0.94], [click + 12, 1]])
}
