const mongoose = require('mongoose');

// Um documento por trava: o _id único é o que impede dois donos ao mesmo tempo.
const accountLockSchema = new mongoose.Schema({
    _id: String,
    owner: { type: String, required: true },
    expiresAt: { type: Date, required: true }
}, { versionKey: false });

module.exports = mongoose.model('AccountLock', accountLockSchema);
