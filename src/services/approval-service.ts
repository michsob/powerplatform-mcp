/**
 * ApprovalService
 *
 * Read-only service for Power Automate approvals, which are stored in Dataverse: one approval row, a request row for
 * each approver, and a response row for each answer.
 */

import { PowerPlatformClient } from '../powerplatform-client.js';
import { chunk, fetchCapped, odataAnyOf, odataDateTime, odataGuid, odataString, pages, positiveCap, type Truncation } from '../odata.js';

type Row = Record<string, unknown>;

export interface ApprovalPerson {
  id: string;
  name: string;
}

export interface ApprovalEntry {
  approvalId: string;
  title: string;
  requestedBy: string | null;
  /** Who has yet to answer the current step. Empty once the approval has finished. */
  waitingOn: ApprovalPerson[];
  type: string | null;
  status: string | null;
  result: string | null;
  createdOn: string;
  daysSinceCreated: number;
}

export interface ApprovalListResult extends Truncation {
  [key: string]: unknown;
  totalCount: number;
  approvals: ApprovalEntry[];
}

export interface ApprovalStepPerson extends ApprovalPerson {
  state: 'waiting' | 'not started' | 'responded' | 'no response';
  response?: string;
  comment?: string;
  respondedOn?: string;
  /** Who had the request before it was reassigned to this person, first to last. */
  reassignedFrom?: string[];
}

export interface ApprovalDetail extends ApprovalEntry {
  [key: string]: unknown;
  currentStep: number | null;
  steps: { step: number; people: ApprovalStepPerson[] }[];
  /** Who can still answer, and with which responses. */
  canAnswer: (ApprovalPerson & { responses: string[] })[];
  /** Answers that no one still on the step gave, e.g. one sent on an approver's behalf. */
  otherResponses?: { step: number; by: string; response: string; comment?: string }[];
  details?: string;
}

export interface GetApprovalsOptions {
  includeFinished?: boolean;
  /** Only approvals waiting on someone whose name contains this. */
  waitingOn?: string;
  titleContains?: string;
  openForDays?: number;
  maxRecords?: number;
}

const APPROVAL = 'msdyn_flow_approval';
const REQUEST = 'msdyn_flow_approvalrequest';
const RESPONSE = 'msdyn_flow_approvalresponse';
const API = 'api/data/v9.2';

const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const WITH_NAMES = { Prefer: 'odata.include-annotations="OData.Community.Display.V1.FormattedValue"' };

const APPROVAL_COLUMNS = `${APPROVAL}id,${APPROVAL}_title,_ownerid_value,${APPROVAL}_modeltype,${APPROVAL}_currentstepnumber,${APPROVAL}_result,statecode,statuscode,createdon`;
const REQUEST_COLUMNS = `${REQUEST}id,_${REQUEST}_approval_value,_ownerid_value,${REQUEST}_stepnumber,statecode`;
const RESPONSE_COLUMNS = `_${RESPONSE}_approval_value,_ownerid_value,${RESPONSE}_stepnumber`;

/** A request replaced by the one made for the new approver. */
const REASSIGNED = 192350000;
/** Approvals per lookup of requests: each adds about 95 characters to the URL. */
const APPROVALS_PER_QUERY = 25;
/** Approvals per page while looking for ones waiting on a person. */
const SEARCH_PAGE = 250;
const DAY = 86_400_000;

/** Microsoft does not document these values; the names are the approval types a flow offers. */
const MODEL_TYPES: Record<string, string> = {
  msdyn_flow_basicapprovalmodel: 'Approve/Reject - First to respond',
  msdyn_flow_awaitallapprovalmodel: 'Approve/Reject - Everyone must approve',
  msdyn_flow_actionapprovalmodel: 'Custom responses - Wait for one response',
  msdyn_flow_awaitallactionapprovalmodel: 'Custom responses - Wait for all responses',
  msdyn_flow_sequentialapprovalmodel: 'Sequential approval',
};
/** These keep a request active after it has been answered, so its response has to be looked up. */
const WAITS_FOR_EVERYONE = new Set(['msdyn_flow_awaitallapprovalmodel', 'msdyn_flow_awaitallactionapprovalmodel']);

const text = (row: Row, column: string) => (row[column] == null ? '' : String(row[column]));
const step = (row: Row, column: string) => Number(row[column] ?? 0);
const owner = (row: Row): ApprovalPerson => ({
  id: text(row, '_ownerid_value'),
  name: text(row, `_ownerid_value${FORMATTED}`) || text(row, '_ownerid_value'),
});
const modelType = (approval: Row) => text(approval, `${APPROVAL}_modeltype`).toLowerCase();
const isOpen = (approval: Row) => approval.statecode === 0;

export class ApprovalService {
  constructor(private client: PowerPlatformClient) {}

