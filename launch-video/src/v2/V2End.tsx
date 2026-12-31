import React from 'react'
import { AbsoluteFill, Img, staticFile, useCurrentFrame } from 'remotion'
import { useLayout } from '../layout'
import { easeOut, keys, pop, rise, tween } from '../motion'
import { C, MONO, SANS } from '../theme'
import { IsoBackdrop } from './kit'

// End card: logo, tagline, npm + Windows desktop app, supported clients. 540 frames.
const Card: React.FC<{ start: number; icon: React.ReactNode; title: string; children: React.ReactNode; w: number }> = ({ start, icon, title, children, w }) => {
  const frame = useCurrentFrame()
  const p = pop(frame, start, 34)
  return (
    <div
      style={{
        width: w,
        padding: '22px 26px',
        borderRadius: 20,
        background: '#fff',
        border: `1px solid ${C.border}`,
        boxShadow: '0 24px 60px rgba(15,30,60,0.14)',
        opacity: Math.min(1, p * 1.4),
        transform: `translateY(${(1 - p) * 30}px)`,
        fontFamily: SANS,
        textAlign: 'left',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 21, fontWeight: 700, color: C.fg }}>
        {icon}
        {title}
      </div>
      <div style={{ marginTop: 14 }}>{children}</div>
    </div>
  )
}

const Icon: React.FC<{ d: string }> = ({ d }) => (
  <div style={{ width: 40, height: 40, borderRadius: 11, background: '#E6EEFB', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={C.primary} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  </div>
)

export const V2End: React.FC = () => {
  const frame = useCurrentFrame()
  const L = useLayout()
  const portrait = L.format === 'portrait'
  const k = L.format === 'landscape' ? 1 : L.format === 'square' ? 0.8 : 0.86
  const word = tween(frame, 30, 66, 0, 1, easeOut)
  const tag = rise(frame, 64, 24)
  const cardW = portrait ? 860 : 520
  return (
    <AbsoluteFill style={{ opacity: rise(frame, 0, 16) }}>
      <IsoBackdrop tone="light" speed={0.6} />
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', transform: `scale(${keys(frame, [[0, 1], [540, 1.03]])})` }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', transform: `scale(${k})` }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 24, flexDirection: portrait ? 'column' : 'row' }}>
            <Img src={staticFile('rocket-mark.svg')} style={{ width: 110, height: 110, transform: `scale(${0.85 + 0.15 * pop(frame, 0, 40)})`, opacity: rise(frame, 0, 14) }} />
            <div style={{ overflow: 'hidden', width: 540 * word, height: 82 }}>
              <Img src={staticFile('wordmark.svg')} style={{ height: 80, width: 539, display: 'block' }} />
            </div>
          </div>
          <div style={{ marginTop: 30, fontFamily: SANS, fontSize: 46, fontWeight: 700, letterSpacing: -1, color: C.fg, textAlign: 'center', opacity: tag, transform: `translateY(${(1 - tag) * 18}px)` }}>
            Rapid Salesforce delivery,
            <br />
            <span style={{ color: C.primaryBright }}>automated through MCP.</span>
          </div>

          <div style={{ marginTop: 36, display: 'flex', gap: 22, flexDirection: portrait ? 'column' : 'row' }}>
            <Card start={96} w={cardW} title="npm" icon={<Icon d="M4 7l8-4 8 4v10l-8 4-8-4zM12 11v10M4 7l8 4 8-4" />}>
              <div style={{ fontFamily: MONO, fontSize: 18, color: C.fg, background: C.soft, borderRadius: 10, padding: '10px 14px' }}>
                <span style={{ color: C.success }}>$</span> npm i -g @opendeployerai/opendeploy
              </div>
              <div style={{ fontFamily: MONO, fontSize: 16, color: C.muted, padding: '8px 14px 0' }}>
                <span style={{ color: C.success }}>$</span> opendeploy mcp install --client kiro
              </div>
            </Card>
            <Card start={116} w={cardW} title="Desktop app for Windows" icon={<Icon d="M3 5h18v11H3zM8 20h8M12 16v4" />}>
              <div style={{ fontSize: 18, color: C.fg, lineHeight: 1.45 }}>
                Windows 10 and 11 · Node.js included
                <br />
                <span style={{ color: C.muted }}>Download</span>{' '}
                <span style={{ fontFamily: MONO, fontSize: 16, background: C.soft, borderRadius: 6, padding: '2px 8px' }}>OpenDeploy-Setup.exe</span>
                <br />
                <span style={{ color: C.muted, fontSize: 16 }}>from GitHub Releases · auto-updates</span>
              </div>
            </Card>
          </div>

          <div style={{ marginTop: 26, display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center', maxWidth: 1100 }}>
            {['Claude Code', 'Claude Desktop', 'Cursor', 'Kiro', 'VS Code', 'Any MCP client'].map((c, i) => (
              <span key={c} style={{ fontFamily: SANS, fontSize: 18, color: C.primary, padding: '6px 14px', borderRadius: 999, border: '1px solid rgba(31,78,140,0.25)', background: 'rgba(255,255,255,0.85)', opacity: rise(frame, 140 + i * 4, 14) }}>
                {c}
              </span>
            ))}
          </div>
          <div style={{ marginTop: 18, fontFamily: SANS, fontSize: 19, color: C.muted, opacity: rise(frame, 170, 18) }}>
            Open source · AGPL-3.0 · Runs on your machine · <b style={{ color: C.fg }}>opendeployer.dev</b>
          </div>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  )
}
