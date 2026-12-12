/**
 * Providers (proveedores) ABM API:
 *
 *   GET    /api/providers              list providers (admin & client)
 *   POST   /api/providers              create provider (admin only)
 *   PATCH  /api/providers/:providerId  update provider (admin only)
 *   DELETE /api/providers/:providerId  delete provider (admin only)
 */

import { MeshWallet } from '@meshsdk/core';
import type { Express, Response } from 'express';
import { z } from 'zod';
import { loadMnemonicWallet } from '../chain/index.js';
import {
  AddressSchema,
  ErrorCodes,
  errCode,
  ok,
  type Network,
  type Result,
} from '../shared/index.js';
import type { ProviderRecord, SqliteMissionStore } from '../storage/index.js';
import { getPrincipal, isAdmin } from './access.js';

export interface ProviderRoutesContext {
  store: SqliteMissionStore;
  network?: Network;
}

const OptionalServiceUrlSchema = z
  .string()
  .trim()
  .max(300)
  .refine(
    (val) => {
      if (val === '') return true;
      try {
        const u = new URL(val);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'serviceUrl debe ser una URL http:// o https:// válida' },
  )
  .nullable()
  .optional();

const OptionalCategorySchema = z.string().trim().max(48).nullable().optional();

const CreateProviderSchema = z
  .object({
    name: z.string().trim().min(1, 'El nombre es obligatorio').max(80),
    description: z.string().trim().max(500).optional().default(''),
    walletAddress: AddressSchema,
    serviceUrl: OptionalServiceUrlSchema,
    category: OptionalCategorySchema,
  })
  .strict();

const UpdateProviderSchema = z
  .object({
    name: z.string().trim().min(1, 'El nombre no puede estar vacío').max(80).optional(),
    description: z.string().trim().max(500).optional(),
    walletAddress: AddressSchema.optional(),
    serviceUrl: OptionalServiceUrlSchema,
    category: OptionalCategorySchema,
  })
  .strict()
  .refine(
    (v) =>
      v.name !== undefined ||
      v.description !== undefined ||
      v.walletAddress !== undefined ||
      v.serviceUrl !== undefined ||
      v.category !== undefined,
    { message: 'Debés enviar al menos un campo para actualizar' },
  );

function statusFor(code: string): number {
  switch (code) {
    case ErrorCodes.VALIDATION_ERROR:
      return 400;
    case ErrorCodes.FORBIDDEN:
      return 403;
    case ErrorCodes.PROVIDER_NOT_FOUND:
      return 404;
    default:
      return 500;
  }
}

function send<T>(res: Response, result: Result<T>, status = 200): void {
  res.status(result.ok ? status : statusFor(result.error.code)).json(result);
}

function zodMessage(error: z.ZodError): string {
  return error.issues
    .map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ');
}

export function registerProviderRoutes(app: Express, ctx: ProviderRoutesContext): void {
  const { store } = ctx;
  const network: Network = ctx.network ?? 'preprod';

  app.get('/api/providers', (_req, res) => {
    const providers: ProviderRecord[] = store.listProviders();
    send(res, ok(providers));
  });

  app.post('/api/providers/generate-wallet', async (_req, res) => {
    if (!isAdmin(getPrincipal(res))) {
      send(res, errCode(ErrorCodes.FORBIDDEN, 'Only admin can generate provider wallets'));
      return;
    }

    try {
      const generated = MeshWallet.brew() as string[];
      const words = Array.isArray(generated) ? generated : String(generated).split(/\s+/);
      const { address } = await loadMnemonicWallet(words, 0);
      send(res, ok({ walletAddress: address, mnemonic: words.join(' '), network }), 201);
    } catch (error) {
      send(
        res,
        errCode(
          ErrorCodes.INTERNAL_ERROR,
          error instanceof Error ? error.message : 'Failed to generate wallet',
        ),
      );
    }
  });

  app.post('/api/providers', (req, res) => {
    if (!isAdmin(getPrincipal(res))) {
      send(res, errCode(ErrorCodes.FORBIDDEN, 'Only admin can manage providers'));
      return;
    }

    const parsed = CreateProviderSchema.safeParse(req.body);
    if (!parsed.success) {
      send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error)));
      return;
    }

    const created = store.createProvider(parsed.data);
    send(res, ok(created), 201);
  });

  app.patch('/api/providers/:providerId', (req, res) => {
    if (!isAdmin(getPrincipal(res))) {
      send(res, errCode(ErrorCodes.FORBIDDEN, 'Only admin can manage providers'));
      return;
    }

    const providerId = req.params.providerId?.trim();
    if (!providerId) {
      send(res, errCode(ErrorCodes.VALIDATION_ERROR, 'providerId is required'));
      return;
    }

    const parsed = UpdateProviderSchema.safeParse(req.body);
    if (!parsed.success) {
      send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error)));
      return;
    }

    const updated = store.updateProvider(providerId, parsed.data);
    if (!updated) {
      send(res, errCode(ErrorCodes.PROVIDER_NOT_FOUND, `Provider "${providerId}" not found`));
      return;
    }

    send(res, ok(updated));
  });

  app.delete('/api/providers/:providerId', (req, res) => {
    if (!isAdmin(getPrincipal(res))) {
      send(res, errCode(ErrorCodes.FORBIDDEN, 'Only admin can manage providers'));
      return;
    }

    const providerId = req.params.providerId?.trim();
    if (!providerId) {
      send(res, errCode(ErrorCodes.VALIDATION_ERROR, 'providerId is required'));
      return;
    }

    const deleted = store.deleteProvider(providerId);
    if (!deleted) {
      send(res, errCode(ErrorCodes.PROVIDER_NOT_FOUND, `Provider "${providerId}" not found`));
      return;
    }

    send(res, ok({ providerId, deleted: true }));
  });
}
