/** Records and queues one delivery per endpoint subscribed to an event. */
import type { Prisma, PrismaClient } from '@codelens/db';
import { enqueueReportsJob, type ReportsQueue } from '@codelens/server';
import type { WebhookEvent } from '@codelens/shared';
import { createHmac } from 'node:crypto';

export const signWebhook = (secret: string, timestamp: number, body: string) =>
  `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;

export async function queueWebhookEvent(
  deps: { prisma: PrismaClient; reportsQueue: ReportsQueue; orgId: string },
  event: WebhookEvent,
  data: Record<string, unknown>,
) {
  const endpoints = await deps.prisma.webhookEndpoint.findMany({
    where: { orgId: deps.orgId, enabled: true, events: { has: event } },
    select: { id: true },
  });
  for (const endpoint of endpoints) {
    const delivery = await deps.prisma.webhookDelivery.create({
      data: {
        endpointId: endpoint.id,
        event,
        payload: { event, occurredAt: new Date().toISOString(), data } as Prisma.InputJsonValue,
      },
    });
    await enqueueReportsJob(deps.reportsQueue, {
      kind: 'webhook',
      deliveryId: delivery.id,
      orgId: deps.orgId,
    });
  }
  return endpoints.length;
}

/** Ids, status and scores only: no code, viva content or evaluator notes. */
export async function queueEvaluationWebhook(
  deps: { prisma: PrismaClient; reportsQueue: ReportsQueue },
  evaluationId: string,
) {
  const e = await deps.prisma.evaluation.findUnique({
    where: { id: evaluationId },
    select: {
      id: true,
      status: true,
      runResult: true,
      scoreTotal: true,
      scoreBand: true,
      scoreSummary: true,
      submission: { select: { id: true, orgId: true, cohortId: true } },
    },
  });
  if (!e || (e.status !== 'completed' && e.status !== 'failed')) return 0;
  return queueWebhookEvent(
    { ...deps, orgId: e.submission.orgId },
    e.status === 'completed' ? 'evaluation.completed' : 'evaluation.failed',
    {
      evaluationId: e.id,
      submissionId: e.submission.id,
      cohortId: e.submission.cohortId,
      status: e.status,
      runResult: e.runResult,
      total: e.scoreTotal,
      band: e.scoreBand,
      redFlags: (e.scoreSummary as { redFlags?: unknown[] } | null)?.redFlags?.length ?? 0,
    },
  );
}
