import type { Command } from 'commander';
import type { EnvironmentRegistry } from '../../environment-config.js';
import type { ApprovalPerson } from '../../services/approval-service.js';
import { outputResult } from '../output.js';

const names = (people: ApprovalPerson[]) => people.map(({ name }) => name).join(', ') || 'nobody';

export function registerApprovalCommands(program: Command, registry: EnvironmentRegistry): void {
  program
    .command('approvals')
    .description('List Power Automate approvals, oldest first, with who each is waiting on')
    .option('--all', 'Include completed, cancelled and expired approvals')
    .option('--waiting-on <name>', 'Only approvals waiting on someone whose name contains this')
    .option('--title <text>', 'Only approvals whose title contains this')
    .option('--open-for-days <number>', 'Only approvals created at least this many days ago')
    .option('--max <number>', 'Maximum records', '25')
    .action(async (opts: { all?: boolean; waitingOn?: string; title?: string; openForDays?: string; max: string }, command: Command) => {
      const ctx = registry.getContext(command.optsWithGlobals().env);
      const service = ctx.getApprovalService();
      const result = await service.getApprovals({
        includeFinished: opts.all ?? false,
        waitingOn: opts.waitingOn,
        titleContains: opts.title,
        openForDays: opts.openForDays === undefined ? undefined : Number(opts.openForDays),
        maxRecords: parseInt(opts.max, 10),
      });

      const list = result.approvals
        .slice(0, 10)
        .map((a) => `${a.title} (${a.status}, ${a.daysSinceCreated}d, waiting on ${names(a.waitingOn)}) ${a.approvalId}`)
        .join('\n    ');

      outputResult({
        fileName: 'approvals',
        data: result,
        summary: [
          `Found ${result.totalCount} approvals:`,
          result.totalCount > 0 ? `    ${list}${result.totalCount > 10 ? '\n    ...' : ''}` : '',
        ].filter(Boolean).join('\n'),
      }, ctx.environmentName);
    });

  program
    .command('approval <approvalId>')
    .description('Get one Power Automate approval step by step')
    .option('--details', 'Include the details the flow wrote')
    .action(async (approvalId: string, opts: { details?: boolean }, command: Command) => {
      const ctx = registry.getContext(command.optsWithGlobals().env);
      const service = ctx.getApprovalService();
      const result = await service.getApproval(approvalId, opts.details ?? false);

      const steps = result.steps.map(({ step, people }) =>
        `  Step ${step}: ${people.map((p) => `${p.name} (${p.response ?? p.state})`).join(', ')}`);

      outputResult({
        fileName: `approval-${result.approvalId}`,
        data: result,
        summary: [
          `Approval: ${result.title}`,
          `  Status: ${result.status}`,
          `  Type: ${result.type}`,
          `  Requested by: ${result.requestedBy}`,
          `  Waiting on: ${names(result.waitingOn)}`,
          ...steps,
        ].join('\n'),
      }, ctx.environmentName);
    });
}
