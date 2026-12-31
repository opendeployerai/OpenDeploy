import React from 'react'
import { Check, Mono, Shield } from './ui'
import { pop } from '../motion'
import { C, MONO, SANS } from '../theme'

/* ======================================================================
 * Two panes inside the safe box (stage 320,180 1280x720):
 *   AgentPanel  stage x 320..820   (an MCP client running OpenDeployer tools)
 *   AppPane     stage x 840..1600  (OpenDeployer, rebuilt from the real screens)
 * ==================================================================== */

export const AGENT = { x: 320, y: 180, w: 500, h: 720 }
export const APP = { x: 840, y: 180, w: 760, h: 720 }

/* ------------------------------------------------------------- shared */

const TitleBar: React.FC<{ title: string; dark?: boolean; right?: React.ReactNode }> = ({ title, dark, right }) => (
  <div
    style={{
      height: 44,
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      padding: '0 16px',
      background: dark ? '#141D2E' : '#EDF1F7',
      borderBottom: `1px solid ${dark ? 'rgba(255,255,255,0.06)' : C.border}`,
      flexShrink: 0,
    }}
  >
    {['#FF5F57', '#FEBC2E', '#28C840'].map((c) => (
      <div key={c} style={{ width: 12, height: 12, borderRadius: 6, background: c }} />
    ))}
    <div style={{ marginLeft: 12, fontSize: 15, color: dark ? '#8A97AD' : C.muted, flex: 1 }}>{title}</div>
    {right}
  </div>
)

const Spinner: React.FC<{ frame: number; color?: string; size?: number }> = ({ frame, color = C.sky, size = 16 }) => (
  <div
    style={{
      width: size,
      height: size,
      borderRadius: size,
      border: `2px solid ${color}33`,
      borderTopColor: color,
      transform: `rotate(${frame * 12}deg)`,
    }}
  />
)

/** The violet "Agent · kiro" badge from the review screen. */
export const AgentBadge: React.FC<{ scale?: number }> = ({ scale = 1 }) => (
  <span
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      padding: '2px 8px',
      borderRadius: 6,
      border: '1px solid rgba(124,58,237,0.4)',
      background: 'rgba(124,58,237,0.08)',
      color: '#6D28D9',
      fontSize: 14,
      fontWeight: 500,
      transform: `scale(${scale})`,
      fontFamily: SANS,
    }}
  >
    Agent · kiro
  </span>
)

/* --------------------------------------------------------- agent panel */

export type ToolCall = {
  /** Frame the call starts (spinner). */
  at: number
  /** Frame the result lands. */
  done: number
  tool: string
  result: string
  state?: 'ok' | 'awaiting' | 'deployed'
}

