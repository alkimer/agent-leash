/**
 * C02 CIP-20 Transaction Message Metadata helper.
 *
 * Produces Cardano label `674` metadata with each string strictly bounded
 * to <= 64 UTF-8 bytes as required by Cardano ledger / CIP-20 rules.
 */

import { ErrorCodes, errCode, ok, type Result } from '../shared/index.js';

export const CIP20_LABEL = '674' as const;
export const CIP20_MAX_LINE_BYTES = 64;
export const CIP20_PUBLIC_DESCRIPTION_MAX_BYTES = 52;
export const CIP20_CATEGORY_MAX_BYTES = 55;
export const CIP20_REFERENCE_MAX_BYTES = 54;
export const CIP20_PROVIDER_MAX_BYTES = 55;
export const CIP20_INVOICE_ID_MAX_BYTES = 54;

export interface Cip20ExtraDetails {
  category?: string;
  reference?: string;
  provider?: string;
  invoiceId?: string;
}

export interface Cip20Metadata {
  '674': {
    msg: string[];
  };
}

const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

/**
 * Truncates `value` at a valid UTF-8 codepoint boundary so its UTF-8 byte
 * length never exceeds `maxBytes` (default 64 bytes).
 */
export function enforceUtf8ByteLimit(
  value: string,
  maxBytes: number = CIP20_MAX_LINE_BYTES,
): string {
  if (maxBytes <= 0) {
    return '';
  }
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) {
    return value;
  }

  let out = '';
  for (const ch of value) {
    const candidate = out + ch;
    if (Buffer.byteLength(candidate, 'utf8') > maxBytes) {
      break;
    }
    out = candidate;
  }
  return out;
}

function validateCip20Line(line: string, label: string): Result<string> {
  if (!line) {
    return errCode(ErrorCodes.VALIDATION_ERROR, `CIP-20 ${label} must be non-empty`);
  }
  if (CONTROL_CHAR_REGEX.test(line)) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `CIP-20 ${label} must not contain control characters or CR/LF`,
    );
  }
  const byteLength = Buffer.byteLength(line, 'utf8');
  if (byteLength > CIP20_MAX_LINE_BYTES) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `CIP-20 ${label} exceeds ${CIP20_MAX_LINE_BYTES} UTF-8 bytes (${byteLength} bytes)`,
    );
  }
  return ok(line);
}

/**
 * Build CIP-20 metadata (`674`) for an Agent-Leash operation.
 *
 * Format: `{ '674': { msg: ['Agent-Leash', 'operation:<uuid>', 'type:<type>', ('description:<publicDescription>')?, ('category:...')?, ('reference:...')?, ('provider:...')?, ('invoiceId:...')?] } }`
 * Validates every string is `<= 64` UTF-8 bytes and rejects control characters or empty values.
 */
export function buildCip20Metadata(
  operationUuid: string,
  type: string,
  publicDescription?: string,
  extraDetails?: Cip20ExtraDetails,
): Result<Cip20Metadata> {
  const trimmedOp = operationUuid.trim();
  const trimmedType = type.trim();
  if (!trimmedOp) {
    return errCode(ErrorCodes.VALIDATION_ERROR, 'CIP-20 operationUuid must be non-empty');
  }
  if (!trimmedType) {
    return errCode(ErrorCodes.VALIDATION_ERROR, 'CIP-20 type must be non-empty');
  }

  const lines: Array<{ value: string; label: string }> = [
    { value: 'Agent-Leash', label: 'header' },
    { value: `operation:${trimmedOp}`, label: 'operation' },
    { value: `type:${trimmedType}`, label: 'type' },
  ];

  if (publicDescription !== undefined) {
    const trimmedDesc = publicDescription.trim();
    if (!trimmedDesc) {
      return errCode(
        ErrorCodes.VALIDATION_ERROR,
        'CIP-20 publicDescription must be non-empty when provided',
      );
    }
    lines.push({ value: `description:${trimmedDesc}`, label: 'description' });
  }

  if (extraDetails) {
    const optionalPairs: Array<[string, string | undefined]> = [
      ['category', extraDetails.category],
      ['reference', extraDetails.reference],
      ['provider', extraDetails.provider],
      ['invoiceId', extraDetails.invoiceId],
    ];
    for (const [key, raw] of optionalPairs) {
      if (raw !== undefined) {
        const trimmed = raw.trim();
        if (trimmed) {
          lines.push({ value: `${key}:${trimmed}`, label: key });
        }
      }
    }
  }

  const msg: string[] = [];
  for (const entry of lines) {
    const validated = validateCip20Line(entry.value, entry.label);
    if (!validated.ok) {
      return validated;
    }
    msg.push(validated.data);
  }

  return ok({
    '674': {
      msg,
    },
  });
}
