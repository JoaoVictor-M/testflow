const mongoose = require('mongoose');

// Um só documento: vagas de administrador que o servidor sabe que existem.
const adminCounterSchema = new mongoose.Schema({
    _id: String,
    count: { type: Number, required: true }
}, { versionKey: false });

module.exports = mongoose.model('AdminCounter', adminCounterSchema);
