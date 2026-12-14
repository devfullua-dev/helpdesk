import { applyDecorators } from '@nestjs/common';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '@nestjs/swagger';
import { ERROR_CODES } from '@helpdesk/shared';
import { z } from 'zod';

/**
 * Zod → OpenAPI. Request and response shapes are written once as Zod schemas; named schemas go to
 * `components.schemas` (so the generated web client gets readable types), the rest is inlined.
 */
type JsonSchema = Record<string, unknown>;
const components = new Map<string, JsonSchema>();
const named = new WeakMap<z.ZodType, string>();

export function toJsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const name = named.get(schema);
  if (name) return { $ref: `#/components/schemas/${io === 'input' ? `${name}Input` : name}` };
  const js = z.toJSONSchema(schema, { io, target: 'openapi-3.0', unrepresentable: 'any' }) as JsonSchema;
  delete js.$schema;
  return js;
}

/** Registers a schema under a component name (output shape `Name`, input shape `NameInput`). */
export function component<T extends z.ZodType>(name: string, schema: T): T {
  for (const io of ['output', 'input'] as const) {
    const js = z.toJSONSchema(schema, { io, target: 'openapi-3.0', unrepresentable: 'any' }) as JsonSchema;
    delete js.$schema;
    components.set(io === 'input' ? `${name}Input` : name, js);
  }
  named.set(schema, name);
  return schema;
}

export function registeredComponents(): Record<string, JsonSchema> {
  return Object.fromEntries(components);
}

export const ErrorEnvelope = component(
  'ErrorEnvelope',
  z.object({
    error: z.object({
      code: z.enum(ERROR_CODES),
      message: z.string(),
      details: z
        .object({ issues: z.array(z.object({ path: z.string(), message: z.string() })).optional() })
        .catchall(z.unknown())
        .optional(),
    }),
    requestId: z.string(),
  }),
);

const ERROR_TEXT: Record<number, string> = {
  400: 'Invalid input (VALIDATION_FAILED, field issues in details.issues)',
  401: 'Not signed in (UNAUTHENTICATED)',
  403: 'No access (FORBIDDEN)',
  404: 'Not found (NOT_FOUND)',
  409: 'Conflicts with the current state (domain error code)',
  410: 'Link or survey no longer valid',
  413: 'Payload too large',
};

/** Documents the common error envelope for the given statuses (400 is always included). */
export function ApiErrors(...statuses: number[]) {
  const all = [...new Set([400, 500, ...statuses])];
  return applyDecorators(
    ...all.map((status) =>
      ApiResponse({ status, description: ERROR_TEXT[status] ?? 'Unexpected error (INTERNAL)', schema: toJsonSchema(ErrorEnvelope, 'output') }),
    ),
  );
}

export function ZBody(schema: z.ZodType) {
  return ApiBody({ schema: toJsonSchema(schema, 'input') });
}

export function ZOk(schema: z.ZodType, status = 200, description = 'OK') {
  return ApiResponse({ status, description, schema: toJsonSchema(schema, 'output') });
}

/** Query parameters from a Zod object schema. */
export function ZQuery(schema: z.ZodObject) {
  const js = z.toJSONSchema(schema, { io: 'input', target: 'openapi-3.0', unrepresentable: 'any' }) as {
    properties?: Record<string, JsonSchema>;
    required?: string[];
  };
  return applyDecorators(
    ...Object.entries(js.properties ?? {}).map(([name, s]) =>
      ApiQuery({ name, required: js.required?.includes(name) ?? false, schema: s as never }),
    ),
  );
}

export function IdParam(name = 'id') {
  return ApiParam({ name, schema: { type: 'integer', minimum: 1 } });
}
