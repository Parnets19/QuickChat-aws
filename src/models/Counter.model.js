const mongoose = require('mongoose');

// Generic atomic sequence counters (e.g. _id: 'userCode').
const CounterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

module.exports = mongoose.models.Counter || mongoose.model('Counter', CounterSchema);
