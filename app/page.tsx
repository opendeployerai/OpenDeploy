import Link from 'next/link'

const STEPS = [
  {
    title: 'Pick the environments',
    description: 'Choose the source org and the environment the release is headed to.',
  },
  {
    title: 'Select the changes',
    description:
      'Filter Apex, LWC, flows, and fields. Diffs show what already differs in the target.',
  },
  {
    title: 'Validate and deploy',
    description: 'Check metadata and the pipeline, then run the deployment step by step.',
  },
] as const

const PRIMARY_LINK_CLASS =
  'inline-flex h-10 items-center justify-center rounded-md bg-primary px-5 text-sm font-medium text-primary-foreground hover:opacity-90'
const SECONDARY_LINK_CLASS =
  'inline-flex h-10 items-center justify-center rounded-md border px-5 text-sm font-medium hover:bg-muted'

export default function LandingPage() {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="mx-auto flex w-full max-w-5xl items-center justify-between px-6 py-6 md:px-10">
        <span className="text-sm font-semibold tracking-tight">OpenDeploy</span>
        <nav aria-label="Account" className="flex items-center gap-2">
          <Link
            href="/login"
            className="rounded-md px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
          >
            Sign in
          </Link>
          <Link href="/signup" className={PRIMARY_LINK_CLASS}>
            Create account
          </Link>
        </nav>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-20 px-6 pb-16 pt-12 md:px-10 md:pt-24">
        <section className="flex max-w-2xl flex-col gap-6">
          <h1 className="text-4xl font-semibold tracking-tight text-balance md:text-5xl">
            Promote Salesforce changes one environment at a time.
          </h1>
          <p className="text-base leading-relaxed text-pretty text-muted-foreground">
            OpenDeploy is an open-source deployment console. Move metadata from Dev to QA,
            UAT, and Production, review what differs, then deploy with a clear record of
            every run.
          </p>
          <div className="flex flex-wrap gap-3">
            <Link href="/signup" className={PRIMARY_LINK_CLASS}>
              Create account
            </Link>
            <Link href="/login" className={SECONDARY_LINK_CLASS}>
              Sign in
            </Link>
          </div>
        </section>

        <section aria-labelledby="how-it-works" className="flex flex-col gap-6">
          <h2 id="how-it-works" className="text-sm font-medium text-muted-foreground">
            How it works
          </h2>
          <ol className="grid gap-8 md:grid-cols-3">
            {STEPS.map((step, index) => (
              <li key={step.title} className="flex flex-col gap-2 border-t pt-4">
                <span className="font-mono text-xs text-muted-foreground">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <h3 className="text-base font-medium">{step.title}</h3>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {step.description}
                </p>
              </li>
            ))}
          </ol>
        </section>
      </main>

      <footer className="mx-auto w-full max-w-5xl border-t px-6 py-6 text-xs text-muted-foreground md:px-10">
        OpenDeploy is open source.
      </footer>
    </div>
  )
}
