export class ApiError extends Error {
  constructor(status, message, code = 'ERROR', details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

export function notFoundHandler(req, res) {
  res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
}

export function errorHandler(err, req, res, _next) {
  if (err instanceof ApiError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
    });
  }

  // body-parser errors (oversized or malformed JSON)
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That request is too large.', code: 'PAYLOAD_TOO_LARGE' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'The request body is not valid JSON.', code: 'BAD_JSON' });
  }

  // Prisma Client error codes
  if (err?.code === 'P2002') {
    return res.status(409).json({ error: 'That record already exists.', code: 'DUPLICATE' });
  }
  if (err?.code === 'P2025') {
    return res.status(404).json({ error: 'Record not found.', code: 'NOT_FOUND' });
  }
  if (err?.code === 'P2003') {
    return res.status(400).json({ error: 'That record is still referenced elsewhere.', code: 'CONSTRAINT' });
  }
  if (err?.code === 'P2000' || err?.code === 'P2011') {
    return res.status(400).json({ error: 'Invalid value supplied.', code: 'BAD_INPUT' });
  }

  console.error('[api] unhandled error:', err);
  return res.status(500).json({ error: 'Something went wrong on our side.', code: 'INTERNAL' });
}
