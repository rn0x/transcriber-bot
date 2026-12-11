const MAX_SEEN = 1000;

export function createDedupeMiddleware() {
  const seen = new Set();
  return async (ctx, next) => {
    const id = ctx.update?.update_id;
    if (id === undefined || id === null) return next();
    if (seen.has(id)) return;
    seen.add(id);
    if (seen.size > MAX_SEEN) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    await next();
  };
}
