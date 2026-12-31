import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { Background, Counter, Headline } from '../components/ui'
import { Camera, Stage } from '../layout'
import { count, drift, fall, keys, pop, rise } from '../motion'
import { C, MONO, SANS } from '../theme'

// Scene 1 · Pile-up (hook) — 0:00–0:04, 240 frames.
const CHIPS: [string, string][] = [
  ['ApexClass', 'AccountService'],
  ['Flow', 'Lead_Routing'],
  ['CustomField', 'Opportunity.Discount__c'],
  ['Layout', 'Case-Support Layout'],
  ['PermissionSet', 'Sales_Ops'],
  ['LightningComponentBundle', 'quoteEditor'],
  ['ValidationRule', 'Close_Date_Required'],
  ['ApexTrigger', 'OpportunityTrigger'],
  ['Profile', 'System Administrator'],
  ['CustomObject', 'Invoice__c'],
  ['FlexiPage', 'Account_Record_Page'],
  ['ApexClass', 'InvoiceBatch'],
  ['CustomField', 'Account.Tier__c'],
  ['Flow', 'Renewal_Reminder'],
  ['EmailTemplate', 'Quote_Sent'],
  ['ApexClass', 'OD_DiscountService'],
]

// Deterministic pseudo-random so every render is identical.
const rand = (i: number, salt: number) => {
  const x = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453
  return x - Math.floor(x)
}

export const S1Hook: React.FC = () => {
  const frame = useCurrentFrame()
  const push = keys(frame, [[0, 1], [240, 1.06]])
  const exit = fall(frame, 222, 18)
  return (
    <AbsoluteFill style={{ opacity: exit }}>
      <Background glow="rgba(229,72,77,0.18)" />
      <Stage>
        <Camera scale={push}>
          {CHIPS.map(([type, name], i) => {
            const start = 6 + i * 6
            const p = pop(frame, start, 36)
            // Pile: columns centered in the safe box, stacking upward.
            const col = i % 4
            const row = Math.floor(i / 4)
            // Columns 240 px apart keep the pile inside the safe box (also in 1:1 and 9:16).
            const tx = 960 + (col - 1.5) * 240 + (rand(i, 1) - 0.5) * 40
            const ty = 760 - row * 92 + (rand(i, 2) - 0.5) * 24
            const rot = (rand(i, 3) - 0.5) * 14
            const y = ty - (1 - p) * 520
            return (
              <div
                key={i}
                style={{
                  position: 'absolute',
                  left: tx,
                  top: y + drift(frame, 3, 200, i * 20),
                  transform: `translate(-50%, -50%) rotate(${rot * p}deg)`,
                  opacity: rise(frame, start, 8),
                  background: 'rgba(255,255,255,0.96)',
                  borderRadius: 12,
                  padding: '12px 18px',
                  boxShadow: '0 14px 30px rgba(0,0,0,0.35)',
                  fontFamily: SANS,
                  whiteSpace: 'nowrap',
                  borderLeft: `5px solid ${i % 3 === 0 ? C.danger : i % 3 === 1 ? C.primaryBright : '#F5A524'}`,
                }}
              >
                <div style={{ fontSize: 14, color: C.muted, fontWeight: 600 }}>{type}</div>
                <div style={{ fontSize: 20, color: C.fg, fontWeight: 600, fontFamily: MONO }}>{name}</div>
              </div>
            )
          })}
        </Camera>
      </Stage>
      <Counter label="Changes waiting" value={count(frame, 40, 0, 2604, 60)} max={2604} opacity={rise(frame, 30, 16)} />
      <Headline text="2,604 changes. Which ones ship?" start={70} end={240} accent={['ship']} />
    </AbsoluteFill>
  )
}
