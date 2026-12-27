/** Raised by finance nodes when an upstream payload is missing or malformed. */
export class FinanceInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FinanceInputError';
  }
}

/** Narrow an unknown execution result to the shape a finance node expects. */
export function expectDataset<T extends { readonly records: readonly unknown[]; readonly snapshot: unknown }>(
  value: unknown,
  nodeName: string,
): T {
  if (!value || typeof value !== 'object' || !Array.isArray((value as T).records)) {
    throw new FinanceInputError(`${nodeName} requires an upstream dataset with a "records" array`);
  }
  return value as T;
}

/** Format an error for inclusion in a failure message. */
export function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
