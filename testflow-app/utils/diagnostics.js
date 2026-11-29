const { randomUUID } = require('node:crypto');
const { logger } = require('./logger');

const VALID_REQUEST_ID = /^[\w.-]{8,64}$/;
const resolveRequestId = (incoming) => VALID_REQUEST_ID.test(incoming ?? '') ? incoming : randomUUID();

const FAILURES = {
    validation: { category: 'validation', status: 400, message: 'Arquivo ou requisição inválida.' },
    transport: { category: 'transport', status: 400, message: 'Não foi possível concluir a transferência.' },
    file: { category: 'file', status: 500, message: 'Não foi possível armazenar o arquivo.' },
    database: { category: 'database', status: 500, message: 'Não foi possível registrar a evidência.' },
    internal: { category: 'internal', status: 500, message: 'Erro interno no upload.' },
};
const FILE_CODES = new Set(['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'ENOENT', 'EIO', 'EMFILE', 'ENFILE', 'EDQUOT']);
const TRANSPORT_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'UPLOAD_TRANSPORT']);
const DATABASE_NAMES = new Set(['MongoServerError', 'MongoNetworkError', 'MongoNetworkTimeoutError', 'MongooseServerSelectionError', 'MongoServerSelectionError']);

const diagnosticError = (category) => Object.assign(new Error('Upload failed'), {
    code: category === 'validation' ? 'UPLOAD_VALIDATION' : 'UPLOAD_FILE',
});

// Nunca classifica pelo texto: mensagens podem conter dados do cliente ou do provedor.
const classifyFailure = (error) => {
    if (error?.code === 'LIMIT_FILE_SIZE') return { ...FAILURES.validation, status: 413 };
    if (error?.name === 'MulterError' || error?.code === 'UPLOAD_VALIDATION' || error?.name === 'ValidationError' || error?.name === 'CastError') return FAILURES.validation;
    if (DATABASE_NAMES.has(error?.name)) return FAILURES.database;
    if (FILE_CODES.has(error?.code) || error?.code === 'UPLOAD_FILE') return FAILURES.file;
    if (TRANSPORT_CODES.has(error?.code)) return FAILURES.transport;
    return FAILURES.internal;
};

const OPERATIONS = new Set(['evidence.upload']);
const CATEGORIES = new Set(['none', ...Object.keys(FAILURES)]);
const MIME_TYPES = new Set([
    'text/csv', 'text/plain', 'application/pdf', 'application/msword', 'application/octet-stream',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/png', 'image/jpeg', 'image/jpg', 'video/x-matroska', 'video/mkv', 'video/mp4',
    'video/webm', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav',
]);

// Projeção fechada: nenhuma mensagem, stack, URL, identidade, nome ou conteúdo de arquivo.
const writeDiagnostic = (operation, fields, log = logger) => {
    const status = Number.isInteger(fields.status) && fields.status >= 100 && fields.status <= 599 ? fields.status : 500;
    const event = {
        stream: 'diagnostic', operation: OPERATIONS.has(operation) ? operation : 'unknown',
        category: CATEGORIES.has(fields.category) ? fields.category : 'internal',
        status, result: status < 400 ? 'success' : 'failure',
    };
    if (Number.isFinite(fields.durationMs) && fields.durationMs >= 0) event.durationMs = fields.durationMs;
    if (Number.isSafeInteger(fields.sizeBytes) && fields.sizeBytes >= 0) event.sizeBytes = fields.sizeBytes;
    if (MIME_TYPES.has(fields.mimeType)) event.mimeType = fields.mimeType;
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
    log[level]('diagnóstico de upload', event);
};

const respondUploadFailure = (res, error) => {
    const failure = classifyFailure(error);
    res.locals.uploadFailure = failure;
    return res.status(failure.status).json({
        message: failure.message, category: failure.category, requestId: res.getHeader('X-Request-Id'),
    });
};

module.exports = { classifyFailure, diagnosticError, resolveRequestId, writeDiagnostic, respondUploadFailure };