  /**
   * List approvals, oldest first, with who each is waiting on.
   */
  async getApprovals(options: GetApprovalsOptions = {}): Promise<ApprovalListResult> {
    const maxRecords = positiveCap(options.maxRecords ?? 25);
    const filters: string[] = [];
    if (!options.includeFinished) filters.push('statecode eq 0');
    if (options.titleContains) filters.push(`contains(${APPROVAL}_title,${odataString(options.titleContains)})`);
    if (options.openForDays !== undefined) {
      if (!(options.openForDays >= 0)) throw new Error('openForDays must be 0 or more');
      filters.push(`createdon le ${odataDateTime(new Date(Date.now() - options.openForDays * DAY).toISOString())}`);
    }
    const endpoint = `${API}/${APPROVAL}s?$select=${APPROVAL_COLUMNS}`
      + `${filters.length > 0 ? `&$filter=${filters.join(' and ')}` : ''}&$orderby=createdon`;

    const person = options.waitingOn?.trim().toLowerCase();
    if (!person) {
      const { rows, ...truncation } = await fetchCapped<Row>(this.client, endpoint, maxRecords, { headers: WITH_NAMES });
      const approvals = await this.toEntries(rows);
      return { totalCount: approvals.length, approvals, ...truncation };
    }

    // Who an approval waits on is not a column, so the approvals are read page by page until enough match.
    const found: ApprovalEntry[] = [];
    for await (const page of pages<Row>(this.client, endpoint, { pageSize: SEARCH_PAGE, headers: WITH_NAMES })) {
      const entries = await this.toEntries(page.rows);
      found.push(...entries.filter((entry) => entry.waitingOn.some(({ name }) => name.toLowerCase().includes(person))));
      if (found.length > maxRecords) break;
    }
    const approvals = found.slice(0, maxRecords);
    return { totalCount: approvals.length, approvals, hasMore: found.length > maxRecords, requestedMax: maxRecords };
  }

  /**
   * Get one approval step by step: who answered what, who had it before, and who can still answer.
   * The details can be long and are written by the flow, so they are only returned when asked for.
   */
  async getApproval(approvalId: string, includeDetails: boolean = false): Promise<ApprovalDetail> {
    const id = odataGuid(approvalId, 'approvalId');
    const [approval, requests, responses] = await Promise.all([
      this.client.get<Row>(
        `${API}/${APPROVAL}s(${id})?$select=${APPROVAL_COLUMNS}${includeDetails ? `,${APPROVAL}_details` : ''}`,
        WITH_NAMES,
      ),
      this.all(`${API}/${REQUEST}s?$select=${REQUEST_COLUMNS},statuscode,${REQUEST}_options,_${REQUEST}_reassignedfrom_value`
        + `&$filter=_${REQUEST}_approval_value eq ${id}&$orderby=createdon`),
      this.all(`${API}/${RESPONSE}s?$select=${RESPONSE_COLUMNS},${RESPONSE}_response,${RESPONSE}_comments,createdon`
        + `&$filter=_${RESPONSE}_approval_value eq ${id}&$orderby=createdon`),
    ]);

    const currentStep = isOpen(approval) ? step(approval, `${APPROVAL}_currentstepnumber`) : null;
    const waiting = waitingRequests(approval, requests, responses);
    const { steps, unmatched } = toSteps(requests, responses, currentStep);
    return {
      ...toEntry(approval, waiting),
      currentStep: currentStep === null ? null : currentStep + 1,
      steps,
      canAnswer: waiting.map((request) => ({ ...owner(request), responses: parseResponses(text(request, `${REQUEST}_options`)) })),
      ...(unmatched.length > 0 ? {
        otherResponses: unmatched.map((answer) => ({
          step: step(answer, `${RESPONSE}_stepnumber`) + 1,
          by: owner(answer).name,
          response: text(answer, `${RESPONSE}_response`),
          ...commentOf(answer),
        })),
      } : {}),
      ...(includeDetails ? { details: text(approval, `${APPROVAL}_details`) } : {}),
    };
  }

  private async toEntries(approvals: Row[]): Promise<ApprovalEntry[]> {
    const open = approvals.filter(isOpen);
    const [requests, responses] = await Promise.all([
      this.forApprovals(REQUEST, REQUEST_COLUMNS, open, ' and statecode eq 0'),
      this.forApprovals(RESPONSE, RESPONSE_COLUMNS, open.filter((approval) => WAITS_FOR_EVERYONE.has(modelType(approval)))),
    ]);
    return approvals.map((approval) => {
      const id = text(approval, `${APPROVAL}id`);
      return toEntry(approval, waitingRequests(approval, requests.get(id) ?? [], responses.get(id) ?? []));
    });
  }

