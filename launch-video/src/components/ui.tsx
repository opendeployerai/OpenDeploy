import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { useLayout } from '../layout'
import { drift, easeOut, fall, pressScale, rise, tween } from '../motion'
import { C, MONO, SANS } from '../theme'

/* ------------------------------------------------------------ background */

export const Background: React.FC<{ tone?: 'night' | 'light'; glow?: string }> = ({ tone = 'night', glow }) => {
  const frame = useCurrentFrame()
  const dx = drift(frame, 60, 900)
  const dy = drift(frame, 40, 1100, 300)
  if (tone === 'light') {
    return (
      <AbsoluteFill
        style={{
          background: `radial-gradient(1200px 800px at ${50 + dx / 20}% ${35 + dy / 20}%, #FFFFFF 0%, ${C.bg} 55%, #E9EEF6 100%)`,
        }}
      />
    )
  }
  return (
    <AbsoluteFill style={{ background: C.night }}>
      <AbsoluteFill
        style={{
          background: `radial-gradient(900px 700px at ${30 + dx / 15}% ${25 + dy / 15}%, ${glow ?? 'rgba(59,116,196,0.35)'} 0%, transparent 70%),
            radial-gradient(800px 700px at ${78 - dx / 15}% ${80 - dy / 15}%, rgba(31,78,140,0.45) 0%, transparent 70%)`,
        }}
      />
      {/* Fine grid */}
      <AbsoluteFill
        style={{
          backgroundImage:
            'linear-gradient(rgba(141,180,240,0.06) 1px, transparent 1px), linear-gradient(90deg, rgba(141,180,240,0.06) 1px, transparent 1px)',
          backgroundSize: '64px 64px',
          backgroundPosition: `${dx / 3}px ${dy / 3}px`,
          maskImage: 'radial-gradient(ellipse at center, black 30%, transparent 80%)',
        }}
      />
    </AbsoluteFill>
  )
}

/* -------------------------------------------------------------- headline */

/**
 * Kinetic headline, word by word. Placed in the band above or below the safe
 * box for the current format, so cutdowns never crop it.
 */
export const Headline: React.FC<{
  text: string
  start: number
  end: number
  band?: 'top' | 'bottom'
  color?: string
  accent?: string[]
  /** Color of accented words; defaults to the sky blue used on dark backgrounds. */
  accentColor?: string
  size?: number
  stagger?: number
  /** Optional start frame per word, to time words to on-screen actions. */
  starts?: number[]
}> = ({ text, start, end, band = 'bottom', color = '#fff', accent = [], accentColor = C.sky, size, stagger = 5, starts }) => {
  const frame = useCurrentFrame()
  const L = useLayout()
  const words = text.split(' ')
  const out = fall(frame, end - 14, 14)
  const y = band === 'top' ? L.topBand : L.bottomBand
  const fontSize = size ? size * (L.headlineSize / 60) : L.headlineSize
  return (
    <div
      style={{
        position: 'absolute',
        left: '50%',
        top: y,
        transform: `translate(-50%, -50%) translateY(${(1 - out) * -16}px)`,
        width: L.headlineWidth,
        textAlign: 'center',
        fontFamily: SANS,
        fontWeight: 700,
        fontSize,
        letterSpacing: -1.5,
        lineHeight: 1.08,
        color,
        opacity: out,
      }}
    >
      {words.map((w, i) => {
        const p = rise(frame, starts?.[i] ?? start + i * stagger, 22)
        const isAccent = accent.includes(w.replace(/[.,?!]/g, ''))
        return (
          <span
            key={i}
            style={{
              display: 'inline-block',
              marginRight: '0.26em',
              opacity: p,
              transform: `translateY(${(1 - p) * 0.5}em)`,
              filter: `blur(${(1 - p) * 8}px)`,
              color: isAccent ? accentColor : undefined,
            }}
          >
            {w}
          </span>
        )
      })}
    </div>
  )
}

