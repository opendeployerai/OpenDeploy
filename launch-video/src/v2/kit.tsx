import React from 'react'
import { AbsoluteFill, Img, staticFile, useCurrentFrame } from 'remotion'
import { easeOut, keys, tween } from '../motion'
import { C, MONO, SANS } from '../theme'

/** Real screenshots captured with Playwright from OpenDeployer in sample mode (1440x900 CSS px, 2x). */
export const SHOT = (name: string) => staticFile(`screens/v2/${name}.png`)
export const PAGE_W = 1440

/* --------------------------------------------------- isometric backdrop */

const WALL = [
  '06-pipeline-in-qa', '11-approval-detail', '04-stories', '16-dashboard-approval-badge',
  '03-agent-access', '14-pipeline-hotfix-live', '18-agent-activity', '01-dashboard',
  '13-approval-approved', '08-pipeline-in-uat', '10-approvals', '15-pipeline-back-promoted',
]

/**
 * A tilted wall of real app screens drifting slowly, like a product collage. `tone="dark"`
 * sinks it under the night background so it reads as texture behind the UI.
 */
export const IsoBackdrop: React.FC<{ tone?: 'light' | 'dark'; speed?: number; opacity?: number }> = ({ tone = 'light', speed = 1, opacity = 1 }) => {
  const frame = useCurrentFrame()
  const cardW = 760
  const cardH = 475
  const gap = 70
  const cols = 4
  const rows = 4
  return (
    <AbsoluteFill style={{ background: tone === 'light' ? '#EDF1F7' : C.night, overflow: 'hidden', opacity }}>
      <div style={{ position: 'absolute', inset: 0, perspective: 2600 }}>
        <div
          style={{
            position: 'absolute',
            left: '50%',
            top: '50%',
            width: cols * (cardW + gap),
            height: rows * (cardH + gap),
            transform: `translate(-50%, -50%) rotateX(50deg) rotateZ(-36deg) translateY(${-frame * 0.35 * speed}px)`,
            transformStyle: 'preserve-3d',
          }}
        >
          {Array.from({ length: cols * rows }, (_, i) => {
            const col = i % cols
            const row = Math.floor(i / cols)
            // Alternate columns are offset by half a card, like a masonry wall.
            const y = row * (cardH + gap) + (col % 2) * (cardH / 2) - cardH / 2
            const lift = Math.sin((frame / 220) + i) * 6
            return (
              <div
                key={i}
                style={{
                  position: 'absolute',
                  left: col * (cardW + gap),
                  top: y,
                  width: cardW,
                  height: cardH,
                  borderRadius: 22,
                  overflow: 'hidden',
                  background: '#fff',
                  boxShadow: tone === 'light' ? '0 40px 80px rgba(31,55,95,0.16), 0 0 0 1px rgba(20,40,80,0.05)' : '0 40px 80px rgba(0,0,0,0.6)',
                  transform: `translateZ(${lift}px)`,
                }}
              >
                <Img src={SHOT(WALL[i % WALL.length])} style={{ width: cardW, display: 'block' }} />
              </div>
            )
          })}
        </div>
      </div>
      {tone === 'light' ? (
        <AbsoluteFill style={{ background: 'radial-gradient(ellipse 60% 55% at 50% 50%, rgba(237,241,247,0.92) 0%, rgba(237,241,247,0.55) 55%, rgba(237,241,247,0.15) 100%)' }} />
      ) : (
        <AbsoluteFill style={{ background: 'radial-gradient(ellipse 70% 60% at 50% 50%, rgba(5,11,23,0.86) 0%, rgba(5,11,23,0.93) 60%, rgba(5,11,23,0.97) 100%)' }} />
      )}
    </AbsoluteFill>
  )
}

/* ------------------------------------------------------------ app shot */

export type Rect = { x: number; y: number; w: number; h: number }
export type Crop = { x: number; y: number; w: number }
export type Layer = { src: string; opacity: number }

