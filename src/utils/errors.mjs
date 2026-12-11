import { randomBytes } from 'node:crypto';

export class AppError extends Error {
  /**
   * @param {string} code stable machine code
   * @param {string} message internal message (never shown to users)
   * @param {{ cause?: unknown, meta?: Record<string, unknown>, userKey?: string }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = code;
    this.meta = options.meta ?? {};
    this.userKey = options.userKey ?? `errors.${code}`;
  }
}

export function createErrorId() {
  return randomBytes(6).toString('hex');
}

export function isAppError(error) {
  return error instanceof AppError;
}

export function asAppError(error, fallbackCode = 'INTERNAL') {
  if (error instanceof AppError) return error;
  return new AppError(fallbackCode, error instanceof Error ? error.message : String(error), { cause: error });
}

export function getTelegramErrorInfo(error) {
  const code = Number(error?.error_code ?? error?.code ?? 0);
  const description = String(error?.description ?? error?.message ?? '');
  const retryAfter = Number(error?.parameters?.retry_after ?? error?.retry_after ?? 0);
  return { code, description, retryAfter };
}

export function isTelegramBlockedError(error) {
  const { code, description } = getTelegramErrorInfo(error);
  return (
    code === 403 &&
    /bot was blocked|user is deactivated|chat not found|bot is not a member|not enough rights/i.test(description)
  );
}