/* ---------------------------------------------------------------- cursor */

export const Cursor: React.FC<{ x: number; y: number; clicks?: number[]; opacity?: number }> = ({
  x,
  y,
  clicks = [],
  opacity = 1,
}) => {
  const frame = useCurrentFrame()
  const s = pressScale(frame, clicks)
  // Click ripple
  const ripple = clicks
    .map((c) => frame - c)
    .filter((d) => d >= 0 && d < 24)
    .map((d) => d / 24)[0]
  return (
    <div style={{ position: 'absolute', left: x, top: y, zIndex: 50, opacity, pointerEvents: 'none' }}>
      {ripple !== undefined ? (
        <div
          style={{
            position: 'absolute',
            left: -26,
            top: -26,
            width: 52,
            height: 52,
            borderRadius: 26,
            border: `3px solid ${C.primaryBright}`,
            opacity: 1 - ripple,
            transform: `scale(${0.4 + ripple})`,
          }}
        />
      ) : null}
      <svg
        width="34"
        height="34"
        viewBox="0 0 24 24"
        style={{ transform: `scale(${s})`, transformOrigin: '4px 3px', filter: 'drop-shadow(0 4px 8px rgba(0,0,0,0.35))' }}
      >
        <path d="M4 3l6.5 17 2.4-7.1L20 10.4z" fill="#0B1220" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
      </svg>
    </div>
  )
}

/* --------------------------------------------------------------- counter */

