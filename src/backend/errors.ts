/** Unified error body: `{"error":{"code":"...","message":"..."}}`. */
export interface ApiErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}

export class ApiError extends Error {
  readonly httpStatus: number;
  readonly code: string;

  constructor(httpStatus: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.httpStatus = httpStatus;
    this.code = code;
  }

  toBody(): ApiErrorBody {
    return { error: { code: this.code, message: this.message } };
  }
}

export const NOT_FOUND = (message: string): ApiError => new ApiError(404, 'NOT_FOUND', message);
export const INVALID_ARGUMENT = (message: string): ApiError => new ApiError(400, 'INVALID_ARGUMENT', message);

export function errorBody(code: string, message: string): ApiErrorBody {
  return { error: { code, message } };
}
