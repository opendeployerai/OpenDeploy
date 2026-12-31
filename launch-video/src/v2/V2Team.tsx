import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { Headline, RocketMark } from '../components/ui'
import { Stage } from '../layout'
import { drift, fall, pop, rise, tween } from '../motion'
import { C, MONO, SANS } from '../theme'
import { IsoBackdrop } from './kit'

// Meet the release team: two agents, five orgs, one pipeline. 440 frames.
const ORGS = [
  { label: 'Dev', x: 470, y: 650 },
  { label: 'QA', x: 720, y: 650 },
  { label: 'UAT', x: 980, y: 590 },
  { label: 'Hotfix', x: 980, y: 720 },
  { label: 'Production', x: 1280, y: 650, prod: true },
]
const LINKS: [number, number][] = [[0, 1], [1, 2], [2, 4], [3, 4]]

const AgentCard: React.FC<{ x: number; y: number; name: string; role: string; start: number; color: string }> = ({ x, y, name, role, start, color }) => {
  const frame = useCurrentFrame()
  const p = pop(frame, start, 36)
  return (
    <div
      style={{
        position: 'absolute',
        left: x,
        top: y + drift(frame, 5, 240, start),
        width: 400,
        padding: '22px 24px',
        borderRadius: 20,
        background: '#0D1422',
        boxShadow: '0 30px 70px rgba(15,30,60,0.35)',
        fontFamily: SANS,
        opacity: Math.min(1, p * 1.4),
        transform: `translateY(${(1 - p) * 40}px) scale(${0.94 + 0.06 * p})`,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ width: 46, height: 46, borderRadius: 12, background: `${color}26`, border: `1.5px solid ${color}88`, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="8" width="16" height="12" rx="3" />
            <path d="M12 4v4M9 13h.01M15 13h.01M9 17h6" />
          </svg>
        </div>
        <div>
          <div style={{ fontSize: 15, color: '#C4B5FD', fontWeight: 600 }}>Agent · {name}</div>
          <div style={{ fontSize: 21, color: '#fff', fontWeight: 600 }}>{role}</div>
        </div>
      </div>
      <div style={{ marginTop: 14, display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, color: '#7BE0AE', fontFamily: MONO }}>
        <span style={{ width: 8, height: 8, borderRadius: 4, background: '#28C840', boxShadow: '0 0 8px #28C840' }} />
        opendeploy · MCP connected
      </div>
    </div>
  )
}

export const V2Team: React.FC = () => {
  const frame = useCurrentFrame()
  const exit = fall(frame, 424, 16)
  return (
    <AbsoluteFill style={{ opacity: Math.min(rise(frame, 0, 18), exit) }}>
      <IsoBackdrop tone="light" />
      <Stage>
        {/* Center mark */}
        <div style={{ position: 'absolute', left: 960, top: 270, transform: `translate(-50%, -50%) scale(${0.9 + 0.1 * pop(frame, 6, 40)})`, opacity: rise(frame, 6, 16), display: 'flex', alignItems: 'center', gap: 16 }}>
          <div style={{ width: 72, height: 72, borderRadius: 20, background: C.primary, display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 20px 40px rgba(31,78,140,0.35)' }}>
            <RocketMark size={48} start={8} />
          </div>
        </div>

        <AgentCard x={390} y={360} name="kiro" role="Release train" start={70} color="#A78BFA" />
        <AgentCard x={1130} y={360} name="claude-code" role="Urgent hotfix" start={96} color="#F5A524" />

        {/* Org pipeline */}
        <svg width={1920} height={1080} style={{ position: 'absolute', left: 0, top: 0 }}>
          {LINKS.map(([a, b], i) => {
            const A = ORGS[a]
            const B = ORGS[b]
            const p = tween(frame, 190 + i * 14, 230 + i * 14, 0, 1)
            const x1 = A.x + 90
            const x2 = B.x - 90
            const d = `M${x1} ${A.y} C ${(x1 + x2) / 2} ${A.y}, ${(x1 + x2) / 2} ${B.y}, ${x2} ${B.y}`
            return <path key={i} d={d} fill="none" stroke={C.primaryBright} strokeWidth={3} strokeLinecap="round" pathLength={1} strokeDasharray={1} strokeDashoffset={1 - p} />
          })}
        </svg>
        {ORGS.map((o, i) => {
          const p = pop(frame, 150 + i * 10, 30)
          return (
            <div
              key={o.label}
              style={{
                position: 'absolute',
                left: o.x,
                top: o.y,
                transform: `translate(-50%, -50%) scale(${0.85 + 0.15 * p})`,
                opacity: Math.min(1, p * 1.4),
                width: 180,
                padding: '14px 0',
                borderRadius: 14,
                textAlign: 'center',
                background: '#fff',
                border: `1.5px solid ${o.prod ? C.danger : C.border}`,
                boxShadow: '0 16px 36px rgba(15,30,60,0.14)',
                fontFamily: SANS,
              }}
            >
              <div style={{ fontSize: 22, fontWeight: 700, color: C.fg }}>{o.label}</div>
              <div style={{ fontSize: 14, color: o.prod ? C.danger : C.muted, marginTop: 2 }}>{o.prod ? 'approval required' : 'sandbox'}</div>
            </div>
          )
        })}
      </Stage>
      <Headline text="Meet your new release team." start={20} end={440} band="top" color={C.fg} accentColor={C.primaryBright} accent={['release', 'team']} />
      <Headline text="Two agents. Five orgs. One pipeline." start={150} end={440} color={C.fg} accentColor={C.primaryBright} accent={['Two', 'Five', 'One']} />
    </AbsoluteFill>
  )
}
