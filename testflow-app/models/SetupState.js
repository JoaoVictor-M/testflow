const mongoose = require('mongoose');

// Um só documento: o estado da primeira configuração, que não depende das contas existentes.
const setupStateSchema = new mongoose.Schema({
    _id: String,
    completedAt: Date,
    codeHash: String,
    codeExpiresAt: Date
}, { versionKey: false });

module.exports = mongoose.model('SetupState', setupStateSchema);
