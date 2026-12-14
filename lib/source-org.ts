import type { LegacyEnvironmentId, MetadataVersion, SourceChange } from './deployment-types'

/**
 * The sample orgs: the four legacy pipeline Environments plus `hotfix`, the
 * sandbox the sample branching pipeline promotes straight into Production
 * (R15.1).
 */
export type SampleOrgKey = LegacyEnvironmentId | 'hotfix'

// Stand-in for each environment's Salesforce org metadata. Replace these lookups
// with real org queries once an org connection exists.
const SAMPLE_SOURCE_CHANGES: Record<SampleOrgKey, SourceChange[]> = {
  dev: [
    {
      id: 'dev-opp-stage-flow',
      type: 'Flow',
      name: 'Opportunity_Stage_Update',
      modifiedBy: 'Priya S.',
      lastModified: '2026-12-05T16:40:00.000Z',
      kind: 'changed',
    },
    {
      id: 'dev-opp-stage-handler',
      type: 'ApexClass',
      name: 'OpportunityStageHandler',
      modifiedBy: 'Priya S.',
      lastModified: '2026-12-06T09:15:00.000Z',
      kind: 'changed',
    },
    {
      id: 'dev-stage-tracker',
      type: 'LWC',
      name: 'stageTracker',
      modifiedBy: 'Marcus L.',
      lastModified: '2026-12-06T10:02:00.000Z',
      kind: 'changed',
    },
    {
      id: 'dev-stage-reason-field',
      type: 'CustomField',
      name: 'Opportunity.Stage_Reason__c',
      modifiedBy: 'Marcus L.',
      lastModified: '2026-12-03T14:30:00.000Z',
      kind: 'changed',
    },
  ],
  qa: [
    {
      id: 'qa-account-industry-rule',
      type: 'ValidationRule',
      name: 'Account.Industry_Required',
      modifiedBy: 'Dana K.',
      lastModified: '2026-12-04T11:20:00.000Z',
      kind: 'changed',
    },
    {
      id: 'qa-account-validator',
      type: 'ApexClass',
      name: 'AccountValidator',
      modifiedBy: 'Dana K.',
      lastModified: '2026-12-05T08:45:00.000Z',
      kind: 'changed',
    },
    {
      id: 'qa-lead-assignment-flow',
      type: 'Flow',
      name: 'Lead_Assignment',
      modifiedBy: 'Sam R.',
      lastModified: '2026-12-02T17:05:00.000Z',
      kind: 'changed',
    },
  ],
  uat: [
    {
      id: 'uat-quote-template',
      type: 'VisualforcePage',
      name: 'QuotePDFTemplate',
      modifiedBy: 'Lee T.',
      lastModified: '2026-11-28T12:00:00.000Z',
      kind: 'changed',
    },
    {
      id: 'uat-quote-controller',
      type: 'ApexClass',
      name: 'QuotePDFController',
      modifiedBy: 'Lee T.',
      lastModified: '2026-11-29T15:30:00.000Z',
      kind: 'changed',
    },
    {
      id: 'uat-quote-permission-set',
      type: 'PermissionSet',
      name: 'Quote_Viewer',
      modifiedBy: 'Ava M.',
      lastModified: '2026-12-01T10:10:00.000Z',
      kind: 'changed',
    },
  ],
  prod: [],
  // Namespaced sample changes (R15.2): `CHANNEL_ORDERS__` components come from an
  // installed managed package, `myns__` ones are the org's own namespace.
  hotfix: [
    {
      id: 'hotfix-invoice-service',
      type: 'ApexClass',
      name: 'myns__InvoiceService',
      modifiedBy: 'Nora P.',
      lastModified: '2026-12-06T13:10:00.000Z',
      kind: 'changed',
    },
    {
      id: 'hotfix-account-tier-field',
      type: 'CustomField',
      name: 'Account.myns__Tier__c',
      modifiedBy: 'Nora P.',
      lastModified: '2026-12-06T12:40:00.000Z',
      kind: 'changed',
    },
    {
      id: 'hotfix-order-service',
      type: 'ApexClass',
      name: 'CHANNEL_ORDERS__OrderService',
      modifiedBy: 'Package upgrade',
      lastModified: '2026-12-05T22:00:00.000Z',
      kind: 'changed',
    },
    {
      id: 'hotfix-order-count-field',
      type: 'CustomField',
      name: 'Account.CHANNEL_ORDERS__Order_Count__c',
      modifiedBy: 'Package upgrade',
      lastModified: '2026-12-05T22:00:00.000Z',
      kind: 'changed',
    },
  ],
}

const OPPORTUNITY_HANDLER_DEV = `public with sharing class OpportunityStageHandler {
  public static void onStageChange(List<Opportunity> opps, Map<Id, Opportunity> oldMap) {
    for (Opportunity opp : opps) {
      if (opp.StageName != oldMap.get(opp.Id).StageName) {
        opp.Stage_Reason__c = 'Updated from ' + oldMap.get(opp.Id).StageName;
      }
    }
  }
}`

const OPPORTUNITY_HANDLER_QA = `public with sharing class OpportunityStageHandler {
  public static void onStageChange(List<Opportunity> opps, Map<Id, Opportunity> oldMap) {
    for (Opportunity opp : opps) {
      if (opp.StageName != oldMap.get(opp.Id).StageName) {
        opp.Last_Stage_Change__c = System.now();
      }
    }
  }
}`

const STAGE_TRACKER_DEV = `import { LightningElement, api } from 'lwc';

export default class StageTracker extends LightningElement {
  @api recordId;
  stages = ['Prospecting', 'Qualification', 'Closed Won'];
}`

