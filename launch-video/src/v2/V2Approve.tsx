import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { Cursor, Headline } from '../components/ui'
import { Stage } from '../layout'
import { cursorAt, fall, rise } from '../motion'
import { C, SANS } from '../theme'
import { AgentToast, AppShot, cropAt, Highlight, IsoBackdrop, mapper, timeline } from './kit'

// The hotfix reaches production and stops; you approve on the real screens. 600 frames.
const RECT = { x: 320, y: 180, w: 1280, h: 720 }
const LIST = 130 // approvals list
const DETAIL = 200 // approval detail
const TYPE = 330 // start typing "Production"
const CLICK = 440 // Approve
const LABEL = 'Production'

export const V2Approve: React.FC = () => {
  const frame = useCurrentFrame()
  const crop = cropAt(frame, [
    [0, 170, 170, 1140],
    [120, 170, 170, 1140],
    [LIST, 200, 120, 1040],
    [DETAIL - 4, 200, 120, 1040],
    [DETAIL, 200, 80, 1040],
    [280, 200, 330, 1040],
    [320, 200, 420, 1040],
    [CLICK + 14, 200, 420, 1040],
    [CLICK + 50, 200, 60, 1040],
    [580, 200, 80, 1040],
  ])
  const m = mapper(RECT, crop)
  const typedN = Math.max(0, Math.min(LABEL.length, Math.floor((frame - TYPE) / 4)))
  const layers = timeline(frame, [
    [0, '09-pipeline-hotfix-waiting'],
    [LIST, '10-approvals'],
    // 12 is the same page with "Production" typed; the overlay below types it letter by letter.
    [DETAIL, '12-approval-typed'],
    [CLICK + 6, '13-approval-approved'],
  ], 10)

  // Cursor in stage px, aimed at real element positions.
  const input = m.pt(248 + 120, 770 + 18)
  const approve = m.pt(248 + 38, 818 + 15)
  const row = m.pt(265 + 35, 244 + 9)
  const cur = cursorAt(frame, [
    { f: 80, x: 1500, y: 940 },
    { f: 118, x: row.x, y: row.y, arc: 0.15 },
    { f: 250, x: 1300, y: 640, arc: 0.1 },
    { f: 322, x: input.x, y: input.y, arc: 0.15 },
    { f: 420, x: input.x + 20, y: input.y + 4 },
    { f: 436, x: approve.x, y: approve.y, arc: -0.2 },
  ])

  // While typing, overlay the input so letters appear one by one, until the real typed screenshot fades in.
  const inBox = m.local({ x: 248, y: 770, w: 384, h: 36 })
  const showTyping = frame >= DETAIL && frame < TYPE + LABEL.length * 4 + 10

  return (
    <AbsoluteFill style={{ opacity: Math.min(rise(frame, 0, 16), fall(frame, 584, 16)) }}>
      <IsoBackdrop tone="dark" />
      <Stage>
        <AppShot rect={RECT} url={frame < LIST ? '127.0.0.1:3000/projects/…/pipeline' : frame < DETAIL ? '127.0.0.1:3000/approvals' : '127.0.0.1:3000/approvals/AP0001'} layers={layers} crop={crop}>
          <Highlight b={m.local({ x: 185, y: 550, w: 1070, h: 45 })} start={20} end={LIST} pad={2} color="#F5A524" label="Waiting for you" labelSide="bottom" />
          <Highlight b={m.local({ x: 249, y: 236, w: 942, h: 34 })} start={LIST + 10} end={DETAIL} pad={2} />
          <Highlight b={m.local({ x: 248, y: 377, w: 944, h: 118 })} start={DETAIL + 30} end={300} label="What will change" labelSide="top" />
          <Highlight b={m.local({ x: 248, y: 506, w: 944, h: 50 })} start={250} end={318} color={C.success} label="Tests passed" labelSide="bottom" />
          {showTyping ? (
            <div
              style={{
                position: 'absolute',
                left: inBox.x + 2,
                top: inBox.y + 2,
                width: inBox.w - 4,
                height: inBox.h - 4,
                background: '#fff',
                borderRadius: 6,
                boxShadow: `0 0 0 2px ${C.primaryBright}`,
                display: 'flex',
                alignItems: 'center',
                paddingLeft: 12 * m.scale,
                fontFamily: SANS,
                fontSize: 14 * m.scale,
                color: C.fg,
                zIndex: 5,
              }}
            >
              {LABEL.slice(0, typedN)}
              {frame >= TYPE ? <span style={{ opacity: Math.floor(frame / 12) % 2 ? 0 : 1 }}>|</span> : null}
            </div>
          ) : null}
          <Highlight b={m.local({ x: 248, y: 818, w: 76, h: 30 })} start={CLICK - 30} end={CLICK + 4} pad={4} />
          <Highlight b={m.local({ x: 249, y: 165, w: 942, h: 54 })} start={CLICK + 56} color={C.success} pad={3} label="Approved by you" labelSide="bottom" />
          <Cursor x={cur.x - RECT.x} y={cur.y - RECT.y} clicks={[118, 322, CLICK]} opacity={rise(frame, 80, 10) * fall(frame, 520, 14)} />
        </AppShot>
        <AgentToast x={1040} y={196} w={540} start={10} end={LIST} agent="claude-code" tool="wait_for_job" tone="wait" text="US-0004 validated for Production. Waiting for your approval at /approvals/AP0001." />
        <AgentToast x={1040} y={760} w={540} start={CLICK + 40} agent="claude-code" tool="wait_for_job" text="Approved by you. P0003 deployed to Production." />
      </Stage>
      <Headline text="Production waits for you." start={10} end={330} band="top" accent={['you.']} />
      <Headline text="Check the changes. Check the tests." start={DETAIL + 20} end={330} accent={['changes.', 'tests.']} />
      <Headline text="Type the org name to approve." start={330} end={CLICK + 20} band="top" accent={['approve.']} />
      <Headline text="The agent can’t. Only you can." start={CLICK + 24} end={600} accent={['you']} />
    </AbsoluteFill>
  )
}
