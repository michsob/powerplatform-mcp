import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import type { EnvironmentRegistry } from '../environment-config.js';
import { ApprovalService } from '../services/approval-service.js';
import { registerApprovalTools } from '../tools/approval-tools.js';
import { fakeClient, type RecordedCall } from './fake-client.js';

type Row = Record<string, unknown>;
const NAME = '@OData.Community.Display.V1.FormattedValue';
const guid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const ownedBy = (name: string): Row => ({ _ownerid_value: `id-${name}`, [`_ownerid_value${NAME}`]: name });
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000 - 60_000).toISOString();

const approval = (n: number, title: string, model: string, more: Row = {}): Row => ({
  msdyn_flow_approvalid: guid(n),
  msdyn_flow_approval_title: title,
  msdyn_flow_approval_modeltype: `msdyn_flow_${model}approvalmodel`,
  msdyn_flow_approval_currentstepnumber: 0,
  msdyn_flow_approval_details: `Details of ${title}`,
  statecode: 0,
  statuscode: 192350001,
  [`statuscode${NAME}`]: 'Pending',
  createdon: daysAgo(3),
  ...ownedBy('Rita'),
  ...more,
});
const request = (n: number, id: string, person: string, step = 0, more: Row = {}): Row => ({
  msdyn_flow_approvalrequestid: id,
  _msdyn_flow_approvalrequest_approval_value: guid(n),
  msdyn_flow_approvalrequest_stepnumber: step,
  msdyn_flow_approvalrequest_options: '["Approve","Reject"]',
  statecode: 0,
  statuscode: 1,
  ...ownedBy(person),
  ...more,
});
const response = (n: number, person: string, answer: string, step = 0, comment = ''): Row => ({
  _msdyn_flow_approvalresponse_approval_value: guid(n),
  msdyn_flow_approvalresponse_stepnumber: step,
  msdyn_flow_approvalresponse_response: answer,
  msdyn_flow_approvalresponse_comments: comment,
  createdon: '2026-12-01T00:00:00Z',
  ...ownedBy(person),
});

const APPROVALS = [
  approval(1, 'Budget', 'sequential', { msdyn_flow_approval_currentstepnumber: 1 }),
  approval(2, 'Laptop', 'basic'),
  approval(3, 'Press release', 'awaitall'),
  approval(4, 'Old contract', 'basic', { statecode: 1, statuscode: 192350004, [`statuscode${NAME}`]: 'Completed', msdyn_flow_approval_result: 'Approve' }),
];
const REQUESTS = [
  request(1, 'r1', 'Sam', 0),
  request(1, 'r2', 'Cleo', 1, { statecode: 1, statuscode: 192350000 }),
  request(1, 'r3', 'Ana', 1, { _msdyn_flow_approvalrequest_reassignedfrom_value: 'r2' }),
  request(1, 'r4', 'Ben', 2),
  request(2, 'r5', 'Sam', 0, { msdyn_flow_approvalrequest_options: '["Mac","PC"]' }),
  request(2, 'r6', 'Cleo'),
  request(3, 'r7', 'Ana'),
  request(3, 'r8', 'Cleo'),
  request(4, 'r9', 'Ben'),
];
const RESPONSES = [
  response(1, 'Sam', 'Approve', 0, ' Fine by me \n'),
  response(3, 'Ana', 'Approve'),
  response(4, 'Admin', 'Approve'),
];

/** Answers like Dataverse: the rows of the approvals the filter names, and `statecode eq 0` where it is asked for. */
function setup(approvals = APPROVALS) {
  const calls: RecordedCall[] = [];
  const related = (rows: Row[], column: string) => (endpoint: string) => ({
    value: rows.filter((row) => endpoint.includes(String(row[column])) && (!endpoint.includes('statecode eq 0') || row.statecode === 0)),
  });
  const client = fakeClient([
    ['msdyn_flow_approvalrequests?', related(REQUESTS, '_msdyn_flow_approvalrequest_approval_value')],
    ['msdyn_flow_approvalresponses?', related(RESPONSES, '_msdyn_flow_approvalresponse_approval_value')],
    ['msdyn_flow_approvals(', (endpoint: string) => approvals.find((row) => endpoint.includes(`(${row.msdyn_flow_approvalid})`))],
    ['msdyn_flow_approvals?', (endpoint: string) => ({ value: approvals.filter((row) => !endpoint.includes('statecode eq 0') || row.statecode === 0) })],
  ], calls);
  return { calls, service: new ApprovalService(client) };
}
const waiting = (entries: { title: string; waitingOn: { name: string }[] }[]) =>
  Object.fromEntries(entries.map((entry) => [entry.title, entry.waitingOn.map(({ name }) => name)]));