const ACCOUNT_VALIDATOR = `public with sharing class AccountValidator {
  public static Boolean isValid(Account acc) {
    return acc != null && String.isNotBlank(acc.Industry);
  }
}`

const QUOTE_CONTROLLER_UAT = `public with sharing class QuotePDFController {
  public Quote quote { get; set; }

  public QuotePDFController() {
    quote = [SELECT Id, Name, TotalPrice FROM Quote LIMIT 1];
  }
}`

const INVOICE_SERVICE_HOTFIX = `public with sharing class myns__InvoiceService {
  public static Decimal totalFor(Account acc) {
    return acc.myns__Tier__c == 'Gold' ? 0.9 : 1.0;
  }
}`

const ORDER_SERVICE_HOTFIX = `global with sharing class CHANNEL_ORDERS__OrderService {
  global static Integer countOrders(Id accountId) {
    return [SELECT COUNT() FROM Order WHERE AccountId = :accountId];
  }
}`

// Metadata bodies per change id and environment. An environment without an entry
// means the component does not exist there yet.
const SAMPLE_BODIES: Record<string, Partial<Record<SampleOrgKey, string>>> = {
  'dev-opp-stage-handler': { dev: OPPORTUNITY_HANDLER_DEV, qa: OPPORTUNITY_HANDLER_QA },
  'dev-stage-tracker': { dev: STAGE_TRACKER_DEV },
  'qa-account-validator': { qa: ACCOUNT_VALIDATOR, uat: ACCOUNT_VALIDATOR },
  'uat-quote-controller': { uat: QUOTE_CONTROLLER_UAT },
  'hotfix-invoice-service': { hotfix: INVOICE_SERVICE_HOTFIX },
  'hotfix-order-service': { hotfix: ORDER_SERVICE_HOTFIX },
}

const OPPORTUNITY_HANDLER_DEV_V1 = `public with sharing class OpportunityStageHandler {
  public static void onStageChange(List<Opportunity> opps) {
    for (Opportunity opp : opps) {
      opp.Stage_Reason__c = 'Stage changed';
    }
  }
}`

const STAGE_TRACKER_DEV_V1 = `import { LightningElement } from 'lwc';

export default class StageTracker extends LightningElement {
  stages = ['Prospecting', 'Closed Won'];
}`

const ACCOUNT_VALIDATOR_QA_V1 = `public with sharing class AccountValidator {
  public static Boolean isValid(Account acc) {
    return acc != null;
  }
}`

const QUOTE_CONTROLLER_UAT_V1 = `public with sharing class QuotePDFController {
  public Quote quote { get; set; }
}`

// Versions before the current body, newest first. The current body from
// SAMPLE_BODIES is always the latest version.
type PreviousVersion = Omit<MetadataVersion, 'id' | 'number'>

const SAMPLE_PREVIOUS_VERSIONS: Record<string, Partial<Record<SampleOrgKey, PreviousVersion[]>>> = {
  'dev-opp-stage-handler': {
    dev: [
      {
        author: 'Priya S.',
        committedAt: '2026-12-04T13:20:00.000Z',
        message: 'Initial stage handler',
        body: OPPORTUNITY_HANDLER_DEV_V1,
      },
    ],
  },
  'dev-stage-tracker': {
    dev: [
      {
        author: 'Marcus L.',
        committedAt: '2026-12-05T09:00:00.000Z',
        message: 'Initial tracker',
        body: STAGE_TRACKER_DEV_V1,
      },
    ],
  },
  'qa-account-validator': {
    qa: [
      {
        author: 'Dana K.',
        committedAt: '2026-12-03T10:00:00.000Z',
        message: 'Require industry',
        body: ACCOUNT_VALIDATOR_QA_V1,
      },
    ],
  },
  'uat-quote-controller': {
    uat: [
      {
        author: 'Lee T.',
        committedAt: '2026-11-27T09:45:00.000Z',
        message: 'Quote controller draft',
        body: QUOTE_CONTROLLER_UAT_V1,
      },
    ],
  },
}

const COMPARABLE_TYPES: ReadonlySet<string> = new Set(['ApexClass', 'LWC'])

export function getSourceChanges(source: SampleOrgKey): SourceChange[] {
  return [...SAMPLE_SOURCE_CHANGES[source]]
}

export function resolveSourceChanges(
  source: SampleOrgKey,
  changeIds: string[],
): SourceChange[] | null {
  const available = new Map(getSourceChanges(source).map((change) => [change.id, change]))
  const resolved: SourceChange[] = []

  for (const id of changeIds) {
    const change = available.get(id)
    if (!change) return null
    resolved.push(change)
  }

  return resolved
}

export function getOrgBody(changeId: string, environment: SampleOrgKey): string | null {
  return SAMPLE_BODIES[changeId]?.[environment] ?? null
}

export function getOrgVersions(changeId: string, environment: SampleOrgKey): MetadataVersion[] {
  const currentBody = getOrgBody(changeId, environment)
  const currentChange = getSourceChanges(environment).find((change) => change.id === changeId)
  if (currentBody === null || !currentChange) return []

  const previousVersions = SAMPLE_PREVIOUS_VERSIONS[changeId]?.[environment] ?? []
  const latestNumber = previousVersions.length + 1
  const latest: MetadataVersion = {
    id: `${changeId}-${environment}-v${latestNumber}`,
    number: latestNumber,
    author: currentChange.modifiedBy,
    committedAt: currentChange.lastModified,
    message: 'Latest saved version',
    body: currentBody,
  }

  const older = previousVersions.map((version, index): MetadataVersion => {
    const number = latestNumber - index - 1
    return { id: `${changeId}-${environment}-v${number}`, number, ...version }
  })

  return [latest, ...older]
}

export function isComparableType(type: string): boolean {
  return COMPARABLE_TYPES.has(type)
}
