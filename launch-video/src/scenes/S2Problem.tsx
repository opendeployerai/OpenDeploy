import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { Background, Cursor, Headline, Mono, Window } from '../components/ui'
import { Camera, Stage } from '../layout'
import { cursorAt, fall, keys, pop, rise } from '../motion'
import { C, MONO, SANS } from '../theme'

// Scene 2 · The manual grind (problem) — 0:04–0:11, 420 frames.
const SHEET = { x: 180, y: 260, w: 660, h: 520 }
const SETUP = { x: 630, y: 220, w: 660, h: 580 }
const TERM = { x: 1080, y: 260, w: 660, h: 520 }

const ROWS = [
  ['ApexClass', 'OD_DiscountService'],
  ['ApexClass', 'OD_DiscountServiceTest'],
  ['CustomField', 'Opportunity.Discount_Percent__c'],
  ['Flow', 'Lead_Routing'],
  ['Layout', 'Opportunity Layout'],
  ['PermissionSet', 'Sales_Ops'],
]

// Click frames
const COPY = 62
const PASTE = 134
const TERM_CLICK = 262
const CMD = 'sf project deploy start -x package.xml'

export const S2Problem: React.FC = () => {
  const frame = useCurrentFrame()
  const enter = rise(frame, 0, 20)
  const exit = fall(frame, 404, 16)

  // Which window the camera follows: 0 sheet, 1 setup, 2 terminal.
  const focusX = keys(frame, [
    [0, SHEET.x + SHEET.w / 2],
    [70, SHEET.x + SHEET.w / 2],
    [128, SETUP.x + SETUP.w / 2],
    [236, SETUP.x + SETUP.w / 2],
    [290, TERM.x + TERM.w / 2],
  ])
  const zoom = keys(frame, [[0, 1.04], [60, 1.1], [300, 1.1], [400, 1.04]])

  const cur = cursorAt(frame, [
    { f: 0, x: 560, y: 900 },
    { f: 52, x: SHEET.x + 300, y: SHEET.y + 44 + 52 + 2 * 54 + 26 },
    { f: 126, x: SETUP.x + 560, y: SETUP.y + 44 + 40, arc: 0.25 },
    // Hesitation: drifts back toward the spreadsheet tab, then returns.
    { f: 168, x: SETUP.x + 420, y: SETUP.y + 150, arc: 0.1 },
    { f: 196, x: SHEET.x + 520, y: SHEET.y + 120, arc: -0.2 },
    { f: 224, x: SETUP.x + 300, y: SETUP.y + 260, arc: 0.2 },
    { f: 256, x: TERM.x + 200, y: TERM.y + 120, arc: 0.2 },
  ])

  const typed = Math.max(0, Math.min(CMD.length, Math.floor((frame - (TERM_CLICK + 6)) / 1.4)))
  const errorP = rise(frame, 328, 16)
  const active = frame < 100 ? 0 : frame < 240 ? 1 : 2
  const pasted = frame >= PASTE + 4

  return (
    <AbsoluteFill style={{ opacity: Math.min(enter, exit) }}>
      <Background glow="rgba(229,72,77,0.16)" />
      <Stage>
        <Camera scale={zoom} x={(960 - focusX) * zoom}>
          {/* Spreadsheet */}
          <div style={{ opacity: rise(frame, 0, 24), zIndex: active === 0 ? 3 : 1, position: 'absolute', inset: 0 }}>
            <Window title="components-to-deploy.xlsx" {...SHEET} active={active === 0 ? 1 : 0}>
              <div style={{ display: 'grid', gridTemplateColumns: '48px 220px 1fr', fontSize: 18 }}>
                {['', 'Type', 'Name'].map((h, i) => (
                  <div key={i} style={{ height: 52, display: 'flex', alignItems: 'center', padding: '0 12px', background: '#F1F4F9', fontWeight: 600, color: C.muted, borderBottom: `1px solid ${C.border}` }}>
                    {h}
                  </div>
                ))}
                {ROWS.map((r, i) => {
                  const hl = i === 2 && frame >= COPY ? 1 : 0
                  return (
                    <React.Fragment key={i}>
                      {[String(i + 2), r[0], r[1]].map((cell, j) => (
                        <div
                          key={j}
                          style={{
                            height: 54,
                            display: 'flex',
                            alignItems: 'center',
                            padding: '0 12px',
                            borderBottom: `1px solid ${C.border}`,
                            borderRight: j < 2 ? `1px solid ${C.border}` : undefined,
                            color: j === 0 ? C.muted : C.fg,
                            fontFamily: j === 2 ? MONO : SANS,
                            fontSize: j === 2 ? 16 : 18,
                            background: hl ? '#DCE8FA' : '#fff',
                            outline: hl && j === 2 ? `2px dashed ${C.primaryBright}` : undefined,
                            outlineOffset: -4,
                          }}
                        >
                          {cell}
                        </div>
                      ))}
                    </React.Fragment>
                  )
                })}
              </div>
            </Window>
          </div>

          {/* Setup: change set */}
          <div style={{ opacity: rise(frame, 8, 24), zIndex: active === 1 ? 3 : 2, position: 'absolute', inset: 0 }}>
            <Window title="Setup › Outbound Change Sets › Release-42" {...SETUP} active={active === 1 ? 1 : 0}>
              <div style={{ padding: 24, fontFamily: SANS }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ fontSize: 22, fontWeight: 700, color: C.fg }}>Change Set Components</div>
                  <div
                    style={{
                      padding: '8px 18px',
                      borderRadius: 8,
                      border: `1px solid ${C.border}`,
                      fontSize: 17,
                      fontWeight: 600,
                      color: C.fg,
                      transform: `scale(${keys(frame, [[PASTE - 3, 1], [PASTE + 1, 0.93], [PASTE + 12, 1]])})`,
                    }}
                  >
                    Add
                  </div>
                </div>
                <div style={{ marginTop: 18, border: `1px solid ${C.border}`, borderRadius: 10, overflow: 'hidden' }}>
                  {[
                    ['ApexClass', 'OD_DiscountService'],
                    ['ApexClass', 'OD_DiscountServiceTest'],
                    ...(pasted ? [['CustomField', 'Opportunity.Discount_Percent__c']] : []),
                  ].map((r, i) => {
                    const p = i === 2 ? pop(frame, PASTE + 4, 24) : 1
                    return (
                      <div
                        key={i}
                        style={{
                          display: 'flex',
                          gap: 16,
                          alignItems: 'center',
                          height: 54,
                          padding: '0 16px',
                          borderBottom: `1px solid ${C.border}`,
                          fontSize: 17,
                          background: i === 2 ? '#FFF8E6' : '#fff',
                          transform: `scale(${0.96 + 0.04 * p})`,
                          opacity: p,
                        }}
                      >
                        <span style={{ width: 130, color: C.muted, fontWeight: 600 }}>{r[0]}</span>
                        <Mono style={{ color: C.fg, fontSize: 16 }}>{r[1]}</Mono>
                      </div>
                    )
                  })}
                </div>
                <div style={{ marginTop: 18, fontSize: 16, color: C.muted }}>
                  Did the field come before the class? Is the test in here? Which org was this from?
                </div>
              </div>
            </Window>
          </div>

          {/* Terminal */}
          <div style={{ opacity: rise(frame, 16, 24), zIndex: active === 2 ? 3 : 1, position: 'absolute', inset: 0 }}>
            <Window title="Terminal" dark {...TERM} active={active === 2 ? 1 : 0}>
              <div style={{ padding: 22, fontFamily: MONO, fontSize: 18, lineHeight: 1.7, color: '#C9D4E5' }}>
                <div>
                  <span style={{ color: '#7BE0AE' }}>~/release-42 $</span> {CMD.slice(0, typed)}
                  {frame >= TERM_CLICK && typed < CMD.length && Math.floor(frame / 15) % 2 === 0 ? '▌' : ''}
                </div>
                <div style={{ opacity: errorP, transform: `translateY(${(1 - errorP) * 8}px)` }}>
                  <div style={{ color: '#8A97AD' }}>Deploying v62.0 metadata to prod…</div>
                  <div style={{ color: '#FF8A8E', fontWeight: 500 }}>✖ Deploy failed (0/3 components)</div>
                  <div style={{ color: '#FF8A8E' }}>Variable does not exist: Discount_Percent__c</div>
                  <div style={{ color: '#FF8A8E' }}>Code coverage 0% for OD_DiscountService</div>
                </div>
              </div>
            </Window>
          </div>

          <Cursor x={cur.x} y={cur.y} clicks={[COPY, PASTE, TERM_CLICK]} />
        </Camera>
      </Stage>
      <Headline text="Copy. Paste. Deploy. Pray." start={COPY} starts={[COPY + 4, PASTE + 4, 300, 340]} end={420} band="top" accent={['Pray']} />
    </AbsoluteFill>
  )
}