export const AgentPanel: React.FC<{
  frame: number
  prompt: string
  typeStart: number
  sendAt: number
  calls: ToolCall[]
  scroll?: number
  focus?: number
  /** A collapsed summary of an earlier run, shown above the prompt. */
  history?: string
  /** Position and title; defaults are the v1 layout. */
  rect?: { x: number; y: number; w: number; h: number }
  title?: string
}> = ({ frame, prompt, typeStart, sendAt, calls, scroll = 0, focus = 0, history, rect = AGENT, title = 'Kiro · MCP' }) => {
  const typed = frame < sendAt ? prompt.slice(0, Math.max(0, Math.floor((frame - typeStart) / 1.1))) : ''
  const sent = pop(frame, sendAt, 24)
  return (
    <div
      style={{
        position: 'absolute',
        left: rect.x,
        top: rect.y,
        width: rect.w,
        height: rect.h,
        borderRadius: 18,
        overflow: 'hidden',
        background: '#0D1422',
        boxShadow: `0 40px 120px rgba(0,0,0,0.55), 0 0 0 1px rgba(255,255,255,0.08), 0 0 0 ${focus * 3}px rgba(124,58,237,${focus * 0.6})`,
        fontFamily: SANS,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <TitleBar
        dark
        title={title}
        right={
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 14, color: '#7BE0AE' }}>
            <span style={{ width: 8, height: 8, borderRadius: 4, background: '#28C840', boxShadow: '0 0 8px #28C840' }} />
            opendeploy connected
          </span>
        }
      />
      <div style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>
        <div style={{ position: 'absolute', left: 0, right: 0, top: 0, padding: 18, transform: `translateY(${-scroll}px)`, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {history ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderRadius: 12, background: 'rgba(123,224,174,0.08)', border: '1px solid rgba(123,224,174,0.25)', color: '#AEE9C9', fontSize: 15 }}>
              <Check size={18} />
              {history}
            </div>
          ) : null}
          {/* User message */}
          <div
            style={{
              alignSelf: 'flex-end',
              maxWidth: 400,
              padding: '12px 16px',
              borderRadius: '16px 16px 4px 16px',
              background: C.primaryBright,
              color: '#fff',
              fontSize: 17,
              lineHeight: 1.4,
              opacity: Math.min(1, sent * 1.5),
              transform: `translateY(${(1 - sent) * 20}px)`,
            }}
          >
            {prompt}
          </div>
          {calls.map((c) => {
            if (frame < c.at) return null
            const p = pop(frame, c.at, 24)
            const done = frame >= c.done
            const dp = pop(frame, c.done, 20)
            const awaiting = c.state === 'awaiting'
            const accent = awaiting ? '#F5A524' : '#7BE0AE'
            return (
              <div
                key={c.tool + c.at}
                style={{
                  borderRadius: 12,
                  background: '#141D2E',
                  border: `1px solid ${done && awaiting ? 'rgba(245,165,36,0.6)' : 'rgba(255,255,255,0.07)'}`,
                  padding: '10px 14px',
                  opacity: Math.min(1, p * 1.4),
                  transform: `translateY(${(1 - p) * 14}px) scale(${done ? 1 + 0.03 * Math.sin(Math.min(1, dp) * Math.PI) : 1})`,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#8A97AD" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z" />
                  </svg>
                  <span style={{ fontSize: 13, color: '#8A97AD' }}>opendeploy</span>
                  <span style={{ fontFamily: MONO, fontSize: 16, color: '#E6EEFB', fontWeight: 500, flex: 1 }}>{c.tool}</span>
                  {done ? (
                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        padding: '2px 8px',
                        borderRadius: 6,
                        color: accent,
                        background: `${accent}1F`,
                        transform: `scale(${0.8 + 0.2 * dp})`,
                      }}
                    >
                      {awaiting ? 'awaiting approval' : 'OK'}
                    </span>
                  ) : (
                    <Spinner frame={frame} />
                  )}
                </div>
                <div
                  style={{
                    marginTop: 6,
                    fontSize: 14.5,
                    lineHeight: 1.35,
                    color: done ? (awaiting ? '#F8C977' : '#AEBBD0') : '#5D6B82',
                    opacity: done ? Math.min(1, dp * 1.3) : 0.8,
                  }}
                >
                  {done ? c.result : 'Running…'}
                </div>
              </div>
            )
          })}
        </div>
      </div>
      {/* Composer */}
      <div style={{ height: 72, padding: '12px 14px', borderTop: '1px solid rgba(255,255,255,0.06)', flexShrink: 0 }}>
        <div style={{ height: 46, borderRadius: 12, background: '#141D2E', border: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', padding: '0 14px', fontSize: 16, color: typed ? '#E6EEFB' : '#5D6B82', overflow: 'hidden', whiteSpace: 'nowrap' }}>
          <span style={{ overflow: 'hidden', textOverflow: 'clip', direction: 'rtl', textAlign: 'left', flex: 1 }}>
            <bdi>
              {typed || 'Ask your agent…'}
              {frame >= typeStart && frame < sendAt && Math.floor(frame / 15) % 2 === 0 ? '▌' : ''}
            </bdi>
          </span>
        </div>
      </div>
    </div>
  )
}

/* --------------------------------------------------- deployment screen */

export type DeploymentState = {
  pageP: number
  changesP: number[]
  status: 'draft' | 'validating' | 'validated' | 'deploying' | 'succeeded'
  statusP: number
  tests: number
  validationP: number
  progress: number
}

const STATUS_VIEW: Record<DeploymentState['status'], { label: string; color: string; ring: string }> = {
  draft: { label: 'Draft', color: C.muted, ring: '#B8C2D1' },
  validating: { label: 'Validating', color: C.primary, ring: C.primaryBright },
  validated: { label: 'Validated', color: C.success, ring: C.success },
  deploying: { label: 'Running', color: C.primary, ring: C.primaryBright },
  succeeded: { label: 'Succeeded', color: C.success, ring: C.success },
}

const CHANGES = [
  { name: 'OD_DiscountService', type: 'ApexClass' },
  { name: 'OD_DiscountServiceTest', type: 'ApexClass' },
  { name: 'Opportunity.OD_Discount_Percent__c', type: 'CustomField' },
]

const Section: React.FC<{ title: string; children: React.ReactNode; style?: React.CSSProperties }> = ({ title, children, style }) => (
  <div style={style}>
    <div style={{ fontSize: 15, fontWeight: 600, color: C.fg, marginBottom: 8 }}>{title}</div>
    {children}
  </div>
)

const Card: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => (
  <div style={{ borderRadius: 10, border: `1px solid ${C.border}`, background: '#fff', ...style }}>{children}</div>
)

export const DeploymentScreen: React.FC<{ frame: number; s: DeploymentState; target?: string }> = ({ frame, s, target = 'iceecoresand' }) => {
  const st = STATUS_VIEW[s.status]
  const running = s.status === 'validating' || s.status === 'deploying'
  return (
    <div style={{ position: 'absolute', inset: 0, background: C.bg, fontFamily: SANS, color: C.fg, opacity: s.pageP }}>
      {/* Header (as on /deployments/[id]/review) */}
      <div style={{ padding: '14px 28px 16px', borderBottom: `1px solid ${C.border}`, position: 'relative' }}>
        <div style={{ fontSize: 14, color: C.muted }}>← All deployments</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
          <div style={{ fontSize: 22, fontWeight: 600, letterSpacing: -0.4 }}>Discount guardrail release</div>
          <AgentBadge scale={0.9 + 0.1 * pop(frame, 0, 30)} />
          <div style={{ flex: 1 }} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 15, color: st.color, transform: `scale(${0.9 + 0.1 * s.statusP})` }}>
            {s.status === 'succeeded' || s.status === 'validated' ? (
              <Check size={16} />
            ) : running ? (
              <Spinner frame={frame} color={C.primaryBright} size={13} />
            ) : (
              <span style={{ width: 10, height: 10, borderRadius: 5, border: `1.5px solid ${st.ring}` }} />
            )}
            {st.label}
          </div>
        </div>
        <Mono style={{ fontSize: 14, color: C.muted }}>scratch-dev → {target}</Mono>
        <div style={{ position: 'absolute', left: 0, bottom: -1, height: 3, width: `${s.progress * 100}%`, background: s.progress >= 1 ? C.success : C.primaryBright }} />
      </div>

      <div style={{ padding: '16px 28px', display: 'flex', flexDirection: 'column', gap: 16 }}>
        <Section title="Metadata">
          <Card style={{ padding: '12px 16px', display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', rowGap: 4 }}>
            {[
              ['Source', 'scratch-dev'],
              ['Target', target],
              ['Status', st.label],
            ].map(([k, v]) => (
              <div key={k}>
                <div style={{ fontSize: 13, color: C.muted }}>{k}</div>
                <div style={{ fontSize: 16 }}>{v}</div>
              </div>
            ))}
          </Card>
        </Section>

        <Section title={`${Math.round(s.changesP.filter((p) => p > 0.5).length)} changes selected`}>
          <Card>
            {CHANGES.map((c, i) => {
              const p = s.changesP[i]
              return (
                <div
                  key={c.name}
                  style={{
                    height: 52,
                    display: 'flex',
                    alignItems: 'center',
                    padding: '0 16px',
                    borderBottom: i < 2 ? `1px solid ${C.border}` : undefined,
                    opacity: 0.15 + 0.85 * Math.min(1, p),
                    transform: `translateX(${(1 - Math.min(1, p)) * 24}px)`,
                  }}
                >
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 15.5, fontWeight: 500 }}>{c.name}</div>
                    <div style={{ fontSize: 13, color: C.muted }}>{c.type} · Modified 12:41 PM</div>
                  </div>
                  <span style={{ fontSize: 13.5 }}>New in {target}</span>
                </div>
              )
            })}
          </Card>
        </Section>

        <Section title="Validation" style={{ opacity: 0.25 + 0.75 * s.validationP }}>
          <Card style={{ padding: '12px 16px', display: 'grid', gridTemplateColumns: '1.3fr 1fr 1fr' }}>
            <div>
              <div style={{ fontSize: 13, color: C.muted }}>Result</div>
              <div style={{ fontSize: 16, color: s.validationP >= 1 ? C.success : C.fg }}>{s.validationP >= 1 ? 'Validation succeeded' : s.status === 'validating' ? 'Running tests…' : '—'}</div>
            </div>
            <div>
              <div style={{ fontSize: 13, color: C.muted }}>Test level</div>
              <div style={{ fontSize: 16 }}>Run local tests</div>
            </div>
            <div>
              <div style={{ fontSize: 13, color: C.muted }}>Tests</div>
              <div style={{ fontSize: 16, fontVariantNumeric: 'tabular-nums' }}>{s.tests}/85 passed</div>
            </div>
          </Card>
        </Section>
      </div>
    </div>
  )
}

