import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { AgentPanel, APPROVAL_UI, AppPane, ApprovalScreen, type ToolCall } from '../components/screens'
import { Background, Cursor, Headline } from '../components/ui'
import { Camera, Stage } from '../layout'
import { buttonPress, cursorAt, fall, keys, pop, rise, tween } from '../motion'
import { SANS } from '../theme'

// Scene 4 · You approve production (payoff) — 0:19–0:25, 360 frames.
const CALLS: ToolCall[] = [
  { at: 48, done: 66, tool: 'create_deployment', result: 'Draft “Discount guardrail to production”' },
  { at: 70, done: 88, tool: 'validate_deployment', result: 'Production always runs local tests' },
  { at: 92, done: 128, tool: 'wait_for_job', result: 'Validation succeeded · quick deploy ready' },
  { at: 134, done: 152, tool: 'deploy', result: 'Paused: approve in OpenDeployer. The agent has no approve tool.', state: 'awaiting' },
  { at: 290, done: 318, tool: 'get_deployment', result: 'Approved by you · production deploy started' },
]

const LABEL = 'iceecoreeprod'
const SWITCH = 158 // the app pane switches to the approval request
const TYPE = 214
const APPROVE = 280

export const S4Approval: React.FC = () => {
  const frame = useCurrentFrame()
  const enter = rise(frame, 0, 18)
  const exit = fall(frame, 342, 18)

  const typedCount = Math.max(0, Math.min(LABEL.length, Math.floor((frame - TYPE) / 3)))
  const cur = cursorAt(frame, [
    { f: 176, x: 1500, y: 1000 },
    { f: 206, x: APPROVAL_UI.input.x, y: APPROVAL_UI.input.y, arc: 0.15 },
    { f: 262, x: APPROVAL_UI.input.x + 30, y: APPROVAL_UI.input.y + 6 },
    { f: 274, x: APPROVAL_UI.approve.x, y: APPROVAL_UI.approve.y, arc: -0.2 },
  ])

  const camScale = keys(frame, [[0, 1], [40, 1.05], [140, 1.05], [190, 1.14], [292, 1.14], [340, 1.0]])
  const camX = keys(frame, [[0, 960], [40, 700], [140, 700], [190, 1180], [292, 1180], [340, 960]])
  const camY = keys(frame, [[0, 540], [140, 540], [190, 640], [292, 640], [340, 540]])

  return (
    <AbsoluteFill style={{ opacity: Math.min(enter, exit) }}>
      <Background glow="rgba(245,165,36,0.16)" />
      <Stage>
        <Camera scale={camScale} originX={camX} originY={camY} holdInCutdowns>
          <AgentPanel
            frame={frame}
            history="Deployed to iceecoresand · 8 tool calls"
            prompt="Now take it to production."
            typeStart={6}
            sendAt={40}
            calls={CALLS}
            scroll={keys(frame, [[130, 0], [160, 60], [292, 60], [318, 150]])}
            focus={tween(frame, 10, 30, 0, 1) * (1 - tween(frame, 150, 176, 0, 1))}
          />
          <AppPane url={frame < SWITCH ? '127.0.0.1:3000/deployments/…/review' : '127.0.0.1:3000/approvals/…'} focus={tween(frame, SWITCH, SWITCH + 20, 0, 1) * (1 - tween(frame, 300, 330, 0, 1))}>
            {frame < SWITCH ? (
              <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', fontFamily: SANS, color: '#5C6B82', fontSize: 18 }}>
                Agent is validating against production…
              </AbsoluteFill>
            ) : (
              <ApprovalScreen
                frame={frame}
                s={{
                  pageP: rise(frame, SWITCH, 16),
                  typed: LABEL.slice(0, typedCount),
                  approvedP: frame >= APPROVE + 4 ? pop(frame, APPROVE + 4, 26) : 0,
                  pressApprove: buttonPress(frame, APPROVE),
                }}
              />
            )}
          </AppPane>
          <Cursor x={cur.x} y={cur.y} clicks={[208, APPROVE]} opacity={rise(frame, 176, 10) * fall(frame, 312, 14)} />
        </Camera>
      </Stage>
      <Headline text="Production waits for you." start={10} end={196} band="top" size={46} accent={['you']} />
      <Headline text="The agent has no approve tool." start={150} end={276} accent={['no']} />
      <Headline text="You approve. It ships." start={280} end={360} stagger={4} accent={['ships']} />
    </AbsoluteFill>
  )
}
