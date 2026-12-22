import Ajv2020 from 'ajv/dist/2020.js';

type Json = Record<string, unknown>;

/**
 * Validates a value against `#/components/schemas/<name>` (or a response schema) of the OpenAPI document.
 * Used by `openapi.test.ts` and the `API Contract` eval gate to prove documented 200 shapes match real responses.
 */
export function createSpecValidator(spec: Json) {
  const ajv = new Ajv2020.default({ strict: false, allErrors: false });
  const components = spec['components'];
  return {
    validate(schema: Json, value: unknown): { ok: boolean; error?: string } {
      const fn = ajv.compile({ ...schema, components });
      const ok = fn(value) as boolean;
      return ok ? { ok } : { ok, error: ajv.errorsText(fn.errors, { dataVar: 'body' }) };
    },
    validateComponent(name: string, value: unknown) {
      return this.validate({ $ref: `#/components/schemas/${name}` }, value);
    },
  };
}