const BAR = 40

/** Maps page CSS px to stage px for a window rect and crop. */
export function mapper(rect: Rect, crop: Crop) {
  const s = rect.w / crop.w
  return {
    scale: s,
    pt: (px: number, py: number) => ({ x: rect.x + (px - crop.x) * s, y: rect.y + BAR + (py - crop.y) * s }),
    box: (b: Rect) => ({ x: rect.x + (b.x - crop.x) * s, y: rect.y + BAR + (b.y - crop.y) * s, w: b.w * s, h: b.h * s }),
    /** Same as `box`, relative to the window (for children of AppShot). */
    local: (b: Rect) => ({ x: (b.x - crop.x) * s, y: BAR + (b.y - crop.y) * s, w: b.w * s, h: b.h * s }),
  }
}

/** Animated crop from keyframes [[frame, x, y, w], ...]. */
export function cropAt(frame: number, k: [number, number, number, number][]): Crop {
  return {
    x: keys(frame, k.map(([f, x]) => [f, x])),
    y: keys(frame, k.map(([f, , y]) => [f, y])),
    w: keys(frame, k.map(([f, , , w]) => [f, w])),
  }
}

/** A browser window showing real screenshots, cropped and cross-faded. */
export const AppShot: React.FC<{ rect: Rect; url: string; layers: Layer[]; crop: Crop; children?: React.ReactNode; glow?: number; dark?: boolean }> = ({
  rect,
  url,
  layers,
  crop,
  children,
  glow = 0,
}) => {
  const s = rect.w / crop.w
  return (
    <div
      style={{
        position: 'absolute',
        left: rect.x,
        top: rect.y,
        width: rect.w,
        height: rect.h,
        borderRadius: 16,
        overflow: 'hidden',
        background: C.bg,
        boxShadow: `0 40px 120px rgba(0,0,0,0.45), 0 0 0 1px rgba(255,255,255,0.1), 0 0 0 ${glow * 3}px rgba(59,116,196,${glow * 0.7})`,
        fontFamily: SANS,
      }}
    >
      <div style={{ height: BAR, display: 'flex', alignItems: 'center', gap: 8, padding: '0 14px', background: '#E9EEF5', borderBottom: `1px solid ${C.border}` }}>
        {['#FF5F57', '#FEBC2E', '#28C840'].map((c) => (
          <div key={c} style={{ width: 11, height: 11, borderRadius: 6, background: c }} />
        ))}
        <div style={{ marginLeft: 14, flex: 1, height: 24, borderRadius: 7, background: '#fff', border: `1px solid ${C.border}`, display: 'flex', alignItems: 'center', padding: '0 10px', fontSize: 13, color: C.muted, fontFamily: MONO }}>
          {url}
        </div>
      </div>
      <div style={{ position: 'relative', height: rect.h - BAR, overflow: 'hidden' }}>
        {layers.map((l) =>
          l.opacity > 0 ? (
            <Img
              key={l.src}
              src={l.src}
              style={{ position: 'absolute', left: -crop.x * s, top: -crop.y * s, width: PAGE_W * s, opacity: l.opacity }}
            />
          ) : null,
        )}
      </div>
      {children}
    </div>
  )
}

/** Cross-fade weights for a timeline of screenshots: [[frame, name], ...]. */
export function timeline(frame: number, t: [number, string][], fade = 14): Layer[] {
  return t.map(([at, name], i) => {
    const inP = i === 0 ? 1 : tween(frame, at, at + fade, 0, 1)
    const next = t[i + 1]
    // Keep the layer fully visible under the next one while it fades in.
    const outP = next ? (frame >= next[0] + fade ? 0 : 1) : 1
    return { src: SHOT(name), opacity: frame < at ? 0 : inP * outP }
  })
}

/* ------------------------------------------------------------ highlight */

