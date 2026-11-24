const { writeDiagnostic } = require('../utils/diagnostics');

module.exports = (req, res, next) => {
    const startedAt = process.hrtime.bigint();
    let completed = false;
    const record = (aborted) => {
        if (completed) return;
        completed = true;
        const status = aborted ? 499 : res.statusCode;
        const category = aborted ? 'transport' : res.locals.uploadFailure?.category
            ?? (status < 400 ? 'none' : status < 500 ? 'validation' : 'internal');
        writeDiagnostic('evidence.upload', {
            status, category, durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
            sizeBytes: req.file?.size, mimeType: req.file?.mimetype,
        });
    };
    res.once('finish', () => record(false));
    res.once('close', () => record(true));
    next();
};
