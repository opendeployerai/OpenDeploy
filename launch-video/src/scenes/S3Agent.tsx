import React from 'react'
import { AbsoluteFill, useCurrentFrame } from 'remotion'
import { AgentPanel, AppPane, DeploymentScreen, type ToolCall } from '../components/screens'
import { Background, Headline } from '../components/ui'
import { Camera, Stage } from '../layout'
import { count, fall, keys, pop, rise, tween } from '../motion'
import { SANS } from '../theme'

// Scene 3 · The agent ships it (product) — 0:11–0:19, 484 frames.
// Left: an MCP client running OpenDeployer's real tools. Right: the
// OpenDeployer review screen updating as each call lands.
export const S3_CALLS: ToolCall[] = [
  { at: 70, done: 96, tool: 'list_environments', result: 'scratch-dev → iceecoresand → iceecoreeprod' },
  { at: 102, done: 132, tool: 'list_changes', result: '3 changes in scratch-dev (source tracking)' },
  { at: 138, done: 160, tool: 'create_deployment', result: 'Draft “Discount guardrail release” created' },
  { at: 166, done: 188, tool: 'select_changes', result: '3 changes selected' },
  { at: 196, done: 220, tool: 'validate_deployment', result: 'Check-only validation started · RunLocalTests' },
  { at: 226, done: 300, tool: 'wait_for_job', result: 'Validation succeeded · 85/85 tests' },
  { at: 312, done: 340, tool: 'deploy', result: 'Deploying to iceecoresand' },
  { at: 346, done: 400, tool: 'get_deployment', result: 'Succeeded · 3 components in iceecoresand' },
]

const PROMPT = 'Ship the discount guardrail from scratch-dev to the sandbox.'

export const S3Agent: React.FC = () => {
  const frame = useCurrentFrame()
  const enter = pop(frame, 0, 40)
  const exit = fall(frame, 466, 18)

  const created = S3_CALLS[2].done
  const selected = S3_CALLS[3].done
  const validating = S3_CALLS[4].done
  const validated = S3_CALLS[5].done
  const deploying = S3_CALLS[6].done
  const succeeded = S3_CALLS[7].done

  const status =
    frame >= succeeded ? 'succeeded' : frame >= deploying ? 'deploying' : frame >= validated ? 'validated' : frame >= validating ? 'validating' : 'draft'
  const statusAt = { draft: created, validating, validated, deploying, succeeded }[status]
  const progress =
    frame < validating ? 0 : frame < validated ? tween(frame, validating, validated, 0, 1) : frame < deploying ? 1 : frame < succeeded ? tween(frame, deploying, succeeded, 0, 1) : 1

  // Keep the newest tool call in view.
  const scroll = keys(frame, [[200, 0], [236, 70], [318, 150], [352, 230]])

  // Camera: settle on the agent while it starts, drift to the app as results
  // land, ease back to the full split for the payoff.
  const camScale = keys(frame, [[0, 1.0], [60, 1.06], [180, 1.06], [260, 1.06], [420, 1.0]])
  const camX = keys(frame, [[0, 960], [60, 700], [150, 700], [210, 1180], [330, 1180], [420, 960]])

  return (
    <AbsoluteFill style={{ opacity: exit }}>
      <Background glow="rgba(124,58,237,0.22)" />
      <Stage>
        <Camera scale={camScale} originX={camX} originY={540} holdInCutdowns>
          <div style={{ position: 'absolute', inset: 0, opacity: rise(frame, 0, 16), transform: `translateY(${(1 - enter) * 50}px)` }}>
            <AgentPanel frame={frame} prompt={PROMPT} typeStart={10} sendAt={64} calls={S3_CALLS} scroll={scroll} focus={tween(frame, 20, 40, 0, 1) * (1 - tween(frame, 190, 220, 0, 1))} />
            <AppPane url="127.0.0.1:3000/deployments/…/review" enter={rise(frame, 14, 20)} focus={tween(frame, 196, 220, 0, 1) * (1 - tween(frame, 400, 430, 0, 1))}>
              {frame < created ? (
                <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', color: '#8A97AD', fontSize: 18, fontFamily: SANS }}>
                  Waiting for the agent…
                </AbsoluteFill>
              ) : (
                <DeploymentScreen
                  frame={frame - created}
                  s={{
                    pageP: rise(frame, created, 16),
                    changesP: [0, 1, 2].map((i) => pop(frame, selected + i * 6, 24)),
                    status,
                    statusP: pop(frame, statusAt, 20),
                    tests: frame < validating ? 0 : count(frame, validating + 6, 0, 85, 60),
                    validationP: frame >= validated ? 1 : frame >= validating ? 0.6 : 0,
                    progress,
                  }}
                />
              )}
            </AppPane>
          </div>
        </Camera>
      </Stage>
      <Headline text="Rapid Salesforce delivery, automated through MCP." start={6} end={484} band="top" size={46} stagger={4} accent={['MCP']} />
      <Headline text="Your agent runs the deployment." start={80} end={262} accent={['agent']} />
      <Headline text="Same tests. Same gates as the app." start={276} end={484} accent={['gates']} />
    </AbsoluteFill>
  )
}
