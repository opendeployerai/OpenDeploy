/**
 * The process-wide Org_Tracker (design "Org_Tracker").
 *
 * `getOrgTracker()` builds one tracker per process, wired to the shared
 * storage, the active Org_Gateway, the History_Repository under the
 * Data_Directory, and the gateway's staging root. Syncs it starts record
 * `processSyncOwnerId()`, which the TrackerScheduler's startup sweep uses to
 * tell a live owner from a dead one.
 *
 * Sample mode uses the SampleOrgTracker (`./sample-tracker`): simulated
 * Audit_Entries and content edits in `org-history-sample`, without `sf`.
 */

import { getConfig } from '../config'
import { getOrgGateway } from '../salesforce'
import { stagingRoot } from '../salesforce/staging'
import { getStorage } from '../storage'
import { createHistoryRepository, orgHistoryBaseDir } from './repo'
import { createSampleOrgTracker } from './sample-tracker'
import { processSyncOwnerId } from './scheduler'
import { createOrgTracker, type OrgTracker } from './tracker'

const TRACKER_KEY = Symbol.for('opendeploy.orgTracker')
type TrackerHolder = { [TRACKER_KEY]?: OrgTracker }
const holder = globalThis as TrackerHolder

/** The CLI-mode tracker: `<dataDir>/org-history`, `<dataDir>/staging`. */
function createCliTracker(dataDir: string): OrgTracker {
  return createOrgTracker({
    storage: getStorage(),
    gateway: getOrgGateway,
    repo: createHistoryRepository({ baseDir: orgHistoryBaseDir(dataDir, 'cli') }),
    stagingRoot: stagingRoot(dataDir),
    ownerId: processSyncOwnerId(),
  })
}

/** The sample-mode tracker: simulated activity, `<dataDir>/org-history-sample`, no `sf` (R15.3). */
function createSampleTracker(dataDir: string): OrgTracker {
  return createSampleOrgTracker({
    storage: getStorage(),
    gateway: getOrgGateway,
    dataDir,
    stagingRoot: stagingRoot(dataDir),
    ownerId: processSyncOwnerId(),
  })
}

/** The process-wide Org_Tracker for the configured org source. */
export function getOrgTracker(): OrgTracker {
  let tracker = holder[TRACKER_KEY]
  if (!tracker) {
    const config = getConfig()
    tracker = config.orgSource === 'sample' ? createSampleTracker(config.dataDir) : createCliTracker(config.dataDir)
    holder[TRACKER_KEY] = tracker
  }
  return tracker
}

/** Test hook: make `getOrgTracker()` return `tracker`, or pass null to forget the singleton. */
export function setOrgTrackerForTests(tracker: OrgTracker | null): void {
  if (tracker === null) delete holder[TRACKER_KEY]
  else holder[TRACKER_KEY] = tracker
}
