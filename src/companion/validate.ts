/*
 * The default argument and result validators: each method's two draft-07 schemas,
 * compiled once with Ajv. The companion validates arguments before dispatch and
 * results before answering success (LOCAL_COMPANION_SPEC §2); the host never
 * compiles them.
 */
import AjvModule from 'ajv';
import type { CompanionDescriptor } from './descriptor.js';

export interface CompanionValidators {
  params(method: string, value: unknown): boolean;
  result(method: string, value: unknown): boolean;
}

type ValidateFunction = (value: unknown) => boolean;
type AjvInstance = { compile(schema: object): ValidateFunction };
// Ajv ships CommonJS with a `default` export; under NodeNext the default import is the module.
const Ajv = ((AjvModule as unknown as { default?: unknown }).default ?? AjvModule) as new (options: object) => AjvInstance;

export const compileCompanionValidators = (descriptor: CompanionDescriptor): CompanionValidators => {
  const ajv = new Ajv({ allErrors: false, strict: false });
  const compiled = new Map(
    descriptor.methods.map(({ method, paramsSchema, resultSchema }) => [
      method,
      { params: ajv.compile(paramsSchema), result: ajv.compile(resultSchema) },
    ]),
  );
  const lookup = (method: string) => {
    const entry = compiled.get(method);
    if (!entry) throw new Error(`No validator for companion method ${method}`);
    return entry;
  };
  return {
    params: (method, value) => lookup(method).params(value),
    result: (method, value) => lookup(method).result(value),
  };
};