describe('ApprovalService.getApprovals', () => {
  it('says who each approval is really waiting on', async () => {
    const { service, calls } = setup();
    const result = await service.getApprovals({ includeFinished: true });
    expect(waiting(result.approvals)).toEqual({
      Budget: ['Ana'], // only the current step, although every step's requests are active
      Laptop: ['Sam', 'Cleo'],
      'Press release': ['Cleo'], // Ana has answered, although her request stays active
      'Old contract': [], // finished, although Ben's request stays active
    });
    expect(result).toMatchObject({ totalCount: 4, hasMore: false, requestedMax: 25 });
    expect(result.approvals[0]).toMatchObject({ approvalId: guid(1), requestedBy: 'Rita', type: 'Sequential approval', status: 'Pending', daysSinceCreated: 3 });
    expect(JSON.stringify(result)).not.toContain('Details of');
    // Responses are only needed for approvals that wait for everyone.
    expect(calls.find((call) => call.endpoint.includes('approvalresponses'))!.endpoint).not.toContain(guid(2));
  });

  it('filters in Dataverse, with the title escaped', async () => {
    const { service, calls } = setup();
    await service.getApprovals({ titleContains: "Ben's R&D", openForDays: 7, maxRecords: 5 });
    const { endpoint } = calls[0];
    expect(endpoint).toContain("$filter=statecode eq 0 and contains(msdyn_flow_approval_title,'Ben''s%20R%26D') and createdon le 20");
    expect(endpoint).toContain('$top=6');
  });

  it('finds approvals waiting on a person, and says when there are more', async () => {
    const { service } = setup();
    const all = await service.getApprovals({ waitingOn: ' CLEO ' });
    expect(all.approvals.map((entry) => entry.title)).toEqual(['Laptop', 'Press release']);
    expect(all.hasMore).toBe(false);
    expect(await service.getApprovals({ waitingOn: 'cleo', maxRecords: 1 })).toMatchObject({ totalCount: 1, hasMore: true, requestedMax: 1 });
  });

  it('looks up the requests of many approvals in parts', async () => {
    const { service, calls } = setup(Array.from({ length: 60 }, (_, n) => approval(n + 100, `A${n}`, 'basic')));
    expect((await service.getApprovals({ maxRecords: 100 })).totalCount).toBe(60);
    const lookups = calls.filter((call) => call.endpoint.includes('approvalrequests'));
    expect(lookups).toHaveLength(3);
    expect(Math.max(...lookups.map((call) => call.endpoint.length))).toBeLessThan(4000);
  });

  it('refuses a cap or an age that makes no sense, before any request', async () => {
    const { service, calls } = setup();
    await expect(service.getApprovals({ maxRecords: 0 })).rejects.toThrow('maxRecords');
    await expect(service.getApprovals({ openForDays: Number.NaN })).rejects.toThrow('openForDays');
    expect(calls).toEqual([]);
  });
});

describe('ApprovalService.getApproval', () => {
  it('shows each step, with answers, comments and reassignments', async () => {
    const result = await setup().service.getApproval(guid(1));
    expect(result.currentStep).toBe(2);
    expect(result.steps).toEqual([
      { step: 1, people: [{ id: 'id-Sam', name: 'Sam', state: 'responded', response: 'Approve', comment: 'Fine by me', respondedOn: '2026-12-01T00:00:00Z' }] },
      { step: 2, people: [{ id: 'id-Ana', name: 'Ana', state: 'waiting', reassignedFrom: ['Cleo'] }] },
      { step: 3, people: [{ id: 'id-Ben', name: 'Ben', state: 'not started' }] },
    ]);
    expect(result.canAnswer).toEqual([{ id: 'id-Ana', name: 'Ana', responses: ['Approve', 'Reject'] }]);
  });

  it('lists the responses each approver can give', async () => {
    const { canAnswer } = await setup().service.getApproval(guid(2));
    expect(canAnswer.map((person) => person.responses)).toEqual([['Mac', 'PC'], ['Approve', 'Reject']]);
  });

  it('keeps an answer someone else gave apart from the approver', async () => {
    const result = await setup().service.getApproval(guid(4));
    expect(result).toMatchObject({ currentStep: null, canAnswer: [], otherResponses: [{ step: 1, by: 'Admin', response: 'Approve' }] });
    expect(result.steps[0].people[0].state).toBe('no response');
  });

  it('returns the details only when asked', async () => {
    const { service, calls } = setup();
    expect((await service.getApproval(guid(2))).details).toBeUndefined();
    expect(calls.some((call) => call.endpoint.includes('_details'))).toBe(false);
    expect((await service.getApproval(guid(2), true)).details).toBe('Details of Laptop');
  });

  it('refuses an ID that is not a GUID, before any request', async () => {
    const { service, calls } = setup();
    await expect(service.getApproval("x') or (1 eq 1")).rejects.toThrow('approvalId must be a GUID');
    expect(calls).toEqual([]);
  });

  it('does not loop on requests reassigned from each other', async () => {
    const loop = [
      request(2, 'x', 'Sam', 0, { _msdyn_flow_approvalrequest_reassignedfrom_value: 'y' }),
      request(2, 'y', 'Ana', 0, { _msdyn_flow_approvalrequest_reassignedfrom_value: 'x' }),
    ];
    const client = fakeClient([
      ['msdyn_flow_approvalrequests?', { value: loop }], ['msdyn_flow_approvalresponses?', { value: [] }], ['msdyn_flow_approvals(', APPROVALS[1]],
    ]);
    expect((await new ApprovalService(client).getApproval(guid(2))).title).toBe('Laptop');
  });
});

describe('the approval tools', () => {
  it('answer over a real MCP client, and are marked read-only', async () => {
    const { service } = setup();
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerApprovalTools(server, { getContext: () => ({ getApprovalService: () => service }) } as unknown as EnvironmentRegistry);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    expect((await client.listTools()).tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])).toEqual([['get-approvals', true], ['get-approval', true]]);
    const list = await client.callTool({ name: 'get-approvals', arguments: { waitingOn: 'cleo', maxRecords: 1 } });
    expect((list.content as { text: string }[])[0].text).toContain('Warning: stopped at maxRecords=1');
    expect(list.structuredContent).toMatchObject({ totalCount: 1, hasMore: true });
    const one = await client.callTool({ name: 'get-approval', arguments: { approvalId: guid(1) } });
    expect(one.structuredContent).toMatchObject({ approval: { title: 'Budget' } });
  });
});
