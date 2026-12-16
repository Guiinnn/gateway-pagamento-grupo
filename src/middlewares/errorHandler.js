export class AppError extends Error {
  constructor(message, statusCode = 500, code = 'ERRO_INTERNO', details = null) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function errorHandler(error, _req, res, _next) {
  const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
  let code = error.code || 'ERRO_INTERNO';
  let message = statusCode === 500 ? 'Erro interno no gateway.' : error.message || 'Erro interno.';

  // Erros do body-parser do Express (não são AppError)
  if (error.type === 'entity.parse.failed') {
    code = 'INVALID_JSON';
    message = 'Corpo da requisição não é um JSON válido.';
  } else if (error.type === 'entity.too.large') {
    code = 'PAYLOAD_TOO_LARGE';
    message = 'Corpo da requisição grande demais.';
  } else if (statusCode >= 400 && statusCode < 500 && !error.code) {
    code = 'REQUEST_ERROR';
  }

  res.status(statusCode).json({ error: { code, message, details: error.details ?? null } });
}
