import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export class ContractError extends Error {
  constructor(readonly errors: string[]) {
    super(`contract violation: ${errors.slice(0, 5).join("; ")}`);
  }
}

export function validationErrors(schema: TSchema, value: unknown): string[] {
  return [...Value.Errors(schema, value)].map((error) => `${error.path || "/"}: ${error.message}`);
}

export function parse<S extends TSchema>(schema: S, value: unknown): Static<S> {
  const errors = validationErrors(schema, value);
  if (errors.length > 0) throw new ContractError(errors);
  return value as Static<S>;
}