/* ----------------------------------------------------- approval screen */

/** Stage-pixel positions inside the approval screen, for cursor and camera. */
export const APPROVAL_UI = {
  input: { x: 1058, y: 761 },
  approve: { x: 924, y: 812 },
  decision: { x: 1040, y: 770 },
}

export type ApprovalState = {
  pageP: number
  typed: string
  approvedP: number
  pressApprove: number
}

export const ApprovalScreen: React.FC<{ frame: number; s: ApprovalState }> = ({ frame, s }) => {
  const label = 'iceecoreeprod'
  const matches = s.typed === label
  const approved = s.approvedP > 0
  return (
    <div style={{ position: 'absolute', inset: 0, background: C.bg, fontFamily: SANS, color: C.fg, opacity: s.pageP }}>
      {/* Header (as on /approvals/[id]) */}
      <div style={{ padding: '14px 28px 16px', borderBottom: `1px solid ${C.border}` }}>
        <div style={{ fontSize: 14, color: C.muted }}>← All approvals</div>
        <div style={{ fontSize: 22, fontWeight: 600, letterSpacing: -0.4, marginTop: 8 }}>Deployment to {label}</div>
        <div style={{ fontSize: 14, color: C.muted, marginTop: 2 }}>
          {approved ? 'Approved' : 'Pending'} · Requested by kiro 0.66.172 at 1:43 PM{approved ? '' : ' · Expires in 23 hours'}
        </div>
      </div>

      <div style={{ padding: '16px 28px', display: 'flex', flexDirection: 'column', gap: 16, position: 'relative' }}>
        {approved ? (
          <div
            style={{
              position: 'absolute',
              left: 28,
              right: 28,
              top: 456,
              borderRadius: 10,
              border: '1px solid rgba(16,185,129,0.4)',
              background: 'rgba(16,185,129,0.1)',
              padding: '14px 16px',
              fontSize: 16,
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              opacity: Math.min(1, s.approvedP * 1.4),
              transform: `scale(${0.96 + 0.04 * s.approvedP})`,
            }}
          >
            <Check size={22} p={s.approvedP} />
            Approved. The deployment started.
          </div>
        ) : null}

        <Section title="Deployment">
          <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 24, rowGap: 3, fontSize: 15 }}>
            {[
              ['Name', 'Discount guardrail to production'],
              ['Source', 'scratch-dev'],
              ['Target', label],
              ['Test level', 'Run local tests'],
              ['Quick deploy', 'Applies: the validation can be reused.'],
            ].map(([k, v]) => (
              <React.Fragment key={k}>
                <div style={{ color: C.muted }}>{k}</div>
                <div>{v}</div>
              </React.Fragment>
            ))}
          </div>
          <div style={{ fontSize: 15, textDecoration: 'underline', textUnderlineOffset: 4, marginTop: 8 }}>Compare the changes with {label}</div>
        </Section>

        <Section title="Selected changes (3)">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 15 }}>
            {CHANGES.map((c) => (
              <div key={c.name} style={{ display: 'flex', gap: 8 }}>
                <span style={{ color: C.muted, width: 92 }}>{c.type}</span>
                <Mono style={{ fontSize: 14 }}>{c.name}</Mono>
              </div>
            ))}
          </div>
        </Section>

        <Section title="Validation">
          <div style={{ fontSize: 15 }}>Status: succeeded · Run local tests · 85/85 tests</div>
        </Section>

        <Section title="Decision" style={{ opacity: 1 - s.approvedP }}>
          <div style={{ fontSize: 15 }}>
            Type <b style={{ fontFamily: MONO }}>{label}</b> to approve.
          </div>
          <div
            style={{
              marginTop: 8,
              height: 40,
              width: 380,
              borderRadius: 8,
              border: `1.5px solid ${s.typed ? C.primaryBright : C.border}`,
              background: '#fff',
              display: 'flex',
              alignItems: 'center',
              padding: '0 12px',
              fontFamily: MONO,
              fontSize: 15,
              boxShadow: s.typed ? '0 0 0 3px rgba(59,116,196,0.18)' : 'none',
            }}
          >
            {s.typed}
            {s.typed && !matches && Math.floor(frame / 15) % 2 === 0 ? '▌' : ''}
          </div>
          <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
            <div
              style={{
                width: 112,
                height: 38,
                borderRadius: 8,
                background: C.primary,
                color: '#fff',
                fontSize: 15,
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                opacity: matches ? 1 : 0.45,
                transform: `scale(${s.pressApprove})`,
                boxShadow: matches ? '0 6px 16px rgba(31,78,140,0.35)' : 'none',
              }}
            >
              <Shield size={16} color="#fff" />
              <span style={{ marginLeft: 6 }}>Approve</span>
            </div>
            <div style={{ width: 92, height: 38, borderRadius: 8, border: `1px solid ${C.border}`, background: '#fff', fontSize: 15, fontWeight: 600, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>Reject</div>
          </div>
        </Section>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------ app pane */

export const AppPane: React.FC<{ url: string; children: React.ReactNode; focus?: number; enter?: number }> = ({ url, children, focus = 0, enter = 1 }) => (
  <div
    style={{
      position: 'absolute',
      left: APP.x,
      top: APP.y,
      width: APP.w,
      height: APP.h,
      borderRadius: 18,
      overflow: 'hidden',
      background: C.bg,
      boxShadow: `0 40px 120px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.08), 0 0 0 ${focus * 3}px rgba(59,116,196,${focus * 0.6})`,
      opacity: enter,
      display: 'flex',
      flexDirection: 'column',
      fontFamily: SANS,
    }}
  >
    <TitleBar title={url} />
    <div style={{ position: 'relative', flex: 1 }}>{children}</div>
  </div>
)