/** A soft glowing outline around a stage-px box, drawn in from `start`. */
export const Highlight: React.FC<{ b: Rect; start: number; end?: number; color?: string; pad?: number; radius?: number; label?: string; labelSide?: 'top' | 'bottom' | 'right' }> = ({
  b,
  start,
  end = 1e9,
  color = C.primaryBright,
  pad = 6,
  radius = 10,
  label,
  labelSide = 'top',
}) => {
  const frame = useCurrentFrame()
  const p = tween(frame, start, start + 18, 0, 1, easeOut) * tween(frame, end - 12, end, 1, 0)
  if (p <= 0) return null
  const pulse = 0.5 + 0.5 * Math.sin((frame - start) / 9)
  const x = b.x - pad
  const y = b.y - pad
  const w = b.w + pad * 2
  const h = b.h + pad * 2
  return (
    <>
      <div
        style={{
          position: 'absolute',
          left: x,
          top: y,
          width: w,
          height: h,
          borderRadius: radius,
          border: `3px solid ${color}`,
          boxShadow: `0 0 ${14 + pulse * 18}px ${color}88, inset 0 0 0 9999px ${color}0F`,
          opacity: p,
          transform: `scale(${1.04 - 0.04 * p})`,
          transformOrigin: 'center',
          zIndex: 20,
        }}
      />
      {label ? (
        <div
          style={{
            position: 'absolute',
            left: labelSide === 'right' ? x + w + 12 : x,
            top: labelSide === 'top' ? y - 42 : labelSide === 'bottom' ? y + h + 10 : y + h / 2 - 16,
            padding: '6px 12px',
            borderRadius: 8,
            background: color,
            color: '#fff',
            fontFamily: SANS,
            fontWeight: 600,
            fontSize: 17,
            whiteSpace: 'nowrap',
            opacity: p,
            transform: `translateY(${(1 - p) * 8}px)`,
            zIndex: 21,
            boxShadow: '0 8px 20px rgba(0,0,0,0.25)',
          }}
        >
          {label}
        </div>
      ) : null}
    </>
  )
}

/* ----------------------------------------------------------------- toast */

/** A small dark agent notification card. */
export const AgentToast: React.FC<{ x: number; y: number; w?: number; start: number; end?: number; agent: string; tool: string; text: string; tone?: 'ok' | 'wait' }> = ({
  x,
  y,
  w = 520,
  start,
  end = 1e9,
  agent,
  tool,
  text,
  tone = 'ok',
}) => {
  const frame = useCurrentFrame()
  const p = tween(frame, start, start + 20, 0, 1, easeOut) * tween(frame, end - 12, end, 1, 0)
  if (p <= 0) return null
  const accent = tone === 'wait' ? '#F5A524' : '#7BE0AE'
  return (
    <div
      style={{
        position: 'absolute',
        left: x,
        top: y,
        width: w,
        borderRadius: 14,
        background: 'rgba(13,20,34,0.96)',
        border: `1.5px solid ${accent}66`,
        boxShadow: '0 24px 60px rgba(0,0,0,0.45)',
        padding: '14px 18px',
        fontFamily: SANS,
        opacity: p,
        transform: `translateY(${(1 - p) * 24}px)`,
        zIndex: 30,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: '#C4B5FD', background: 'rgba(124,58,237,0.18)', border: '1px solid rgba(124,58,237,0.45)', borderRadius: 6, padding: '2px 8px' }}>Agent · {agent}</span>
        <span style={{ fontFamily: MONO, fontSize: 16, color: '#E6EEFB', flex: 1 }}>{tool}</span>
        <span style={{ fontSize: 12, fontWeight: 700, color: accent, background: `${accent}22`, borderRadius: 6, padding: '2px 8px' }}>{tone === 'wait' ? 'awaiting approval' : 'OK'}</span>
      </div>
      <div style={{ marginTop: 8, fontSize: 15.5, lineHeight: 1.4, color: tone === 'wait' ? '#F8C977' : '#AEBBD0' }}>{text}</div>
    </div>
  )
}