  /** The requests or responses of many approvals, by approval. */
  private async forApprovals(table: string, columns: string, approvals: Row[], filter = ''): Promise<Map<string, Row[]>> {
    const column = `_${table}_approval_value`;
    const byApproval = new Map<string, Row[]>();
    for (const some of chunk(approvals, APPROVALS_PER_QUERY)) {
      const ids = odataAnyOf(column, some.map((approval) => odataGuid(text(approval, `${APPROVAL}id`))));
      for (const row of await this.all(`${API}/${table}s?$select=${columns}&$filter=${ids}${filter}`)) {
        const id = text(row, column);
        byApproval.set(id, [...(byApproval.get(id) ?? []), row]);
      }
    }
    return byApproval;
  }

  private async all(endpoint: string): Promise<Row[]> {
    return (await this.client.getAll<Row>(endpoint, { headers: WITH_NAMES })).value;
  }
}

/**
 * The requests still to be answered. A finished approval keeps unanswered requests active, so only an open one has any.
 * A sequential approval has every step's requests active from the start, so only those of the current step count. And
 * the types that wait for everyone keep answered requests active, so those with a response are left out.
 */
function waitingRequests(approval: Row, requests: Row[], responses: Row[]): Row[] {
  if (!isOpen(approval)) return [];
  const current = step(approval, `${APPROVAL}_currentstepnumber`);
  const answered = new Set(WAITS_FOR_EVERYONE.has(modelType(approval))
    ? responses.filter((row) => step(row, `${RESPONSE}_stepnumber`) === current).map((row) => owner(row).id)
    : []);
  const people = new Set<string>();
  return requests.filter((request) => {
    const { id } = owner(request);
    if (request.statecode !== 0 || step(request, `${REQUEST}_stepnumber`) !== current || answered.has(id) || people.has(id)) return false;
    people.add(id);
    return true;
  });
}

function toEntry(approval: Row, waiting: Row[]): ApprovalEntry {
  const type = modelType(approval);
  const createdOn = text(approval, 'createdon');
  return {
    approvalId: text(approval, `${APPROVAL}id`),
    title: text(approval, `${APPROVAL}_title`),
    requestedBy: owner(approval).name || null,
    waitingOn: waiting.map(owner),
    type: (MODEL_TYPES[type] ?? type) || null,
    status: text(approval, `statuscode${FORMATTED}`) || text(approval, 'statuscode') || null,
    result: text(approval, `${APPROVAL}_result`) || null,
    createdOn,
    daysSinceCreated: Math.floor((Date.now() - Date.parse(createdOn)) / DAY),
  };
}

function toSteps(requests: Row[], responses: Row[], currentStep: number | null) {
  const byId = new Map(requests.map((row) => [text(row, `${REQUEST}id`), row]));
  const previous = (row: Row) => byId.get(text(row, `_${REQUEST}_reassignedfrom_value`));
  const replaced = new Set(requests.map(previous));

  const left = [...responses];
  const steps = new Map<number, ApprovalStepPerson[]>();
  for (const request of requests) {
    if (replaced.has(request) || request.statuscode === REASSIGNED) continue;
    const number = step(request, `${REQUEST}_stepnumber`);
    const people = steps.get(number) ?? [];
    steps.set(number, people);
    const person = owner(request);
    if (people.some(({ id }) => id === person.id)) continue;

    const earlier: Row[] = [];
    for (let row = previous(request); row && !earlier.includes(row); row = previous(row)) earlier.unshift(row);
    const index = left.findIndex((row) => step(row, `${RESPONSE}_stepnumber`) === number && owner(row).id === person.id);
    const answer = index < 0 ? undefined : left.splice(index, 1)[0];
    people.push({
      ...person,
      state: answer ? 'responded'
        : currentStep === null || number < currentStep ? 'no response'
          : number === currentStep ? 'waiting' : 'not started',
      ...(answer ? { response: text(answer, `${RESPONSE}_response`), ...commentOf(answer), respondedOn: text(answer, 'createdon') } : {}),
      ...(earlier.length > 0 ? { reassignedFrom: earlier.map((row) => owner(row).name) } : {}),
    });
  }
  return {
    steps: [...steps].sort(([a], [b]) => a - b).map(([number, people]) => ({ step: number + 1, people })),
    unmatched: left,
  };
}

function commentOf(answer: Row): { comment?: string } {
  const comment = text(answer, `${RESPONSE}_comments`).trim();
  return comment ? { comment } : {};
}

/** The responses an approver can give, stored as a JSON list; Approve and Reject when there is none. */
function parseResponses(options: string): string[] {
  try {
    const parsed: unknown = JSON.parse(options);
    const responses = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : [];
    if (responses.length > 0) return responses;
  } catch {
    // Missing or not a list: a basic approval.
  }
  return ['Approve', 'Reject'];
}