/** "Unshipped changes" counter with a soft red glow that grows as it climbs. */
export const Counter: React.FC<{ value: number; max: number; label: string; opacity?: number; tone?: 'danger' | 'success' }> = ({
  value,
  max,
  label,
  opacity = 1,
  tone = 'danger',
}) => {
  const L = useLayout()
  const heat = Math.min(1, value / max)
  const color = tone === 'success' ? C.success : C.danger
  return (
    <div
      style={{
        position: 'absolute',
        right: L.width - (L.box.x + L.box.w),
        top: L.format === 'landscape' ? L.box.y - 120 : L.box.y - 110 * (L.format === 'portrait' ? 1.4 : 1),
        opacity,
        textAlign: 'right',
        fontFamily: SANS,
      }}
    >
      <div style={{ fontSize: 18, letterSpacing: 2, textTransform: 'uppercase', color: 'rgba(255,255,255,0.6)', fontWeight: 600 }}>
        {label}
      </div>
      <div
        style={{
          fontSize: 64,
          fontWeight: 700,
          color: tone === 'success' && value === 0 ? '#7BE0AE' : '#fff',
          fontVariantNumeric: 'tabular-nums',
          textShadow: `0 0 ${18 + heat * 40}px ${color}${Math.round(40 + heat * 160)
            .toString(16)
            .padStart(2, '0')}`,
        }}
      >
        {value.toLocaleString('en-US')}
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------- window */

export const Window: React.FC<{
  title: string
  x: number
  y: number
  w: number
  h: number
  children?: React.ReactNode
  dark?: boolean
  active?: number
  style?: React.CSSProperties
}> = ({ title, x, y, w, h, children, dark, active = 0, style }) => (
  <div
    style={{
      position: 'absolute',
      left: x,
      top: y,
      width: w,
      height: h,
      borderRadius: 16,
      overflow: 'hidden',
      background: dark ? '#0D1422' : C.card,
      border: `1px solid ${dark ? 'rgba(255,255,255,0.08)' : C.border}`,
      boxShadow: `0 30px 80px rgba(0,0,0,${0.35 + active * 0.2}), 0 0 0 ${active * 3}px rgba(59,116,196,${active * 0.6})`,
      fontFamily: SANS,
      ...style,
    }}
  >
    <div
      style={{
        height: 44,
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '0 16px',
        background: dark ? '#141D2E' : '#F1F4F9',
        borderBottom: `1px solid ${dark ? 'rgba(255,255,255,0.06)' : C.border}`,
      }}
    >
      {['#FF5F57', '#FEBC2E', '#28C840'].map((c) => (
        <div key={c} style={{ width: 12, height: 12, borderRadius: 6, background: c }} />
      ))}
      <div style={{ marginLeft: 12, fontSize: 16, color: dark ? '#8A97AD' : C.muted, fontWeight: 500 }}>{title}</div>
    </div>
    <div style={{ position: 'relative', height: h - 44 }}>{children}</div>
  </div>
)

/* ----------------------------------------------------------------- icons */

export const Check: React.FC<{ size?: number; p?: number; color?: string }> = ({ size = 28, p = 1, color = C.success }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" style={{ transform: `scale(${0.6 + 0.4 * p})`, opacity: Math.min(1, p * 1.5) }}>
    <circle cx="12" cy="12" r="11" fill={color} />
    <path
      d="M7 12.5l3.2 3.2L17 9"
      fill="none"
      stroke="#fff"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeDasharray="16"
      strokeDashoffset={16 * (1 - p)}
    />
  </svg>
)

export const Shield: React.FC<{ size?: number; color?: string }> = ({ size = 28, color = C.primary }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 2l8 3v6c0 5-3.4 9.4-8 11-4.6-1.6-8-6-8-11V5z" />
    <path d="M9 12l2 2 4-4" />
  </svg>
)

/* ----------------------------------------------------------- rocket mark */

const ROCKET_PATHS = [
  'M6.53 14.96Q6.24 14.67 6.53 14.39L7.99 12.93Q8.27 12.64 8.56 12.93L11.07 15.44Q11.36 15.73 11.07 16.01L9.61 17.47Q9.33 17.76 9.04 17.47Z',
  'M8.27 12.64C9.13 7.92 14.79 2.53 21.51 1.63Q22.47 1.53 22.37 2.49C21.47 9.21 16.08 14.87 11.36 15.73',
  'M10.46 7.53L6.14 7.97Q5.23 8.06 4.75 8.84L3.15 11.46Q2.68 12.24 3.59 12.28L7.95 12.48',
  'M16.47 13.54L16.03 17.86Q15.94 18.77 15.16 19.25L12.54 20.85Q11.76 21.32 11.72 20.41L11.52 16.05',
  'M5.6 16.46C3.84 16.53 2.16 18.55 1.63 21.82Q1.54 22.46 2.18 22.37C5.45 21.84 7.47 20.16 7.54 18.4',
]

/** The OpenDeployer rocket, drawn stroke by stroke from `start`. */
export const RocketMark: React.FC<{ size: number; start: number; color?: string }> = ({ size, start, color = '#fff' }) => {
  const frame = useCurrentFrame()
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.23" strokeLinecap="round" strokeLinejoin="round">
      {ROCKET_PATHS.map((d, i) => {
        const p = tween(frame, start + i * 6, start + i * 6 + 34, 0, 1, easeOut)
        return <path key={i} d={d} pathLength={1} strokeDasharray={1} strokeDashoffset={1 - p} />
      })}
      <circle cx="16.39" cy="7.61" r="1.55" opacity={tween(frame, start + 34, start + 44, 0, 1)} />
    </svg>
  )
}

/* ---------------------------------------------------------------- pieces */

export const Pill: React.FC<{ children: React.ReactNode; bg: string; fg: string; style?: React.CSSProperties }> = ({
  children,
  bg,
  fg,
  style,
}) => (
  <span
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      padding: '4px 10px',
      borderRadius: 8,
      background: bg,
      color: fg,
      fontSize: 15,
      fontWeight: 600,
      fontFamily: SANS,
      ...style,
    }}
  >
    {children}
  </span>
)

export const Mono: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => (
  <span style={{ fontFamily: MONO, ...style }}>{children}</span>
)
