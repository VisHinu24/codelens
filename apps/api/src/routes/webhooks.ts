/** Webhook endpoints. The signing secret is encrypted at rest and shown once, when created. */
import type { PrismaClient } from '@codelens/db';
import { checkWebhookUrl } from '@codelens/report';
import type { SecretBox } from '@codelens/server';
import { CreateWebhookSchema, WebhookParamsSchema, type WebhookView } from '@codelens/shared';
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { audit } from '../audit';
import { HttpError } from '../errors';
import { currentOrg, policy } from '../auth/policy';

export type WebhookRouteDeps = { prisma: PrismaClient; orgId: string; secrets?: SecretBox };

export function webhooksRouter(deps: WebhookRouteDeps) {
  const { prisma } = deps;
  const router = Router();

  async function findEndpoint(id: string) {
    const endpoint = await prisma.webhookEndpoint.findFirst({ where: { id, orgId: currentOrg() } });
    if (!endpoint) throw new HttpError(404, 'not_found', 'Webhook not found');
    return endpoint;
  }

  router.get('/', policy('webhook.manage'), async (_req, res) => {
    const rows = await prisma.webhookEndpoint.findMany({
      where: { orgId: currentOrg() },
      orderBy: { createdAt: 'desc' },
      include: { deliveries: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    const items: WebhookView[] = rows.map((w) => ({
      id: w.id,
      url: w.url,
      events: w.events,
      enabled: w.enabled,
      createdAt: w.createdAt.toISOString(),
      lastDelivery: w.deliveries[0]
        ? {
            status: w.deliveries[0].status,
            responseCode: w.deliveries[0].responseCode,
            at: w.deliveries[0].createdAt.toISOString(),
          }
        : null,
    }));
    res.json({ items });
  });

  router.post('/', policy('webhook.manage'), async (req, res) => {
    const body = CreateWebhookSchema.parse(req.body ?? {});
    if (!deps.secrets) {
      throw new HttpError(
        503,
        'webhooks_unavailable',
        'This server cannot store webhook secrets (ENV_ENCRYPTION_KEY is not set)',
      );
    }
    const url = await checkWebhookUrl(body.url);
    if (!(url instanceof URL)) throw new HttpError(400, 'invalid_url', url.error);
    const secret = `whsec_${randomBytes(24).toString('base64url')}`;
    const endpoint = await prisma.webhookEndpoint.create({
      data: {
        orgId: currentOrg(),
        url: url.toString(),
        events: body.events,
        secretSealed: await deps.secrets.seal({ secret }),
      },
    });
    await audit(prisma, {
      action: 'webhook.created',
      target: endpoint.id,
      after: { host: url.host, events: body.events },
    });
    res.status(201).json({ id: endpoint.id, url: endpoint.url, events: endpoint.events, secret });
  });

  router.delete('/:id', policy('webhook.manage'), async (req, res) => {
    const { id } = WebhookParamsSchema.parse(req.params);
    const endpoint = await findEndpoint(id);
    await prisma.webhookEndpoint.delete({ where: { id } });
    await audit(prisma, {
      action: 'webhook.deleted',
      target: id,
      before: { host: new URL(endpoint.url).host },
    });
    res.status(204).end();
  });

  router.get('/:id/deliveries', policy('webhook.manage'), async (req, res) => {
    const { id } = WebhookParamsSchema.parse(req.params);
    await findEndpoint(id);
    const rows = await prisma.webhookDelivery.findMany({
      where: { endpointId: id },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
    res.json({
      items: rows.map((d) => ({
        id: d.id,
        event: d.event,
        status: d.status,
        responseCode: d.responseCode,
        attempts: d.attempts,
        at: d.createdAt.toISOString(),
      })),
    });
  });

  return router;
}
