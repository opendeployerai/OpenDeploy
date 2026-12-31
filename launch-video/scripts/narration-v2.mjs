// v2 narration (multi-agent release story). Scenes 1-2 reuse vo-s1/vo-s2 from v1.
// Usage: node scripts/narration-v2.mjs [voiceId] [only-id]
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const VOICE = process.argv[2] ?? 'cjVigY5qzO86Huf0OWal' // Eric, same voice as v1
const only = process.argv[3]

export const LINES = [
  { id: 'team', text: 'Meet your new release team: two AI agents, five orgs, and one pipeline, all through MCP.' },
  { id: 'rules', text: 'You set the rules once. Agents can deploy anywhere, except production. Production always waits for you.' },
  { id: 'agents', text: 'One agent drives the release train. Another fixes an urgent bug in the hotfix org, at the same time.' },
  { id: 'pipeline', text: 'Every promotion merges the stories, validates, and deploys, one stage at a time.' },
  { id: 'approve', text: "The hotfix reaches production, and stops. You check the changes and the tests, type the org name, and approve. The agent can't." },
  { id: 'back', text: 'Then the fix is back-promoted, so UAT never loses it.' },
  { id: 'audit', text: 'And every tool call is on the record.' },
  { id: 'end', text: 'OpenDeployer. Rapid Salesforce delivery, automated through MCP. On npm, or as a desktop app.' },
]

const npmRoot = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], { shell: process.platform === 'win32' }).toString().trim()
const CLI_JS = `${npmRoot}/@elevenlabs/cli/bin/cli.js`

LINES.forEach((line, i) => {
  if (only && line.id !== only) return
  const args = [
    'text-to-speech', 'convert',
    '--voice-id', VOICE, '--model-id', 'eleven_v4', '--text', line.text,
    '--voice-settings.stability', '0.5', '--voice-settings.similarity-boost', '0.75',
    '--output-format', 'mp3_44100_128', '-o', `public/audio/vo-v2-${line.id}.mp3`, '--quiet',
  ]
  if (i > 0) args.push('--previous-text', LINES[i - 1].text)
  if (i < LINES.length - 1) args.push('--next-text', LINES[i + 1].text)
  execFileSync(process.execPath, [CLI_JS, ...args], { stdio: ['ignore', 'inherit', 'inherit'] })
  console.log(`vo-v2-${line.id}.mp3`)
})
writeFileSync('public/audio/narration-v2.json', JSON.stringify({ voice: VOICE, model: 'eleven_v4', lines: LINES }, null, 2))
