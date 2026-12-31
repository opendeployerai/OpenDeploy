// Generates one narration file per scene with the ElevenLabs CLI (uses its stored sign-in).
// Usage: node scripts/narration.mjs [voiceId] [only-scene-id]
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'

export const VOICE = process.argv[2] ?? 'cjVigY5qzO86Huf0OWal' // Eric: smooth, trustworthy
const only = process.argv[3]

// Each line adds to the on-screen headline instead of repeating it.
export const LINES = [
  { id: 's1', text: 'Every Salesforce release starts with a pile of changes.' },
  { id: 's2', text: "Today, you copy them into a change set, deploy, and hope nothing's missing." },
  { id: 's3', text: 'With OpenDeployer, your AI agent ships it through MCP. It finds the changes, runs the tests, and deploys.' },
  { id: 's4', text: "Production waits for you. The agent can't approve. You can." },
  { id: 's5', text: 'OpenDeployer. Rapid Salesforce delivery, automated through MCP.' },
]

mkdirSync('public/audio', { recursive: true })
// Run the CLI's entry point with Node directly (no shell), so apostrophes in the text stay intact.
const npmRoot = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], { shell: process.platform === 'win32' }).toString().trim()
const CLI_JS = `${npmRoot}/@elevenlabs/cli/bin/cli.js`
LINES.forEach((line, i) => {
  if (only && line.id !== only) return
  const args = [
    'text-to-speech', 'convert',
    '--voice-id', VOICE,
    '--model-id', 'eleven_v4',
    '--text', line.text,
    '--voice-settings.stability', '0.5',
    '--voice-settings.similarity-boost', '0.75',
    '--output-format', 'mp3_44100_128',
    '-o', `public/audio/vo-${line.id}.mp3`,
    '--quiet',
  ]
  // Request stitching keeps tone consistent across the separate files.
  if (i > 0) args.push('--previous-text', LINES[i - 1].text)
  if (i < LINES.length - 1) args.push('--next-text', LINES[i + 1].text)
  execFileSync(process.execPath, [CLI_JS, ...args], { stdio: ['ignore', 'inherit', 'inherit'] })
  console.log(`vo-${line.id}.mp3`)
})
writeFileSync('public/audio/narration.json', JSON.stringify({ voice: VOICE, model: 'eleven_v4', lines: LINES }, null, 2))
