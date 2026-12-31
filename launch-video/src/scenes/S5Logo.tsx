import React from 'react'
import { AbsoluteFill, Img, staticFile, useCurrentFrame } from 'remotion'
import { Background, RocketMark } from '../components/ui'
import { useLayout } from '../layout'
import { easeOut, keys, pop, rise, tween } from '../motion'
import { C, MONO, SANS } from '../theme'

// Scene 5 · Logo + CTA — 0:25–0:30, 300 frames (plus a short overlap in).
export const S5Logo: React.FC = () => {
  const frame = useCurrentFrame()
  const L = useLayout()
  const k = L.format === 'landscape' ? 1 : L.format === 'square' ? 0.82 : 0.9
  const push = keys(frame, [[0, 1], [300, 1.04]])
  const word = tween(frame, 40, 76, 0, 1, easeOut)
  const tag = rise(frame, 78, 26)
  const cta = pop(frame, 104, 34)
  const sub = rise(frame, 126, 24)
  return (
    <AbsoluteFill style={{ opacity: rise(frame, 0, 16) }}>
      <Background />
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', transform: `scale(${push})` }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', transform: `scale(${k})` }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 28, flexDirection: L.format === 'portrait' ? 'column' : 'row' }}>
            <div style={{ transform: `scale(${0.9 + 0.1 * pop(frame, 0, 40)})` }}>
              <RocketMark size={132} start={2} />
            </div>
            <div style={{ overflow: 'hidden', width: 540 * word, height: 82 }}>
              <Img src={staticFile('wordmark-white.svg')} style={{ height: 80, width: 539, display: 'block', transform: `translateX(${(1 - word) * -60}px)` }} />
            </div>
          </div>
          <div
            style={{
              marginTop: 40,
              fontFamily: SANS,
              fontSize: 44,
              fontWeight: 600,
              color: '#fff',
              letterSpacing: -1,
              opacity: tag,
              transform: `translateY(${(1 - tag) * 20}px)`,
              textAlign: 'center',
              maxWidth: 1000,
            }}
          >
            Rapid Salesforce delivery,
            <br />
            <span style={{ color: C.sky }}>automated through MCP.</span>
          </div>
          <div
            style={{
              marginTop: 40,
              padding: '16px 28px',
              borderRadius: 14,
              background: 'rgba(255,255,255,0.08)',
              border: '1px solid rgba(141,180,240,0.35)',
              fontFamily: MONO,
              fontSize: 30,
              color: '#E6EEFB',
              opacity: Math.min(1, cta * 1.4),
              transform: `scale(${0.9 + 0.1 * cta})`,
            }}
          >
            <div>
              <span style={{ color: '#7BE0AE' }}>$</span> npm install -g @opendeployerai/opendeploy
            </div>
            <div style={{ fontSize: 24, marginTop: 6, color: '#AEBBD0', opacity: rise(frame, 118, 20) }}>
              <span style={{ color: '#7BE0AE' }}>$</span> opendeploy mcp install --client kiro
            </div>
          </div>
          <div style={{ marginTop: 26, display: 'flex', gap: 12, opacity: sub, flexWrap: 'wrap', justifyContent: 'center', maxWidth: 1000 }}>
            {['Claude Code', 'Cursor', 'Kiro', 'VS Code', 'Any MCP client'].map((c, i) => (
              <span
                key={c}
                style={{
                  fontFamily: SANS,
                  fontSize: 19,
                  color: '#E6EEFB',
                  padding: '6px 14px',
                  borderRadius: 999,
                  border: '1px solid rgba(141,180,240,0.3)',
                  background: 'rgba(141,180,240,0.08)',
                  opacity: rise(frame, 126 + i * 4, 16),
                }}
              >
                {c}
              </span>
            ))}
          </div>
          <div style={{ marginTop: 18, fontFamily: SANS, fontSize: 19, color: 'rgba(230,238,251,0.6)', opacity: rise(frame, 150, 20), textAlign: 'center' }}>
            Open source · AGPL-3.0 · Runs on your machine · opendeployer.dev
          </div>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  )
}
